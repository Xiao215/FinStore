import db from './db.js';
import {
  SPEND_FILTER, INCOME_FILTER, INCOME_LABELS, categoryLabel, incomeKind, round2, today,
  monthOf, daysInMonth, primaryCurrency, monthStart, monthEnd,
} from './analytics.js';
import { detectStreams, merchantKey } from './recurring.js';
import { savingsRate } from './savingsrate.js';

// Money flow: one month, drawn the way it moved.
//
// Every other page answers "how much?". This one answers "and then what?" —
// income on the left, three destinations in the middle (what was already
// committed before the month began, what was chosen inside it, and what
// survived), and on the right the categories those actually broke into.
//
// Two rules govern the arithmetic, because a diagram that doesn't balance is
// worse than no diagram at all:
//
//   * Everything ties out. The links leaving a node sum to that node's value,
//     and the sources sum to the sinks, to the cent. Rounding drift is handed to
//     a specific child rather than left to land wherever floating point puts it.
//   * Nothing is invented. A leaf exists because charges landed in it. The one
//     split the ledger genuinely cannot answer — which source paid for which
//     destination, since money is fungible — is spread proportionally, and the
//     notes say so rather than letting the picture imply a trace.

// Spending is split by whether the merchant charges you on a rhythm. That is the
// distinction people actually feel: rent, the phone bill and four subscriptions
// are decided once and then simply happen, while lunch is decided every day. The
// recurring detector already knows which is which, so this asks it rather than
// keeping a second opinion about what a bill is.
const BRANCHES = { committed: 'Committed', everyday: 'Everyday', kept: 'Kept' };

// Below a dollar a Sankey is a row of hairlines and a set of labels arguing over
// the same pixel — there is nothing honest to draw.
const MIN_TOTAL = 1;

// Seven leaves per branch is where a legend stops being readable; the rest fold.
const MAX_LEAVES = 7;

const catLabel = categoryLabel;

const toCents = (n) => Math.round(n * 100);
const sum = (xs, f) => xs.reduce((s, x) => s + f(x), 0);

/**
 * Split row totals across column totals in the only ratio the data supports.
 *
 * Rounding each cell on its own leaves rows and columns each a cent or two out,
 * which is exactly the failure a balancing diagram cannot survive. So: work in
 * cents, floor every cell, then hand the leftover cents back north-west first.
 * Both margins then close exactly, by construction rather than by luck.
 */
function allocate(rows, cols) {
  const R = rows.map(toCents);
  const C = cols.map(toCents);
  const total = R.reduce((s, x) => s + x, 0);
  const grid = R.map((r) => C.map((c) => (total ? Math.floor((r * c) / total) : 0)));
  const rowLeft = R.map((r, i) => r - grid[i].reduce((s, x) => s + x, 0));
  const colLeft = C.map((c, j) => c - grid.reduce((s, g) => s + g[j], 0));
  for (let i = 0; i < R.length; i++) {
    for (let j = 0; j < C.length && rowLeft[i] > 0; j++) {
      const take = Math.min(rowLeft[i], colLeft[j]);
      grid[i][j] += take;
      rowLeft[i] -= take;
      colLeft[j] -= take;
    }
  }
  return grid.map((g) => g.map((v) => v / 100));
}

/**
 * Force a set of children to sum to their parent, largest first.
 *
 * Two things pull them apart. Cent-level drift, which is nothing. And a category
 * that ended the month in credit — a refund for something bought earlier — which
 * cannot be drawn as a ribbon and would otherwise leave the visible leaves
 * out-summing the branch they hang off. Those come off the largest leaf, and are
 * named in `notes.credited` rather than quietly disappearing.
 */
function reconcile(leaves, target) {
  let diff = round2(target - sum(leaves, (l) => l.value));
  if (Math.abs(diff) < 0.005 || !leaves.length) return leaves;
  if (diff > 0) {
    leaves[0].value = round2(leaves[0].value + diff);
    return leaves;
  }
  const out = [];
  for (const l of leaves) {
    const take = Math.min(l.value, -diff);
    diff = round2(diff + take);
    const value = round2(l.value - take);
    if (value > 0) out.push({ ...l, value });
  }
  return out;
}

// Long tails become one leaf. A single leftover category keeps its own name —
// "Other (1)" tells you strictly less than "Bank fees" does.
function foldTail(rows) {
  if (rows.length <= MAX_LEAVES) return rows;
  const keep = rows.slice(0, MAX_LEAVES - 1);
  const rest = rows.slice(MAX_LEAVES - 1);
  keep.push({ category: null, fold: rest.length, total: round2(sum(rest, (r) => r.total)) });
  return keep;
}

/**
 * One month of money, as nodes and links.
 *
 * @param {object} opts
 * @param {string} opts.currency   which currency's ledger to read
 * @param {string} opts.month      'YYYY-MM'
 * @param {string} opts.asOf       treat this date as "today" (tests)
 */
export function moneyFlow({ currency = primaryCurrency(), month = monthOf(today()), asOf = today() } = {}) {
  const isCurrent = month === monthOf(asOf);
  const empty = (reason) => ({ available: false, reason, currency, month });
  // Rows dated after asOf (a bank's post-dated row) haven't happened yet.
  const upTo = isCurrent ? asOf : `${month}-31`;

  // ---------- where it came from ----------
  const inflows = db.prepare(`
    SELECT category_detail AS detail, SUM(-amount) AS total, COUNT(*) AS n
    FROM transactions
    WHERE currency = ? AND substr(date, 1, 7) = ? AND date <= ? AND ${INCOME_FILTER}
    GROUP BY category_detail`).all(currency, month, upTo);

  const byKind = new Map();
  for (const r of inflows) {
    const kind = incomeKind(r.detail);
    const cur = byKind.get(kind) || { kind, total: 0, n: 0 };
    cur.total += r.total;
    cur.n += r.n;
    byKind.set(kind, cur);
  }
  const sources = [...byKind.values()]
    .map((k) => ({ ...k, total: round2(k.total) }))
    .filter((k) => k.total > 0)
    .sort((a, b) => b.total - a.total);
  const income = round2(sum(sources, (s) => s.total));

  // ---------- where it went ----------
  const spendRows = db.prepare(`
    SELECT merchant_key, merchant, name, COALESCE(display_name, merchant, name) AS label, COALESCE(category, 'OTHER') AS category, amount
    FROM transactions
    WHERE currency = ? AND substr(date, 1, 7) = ? AND date <= ? AND ${SPEND_FILTER}`).all(currency, month, upTo);

  // The detector only reads the last twelve months, so a month older than that
  // has no rhythms to match and everything in it reads as chosen. Saying how many
  // repeating merchants were matched lets the page hedge instead of asserting.
  const streamKeys = new Set(detectStreams({ scope: 'spend', asOf })
    .filter((s) => s.currency === currency)
    .map((s) => s.merchantKey || merchantKey(s.rawMerchant || s.merchant)));

  const buckets = { committed: new Map(), everyday: new Map() };
  const matched = new Set();
  for (const r of spendRows) {
    const key = r.merchant_key || merchantKey(r.merchant || r.name);
    const branch = key && streamKeys.has(key) ? 'committed' : 'everyday';
    if (branch === 'committed') matched.add(key);
    buckets[branch].set(r.category, round2((buckets[branch].get(r.category) || 0) + r.amount));
  }

  let committed = round2(sum([...buckets.committed.values()], (v) => v));
  let everyday = round2(sum([...buckets.everyday.values()], (v) => v));
  // A branch that finishes the month at or below zero — more refunded than
  // charged — has no ribbon to draw. Folding it into its sibling keeps the two
  // halves of spending summing to the month rather than inventing a third state.
  //
  // The categories move with the money, which is the whole of the fold. Moving
  // only the totals used to leave the folded branch's leaves undrawn and its
  // refunds unmentioned, while the surviving branch's largest leaf silently
  // absorbed the difference: a leaf reading less than was spent on that category,
  // and nothing in `notes` to say why. Merged per category, the survivor is an
  // ordinary branch again — its leaves are what was charged, its credits come off
  // them by the same rule as everywhere else, and `notes.credited` names them.
  const fold = (from, into) => {
    for (const [category, total] of buckets[from]) {
      buckets[into].set(category, round2((buckets[into].get(category) || 0) + total));
    }
    buckets[from] = new Map();
  };
  if (committed <= 0) {
    fold('committed', 'everyday');
    everyday = round2(everyday + committed);
    committed = 0;
  } else if (everyday <= 0) {
    fold('everyday', 'committed');
    committed = round2(committed + everyday);
    everyday = 0;
  }
  let spend = round2(committed + everyday);
  // Refunds can outweigh charges outright — a cancelled holiday lands as one big
  // credit. There is no negative ribbon to draw and no branch left to hang it
  // off, so the month simply spent nothing and the credit is named in the notes.
  const netCredit = spend < 0 ? round2(-spend) : 0;
  if (spend <= 0) {
    committed = 0;
    everyday = 0;
    spend = 0;
  }

  if (income <= 0 && spend <= 0) return empty('nothing recorded in this month yet');
  if (Math.max(income, spend) < MIN_TOTAL) return empty('too little moved this month to draw');

  const kept = round2(Math.max(0, income - spend));
  const shortfall = round2(Math.max(0, spend - income));
  const total = round2(income + shortfall);

  // What the money kept then did — "invested" against "stayed in cash" — was
  // cut in Phase 4: a month's contributions were never reconciled against the
  // cash balances, so "stayed in cash" could claim money sat in chequing that
  // had in fact left it. Kept is one leaf until that reconciliation exists.

  // ---------- nodes ----------
  const nodes = [];
  const links = [];
  const push = (n) => { nodes.push(n); return n; };

  const sourceNodes = sources.map((s) => push({
    id: `in:${s.kind}`,
    label: INCOME_LABELS[s.kind] || 'Other income',
    column: 0,
    value: s.total,
    tone: 'income',
    payments: s.n,
  }));
  if (shortfall > 0) {
    // The fact the whole diagram exists to make visible: the month didn't pay
    // for itself, and the difference came out of money you already had.
    sourceNodes.push(push({
      id: 'in:shortfall',
      label: 'From savings',
      column: 0,
      value: shortfall,
      tone: 'shortfall',
    }));
  }

  const destSpec = [
    { key: 'committed', value: committed },
    { key: 'everyday', value: everyday },
    { key: 'kept', value: kept },
  ].filter((d) => d.value > 0);
  const destNodes = destSpec.map((d) => push({
    id: `to:${d.key}`,
    label: BRANCHES[d.key],
    column: 1,
    value: d.value,
    tone: d.key,
  }));

  const grid = allocate(sourceNodes.map((n) => n.value), destNodes.map((n) => n.value));
  sourceNodes.forEach((s, i) => destNodes.forEach((d, j) => {
    if (grid[i][j] > 0) links.push({ source: s.id, target: d.id, value: grid[i][j] });
  }));

  // ---------- leaves ----------
  const credited = [];
  for (const branch of ['committed', 'everyday']) {
    const rows = [...buckets[branch].entries()].map(([category, total]) => ({ category, total }));
    // Read off the bucket rather than off the drawn branch: a month whose credits
    // left no ribbon to hang them from is precisely the month that owes the
    // reader the explanation.
    for (const r of rows) if (r.total < 0) credited.push({ category: r.category, label: catLabel(r.category), total: round2(-r.total) });
    const dest = destNodes.find((n) => n.id === `to:${branch}`);
    if (!dest) continue;
    const leaves = reconcile(
      foldTail(rows.filter((r) => r.total > 0).sort((a, b) => b.total - a.total))
        .map((r) => ({
          id: `leaf:${branch}:${r.category || 'OTHER_FOLD'}`,
          label: r.fold ? `Other (${r.fold})` : catLabel(r.category),
          column: 2,
          value: r.total,
          tone: branch,
          category: r.category,
          fold: r.fold || null,
        }))
        // The folded tail can outweigh the smallest named leaf, so the order is
        // re-established before anything is taken off "the largest".
        .sort((a, b) => b.value - a.value),
      dest.value,
    );
    for (const l of leaves) {
      push(l);
      links.push({ source: dest.id, target: l.id, value: l.value });
    }
  }

  const keptNode = destNodes.find((n) => n.id === 'to:kept');
  if (keptNode) {
    const leaf = push({ id: 'leaf:kept:all', label: 'Kept', column: 2, value: keptNode.value, tone: 'kept' });
    links.push({ source: keptNode.id, target: leaf.id, value: leaf.value });
  }

  return {
    available: true,
    currency,
    month,
    total,
    nodes,
    links,
    notes: {
      income,
      spend,
      committed,
      everyday,
      kept,
      shortfall,
      fromSavings: shortfall > 0,
      // The month's true savings rate (savingsrate.js): what was kept here plus
      // what payroll, the match and vests saved before it reached the ledger.
      savingsRate: savingsRate({ currency, from: monthStart(month), to: monthEnd(month), asOf }).rate,
      committedShare: spend > 0 ? round2((committed / spend) * 100) : null,
      // How many repeating merchants the month actually matched — zero means the
      // split is "everything was chosen", which is a claim the page should hedge
      // rather than state.
      committedMerchants: matched.size,
      // Categories that ended the month in credit, kept out of the ribbons and
      // reported here so the difference is explained rather than hidden.
      credited: credited.sort((a, b) => b.total - a.total),
      netCredit,
      isCurrent,
      daysElapsed: isCurrent ? Number(asOf.slice(8, 10)) : daysInMonth(month),
      daysInMonth: daysInMonth(month),
    },
  };
}
