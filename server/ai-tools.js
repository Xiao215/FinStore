import db from './db.js';
import {
  SPEND_FILTER, INCOME_FILTER, SPEND_KINDS, NON_SPEND_CATEGORIES, activeCurrencies,
  primaryCurrency, round2, today, monthOf, currentValue, incomeKind, INCOME_LABELS,
  isIsoDate, isDebtType, localDate,
} from './analytics.js';
import { valueSeries } from './series.js';
import { merchantKey, detectStreams } from './recurring.js';
import { generateInsights } from './insights.js';
import { budgetStatus } from './budgets.js';
import { cashForecast, safeToSpend } from './forecast.js';
import { portfolioAnalysis } from './portfolio.js';
import { periodGain, GAIN_PERIODS } from './performance.js';
import { goalsWithStatus } from './goals.js';
import { registeredStatus } from './registered.js';
import { freshness } from './freshness.js';
import { listCategories } from './categories.js';
import { SUB } from './spending.js';
import { savingsRate, DEFINITION as SAVINGS_DEFINITION } from './savingsrate.js';
import { P2P, safeMerchant, safeLabel, SPEND_CATEGORIES, accountRef, accountLabel, kindName, refId } from './ai-redact.js';

// The agent's tools — the only way an AI reaches the ledger.
//
// The rule every tool follows: answer the question asked, at the coarsest
// grain that answers it. Totals and groups by default; individual charges only
// from list_transactions, twenty at most, with no ids. Accounts appear only as
// FinStore's own references ("credit card A3", see ai-redact.js), never by
// name or number. Nothing here writes. Every result still passes through the
// scrubber on its way out (ai-agent.js), so a name that slips into a label
// doesn't slip out.
//
// Arguments are checked, not guessed at. A filter the agent got wrong (a
// category that doesn't exist, a currency with no accounts, an account
// reference nobody has, a date that isn't one) comes back as an error that
// says what is accepted, because silently dropping it answers a different
// question: "groceries" quietly becoming "everything" is a wrong number stated
// with confidence. Left out, each falls back to something sensible and the
// result says what it covered.
//
// Each tool is { name, description, inputSchema, run(args), describe(args) }.
// `describe` is the line the Ask panel shows while the agent works.

class ArgError extends Error {}
const bad = (message) => { throw new ArgError(message); };

// Results carry category CODES, not display names, so the agent can feed a
// group it just saw straight back in as a filter. Labels are only for the
// progress lines a person reads.
const LABELS = {
  FOOD_AND_DRINK: 'Food & drink', GENERAL_MERCHANDISE: 'Shopping', TRANSPORTATION: 'Transport',
  ENTERTAINMENT: 'Entertainment', TRAVEL: 'Travel', RENT_AND_UTILITIES: 'Rent & utilities',
  GENERAL_SERVICES: 'Services', PERSONAL_CARE: 'Personal care', MEDICAL: 'Medical',
  HOME_IMPROVEMENT: 'Home', GOVERNMENT_AND_NON_PROFIT: 'Gov & non-profit', BANK_FEES: 'Bank fees', OTHER: 'Other',
};
const catLabel = (c) => LABELS[c] || String(c || 'Other').replace(/_/g, ' ').toLowerCase();
// Whether a row is spending is the row's kind (classify.js); before it is
// classified, the bank's category decides, as everywhere else.
const NON_SPEND = new Set(NON_SPEND_CATEGORIES);
const isSpend = (r) => !r.pending && !r.excluded && (r.kind ? SPEND_KINDS.includes(r.kind) : !NON_SPEND.has(r.category));

// ---------- arguments ----------

const given = (v) => v != null && v !== '' && !(Array.isArray(v) && !v.length);

function currencyArg(c) {
  if (!given(c)) return null;
  const code = String(c).trim().toUpperCase();
  const active = activeCurrencies();
  if (active.includes(code)) return code;
  return bad(`No accounts are in "${c}". The currencies here are ${active.join(', ') || 'none yet'}.`);
}

// Spending categories, and the sub-categories under them, by code or by the
// label a person reads. "FOOD_AND_DRINK", "food_and_drink" and "Food & drink"
// are the same category; "FOOD_AND_DRINK_GROCERIES" or "Groceries" narrows it.
function categoryIndex() {
  const spend = new Set(SPEND_CATEGORIES());
  const byName = new Map();
  for (const c of listCategories()) {
    if (!spend.has(c.key)) continue;
    const top = { category: c.key, subcategory: null };
    byName.set(c.key.toLowerCase(), top);
    byName.set(c.label.toLowerCase(), top);
    for (const s of c.subcategories) {
      const sub = { category: c.key, subcategory: s.key };
      byName.set(s.key.toLowerCase(), sub);
      if (!byName.has(s.label.toLowerCase())) byName.set(s.label.toLowerCase(), sub);
    }
  }
  for (const k of spend) if (!byName.has(k.toLowerCase())) byName.set(k.toLowerCase(), { category: k, subcategory: null });
  return byName;
}
function categoryArg(c) {
  if (!given(c)) return { category: null, subcategory: null };
  const hit = categoryIndex().get(String(c).trim().toLowerCase());
  if (hit) return hit;
  return bad(`Unknown spending category "${c}". Use a code from "categories" or "subcategories" in your instructions, or group by category to see which ones have spending.`);
}

const escapeLike = (s) => String(s).replace(/[\\%_]/g, '\\$&');

const merchantsOf = (list) => (Array.isArray(list) ? list : typeof list === 'string' ? [list] : [])
  .map((m) => String(m).trim()).filter((m) => m.length >= 2).slice(0, 10);

function dateArg(v, name) {
  if (!given(v)) return null;
  const s = String(v).trim();
  if (!isIsoDate(s)) bad(`"${name}" must be a calendar date written YYYY-MM-DD (got "${v}").`);
  return s;
}
// A missing date falls back to something sensible and the result says which
// period it covers; a wrong one is an error.
function periodOf(from, to, fallbackFrom = `${monthOf(today())}-01`) {
  const f = dateArg(from, 'from') || fallbackFrom;
  // Nothing has happened after today: a row the bank dated later this month
  // (a post-dated charge) isn't spending or income yet, as on every page.
  const asked = dateArg(to, 'to') || today();
  const t = asked > today() ? today() : asked;
  if (f > today()) bad(`The period starts (${f}) after today (${today()}); there's nothing in it yet.`);
  if (t < f) bad(`The period ends (${t}) before it starts (${f}).`);
  return { from: f, to: t };
}
const periodLabel = (from, to, fallback) => {
  try { const p = periodOf(from, to, fallback); return `${p.from} → ${p.to}`; } catch { return ''; }
};

// ---------- accounts ----------

function allAccounts() {
  return db.prepare(`
    SELECT a.id, a.type, a.subtype, a.currency, a.balance_current, a.balance_available, a.credit_limit,
           a.apr, a.minimum_payment, a.role, a.include_in_net_worth, a.closed_at,
           i.institution_name, i.status, i.last_sync, i.is_manual
    FROM accounts a JOIN items i ON i.id = a.item_id
    ORDER BY a.closed_at IS NOT NULL,
      CASE a.type WHEN 'depository' THEN 0 WHEN 'credit' THEN 1 WHEN 'loan' THEN 2 WHEN 'investment' THEN 3 ELSE 4 END,
      a.currency, a.id`).all();
}

/** Account references ("A3", or the label "credit card A3") → row ids. */
function accountsArg(list) {
  if (!given(list)) return [];
  const known = new Set(allAccounts().map((a) => a.id));
  const ids = (Array.isArray(list) ? list : [list]).slice(0, 10).map((v) => {
    const id = refId(String(v).replace(/^.*\s(?=a?\d+\s*$)/i, ''));
    if (id == null || !known.has(id)) bad(`Unknown account "${v}". Use a reference like "A3" from the accounts tool or the account list in your instructions.`);
    return id;
  });
  return [...new Set(ids)];
}

// The currency a filtered question is in: the one asked for, else the
// accounts' own when they share one, else the main currency.
function currencyFor(a, ids = []) {
  const asked = currencyArg(a.currency);
  if (asked || !ids.length) return asked || primaryCurrency();
  const own = [...new Set(allAccounts().filter((x) => ids.includes(x.id)).map((x) => x.currency))];
  if (own.length > 1) bad(`Those accounts are in different currencies (${own.join(', ')}). Ask about one currency at a time.`);
  return own[0];
}

const labelOf = (id, rows = allAccounts()) => {
  const a = rows.find((x) => x.id === id);
  return a ? accountLabel(a) : accountRef(id);
};
const syncedOn = (utc) => (utc ? localDate(new Date(`${utc.replace(' ', 'T')}Z`)) : null);

// ---------- spending queries ----------

// The filters shared by every spending-shaped tool.
function spendWhere({ currency, from, to, category, subcategory, merchants, accounts = [] }) {
  const where = [SPEND_FILTER, 'currency = ?', 'date BETWEEN ? AND ?'];
  const args = [currency, from, to];
  if (category) { where.push('category = ?'); args.push(category); }
  if (subcategory) { where.push(`${SUB} = ?`); args.push(subcategory); }
  if (accounts.length) { where.push(`account_id IN (${accounts.map(() => '?').join(', ')})`); args.push(...accounts); }
  if (merchants.length) {
    where.push(`(${merchants.map(() => "(merchant LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\' OR display_name LIKE ? ESCAPE '\\')").join(' OR ')})`);
    for (const m of merchants) {
      const pat = `%${escapeLike(m)}%`;
      args.push(pat, pat, pat);
    }
  }
  return { sql: `FROM transactions WHERE ${where.join(' AND ')}`, args };
}

// Everything a spending-shaped tool filters by, checked.
function spendFilters(a, p) {
  const accounts = accountsArg(a.accounts);
  return {
    currency: currencyFor(a, accounts), ...p, ...categoryArg(a.category),
    merchants: merchantsOf(a.merchants), accounts,
  };
}
const echo = (f) => ({
  ...(f.category ? { category: f.category } : {}),
  ...(f.subcategory ? { subcategory: f.subcategory } : {}),
  ...(f.merchants.length ? { merchants: f.merchants } : {}),
  ...(f.accounts.length ? { accounts: f.accounts.map(accountRef) } : {}),
});

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const GROUPS = {
  category: { col: `COALESCE(category, 'OTHER')`, order: 'total DESC', cap: 20 },
  subcategory: { col: `COALESCE(${SUB}, COALESCE(category, 'OTHER'))`, order: 'total DESC', cap: 25 },
  // Grouped on the bank's text so redaction can test it; the person's name for the merchant rides along.
  merchant: { col: 'COALESCE(merchant, name)', shown: 'MAX(display_name)', extra: 'MAX(name)', order: 'total DESC', cap: 20 },
  account: { col: 'account_id', order: 'total DESC', cap: 20 },
  month: { col: 'substr(date, 1, 7)', order: 'key', cap: 36 },
  week: { col: `strftime('%Y-W%W', date)`, order: 'key', cap: 60 },
  weekday: { col: `CAST(strftime('%w', date) AS INTEGER)`, order: 'key', cap: 7 },
};

function grouped(groupBy, sql, args) {
  const g = Object.hasOwn(GROUPS, groupBy ?? '') ? GROUPS[groupBy] : null;
  if (!g) return undefined;
  const rows = db.prepare(`SELECT ${g.col} AS key, ${g.shown || 'NULL'} AS shown, ${g.extra || 'NULL'} AS extra, SUM(amount) AS total, COUNT(*) AS n ${sql} GROUP BY key ORDER BY ${g.order}`).all(...args);
  const accts = groupBy === 'account' ? allAccounts() : null;
  // Two people paid through Zelle collapse into one anonymous row, not two.
  const merged = new Map();
  for (const r of rows) {
    let key = r.key;
    if (groupBy === 'merchant') key = safeLabel(r.shown, `${key || ''} ${r.extra || ''}`.trim()) === 'Person-to-person payment' ? 'Person-to-person payment' : safeLabel(r.shown, key);
    if (groupBy === 'weekday') key = WEEKDAYS[key];
    if (groupBy === 'account') key = labelOf(key, accts);
    const m = merged.get(key) || { key, total: 0, transactions: 0 };
    m.total = round2(m.total + r.total);
    m.transactions += r.n;
    merged.set(key, m);
  }
  const out = [...merged.values()];
  if (g.order !== 'key') out.sort((a, b) => b.total - a.total);
  return out.length > g.cap ? { groups: out.slice(0, g.cap), more_groups_not_shown: out.length - g.cap } : { groups: out };
}

// A total is in one currency. When the agent didn't name one (or an account,
// which has one), the other currencies' totals for the same filters come
// alongside, each on its own, so "how much did I spend" can't silently mean
// "how much in USD" — and two currencies are never added into one number.
function otherCurrencies(a, f, totalIn) {
  if (given(a.currency) || f.accounts?.length) return {};
  const others = activeCurrencies().filter((c) => c !== f.currency)
    .map((c) => ({ currency: c, ...totalIn(c) }))
    .filter((o) => o.n > 0)
    .map((o) => ({ currency: o.currency, total: round2(o.total), transactions: o.n }));
  return others.length ? { other_currencies_not_added: others } : {};
}

const filterLabel = (a) => [
  a.category && catLabel(a.category),
  ...merchantsOf(a.merchants).map((m) => `“${m}”`),
  ...(given(a.accounts) ? [(Array.isArray(a.accounts) ? a.accounts : [a.accounts]).slice(0, 3).join(', ')] : []),
].filter(Boolean).join(', ');

// What a row that isn't spending is, said without the name on it: a
// paycheque names the employer, a transfer names the account.
function rowLabel(r) {
  const kind = r.kind || (r.category === 'INCOME' ? 'income'
    : r.category === 'TRANSFER_IN' || r.category === 'TRANSFER_OUT' ? 'transfer'
      : r.category === 'LOAN_PAYMENTS' ? 'loan_payment' : null);
  switch (kind) {
    case 'income': return `Income: ${INCOME_LABELS[incomeKind(r.category_detail)]}`;
    case 'transfer': return 'Transfer between your own accounts';
    case 'card_payment': return 'Credit card payment';
    case 'loan_payment': return 'Loan or card payment';
    case 'investment': return 'Money moved to or from investments';
    default: return safeLabel(r.display_name, r.raw);
  }
}

// ---------- the tools ----------

const PERIOD_PROPS = {
  from: { type: 'string', description: 'Start date, YYYY-MM-DD inclusive' },
  to: { type: 'string', description: 'End date, YYYY-MM-DD inclusive (default today)' },
  currency: { type: 'string', description: 'Currency code; default is the main currency (or the filtered accounts\' own)' },
};
const ACCOUNTS_PROP = {
  type: 'array', items: { type: 'string' },
  description: 'Only these accounts, by reference ("A3"). See the accounts tool or the account list in your instructions.',
};
const FILTER_PROPS = {
  category: { type: 'string', description: 'A spending category or sub-category code, exactly (see the lists in your instructions)' },
  merchants: { type: 'array', items: { type: 'string' }, description: 'Merchant names or distinctive parts of them (matched as substrings). Resolve them with find_merchants first.' },
  accounts: ACCOUNTS_PROP,
};
const GAIN_KEYS = GAIN_PERIODS.map((p) => p.key);

export const TOOLS = [
  {
    name: 'accounts',
    description: 'Every account, one row each, by reference ("A3"). Names and numbers are never shown: an account named in the question arrives as e.g. "credit card A3". Per account: kind, institution, currency, balance (for cards and loans, what is owed), available balance or credit, credit limit and utilisation, APR and minimum payment where known, its role, whether it counts in net worth, when it last synced, and its most recent transaction. Give one reference to also see an investment account\'s holdings. Use the references to filter other tools to one account.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['all', 'cash', 'credit', 'loan', 'investment', 'other'], description: 'Only accounts of this kind (default all)' },
        include_closed: { type: 'boolean', description: 'Also list closed accounts (default false)' },
        accounts: ACCOUNTS_PROP,
      },
    },
    describe: (a) => (given(a.accounts) ? `Looked at ${[].concat(a.accounts).slice(0, 3).join(', ')}` : 'Looked up accounts'),
    run(a) {
      const ids = accountsArg(a.accounts);
      const kinds = { cash: ['depository'], credit: ['credit'], loan: ['loan'], investment: ['investment'] };
      if (given(a.kind) && a.kind !== 'all' && a.kind !== 'other' && !Object.hasOwn(kinds, a.kind)) bad(`"kind" is one of all, cash, credit, loan, investment, other.`);
      const lastTx = new Map(db.prepare('SELECT account_id, MAX(date) AS d FROM transactions WHERE pending = 0 GROUP BY account_id').all().map((r) => [r.account_id, r.d]));
      const rows = allAccounts().filter((x) => {
        if (ids.length) return ids.includes(x.id);
        if (x.closed_at && !a.include_closed) return false;
        if (!a.kind || a.kind === 'all') return true;
        if (a.kind === 'other') return !Object.values(kinds).flat().includes(x.type);
        return (Object.hasOwn(kinds, a.kind) ? kinds[a.kind] : []).includes(x.type);
      });
      const fresh = freshness();
      const accounts = rows.map((x) => {
        const debt = isDebtType(x.type);
        const out = {
          ref: accountRef(x.id), label: accountLabel(x), kind: kindName(x), type: x.type,
          institution: x.institution_name, currency: x.currency,
          ...(debt ? { owed: round2(x.balance_current) } : { balance: round2(x.balance_current) }),
        };
        if (x.balance_available != null) out[debt ? 'available_credit' : 'available'] = round2(x.balance_available);
        if (x.credit_limit != null) {
          out.credit_limit = round2(x.credit_limit);
          if (x.credit_limit > 0) out.utilization_pct = round2((x.balance_current / x.credit_limit) * 100);
        }
        if (x.apr != null) out.apr_pct = x.apr;
        if (x.minimum_payment != null) out.minimum_payment = round2(x.minimum_payment);
        if (x.role) out.role = x.role;
        if (x.include_in_net_worth === 0) out.counted_in_net_worth = false;
        if (x.closed_at) out.closed_on = String(x.closed_at).slice(0, 10);
        if (x.is_manual) out.entered_by_hand = true;
        else {
          out.last_synced = syncedOn(x.last_sync);
          if (x.status && x.status !== 'ok') out.connection = x.status;
        }
        if (lastTx.has(x.id)) out.last_transaction = lastTx.get(x.id);
        return out;
      });
      const result = { today: today(), accounts };
      if (ids.length === 1 && rows[0]?.type === 'investment') {
        const id = ids[0];
        const total = rows[0].balance_current || 0;
        result.holdings = db.prepare(`
          SELECT s.ticker, s.name, s.type, h.quantity, h.value, h.cost_basis, h.currency
          FROM holdings h JOIN securities s ON s.id = h.security_id
          WHERE h.account_id = ? ORDER BY h.value DESC LIMIT 20`).all(id)
          .map((h) => ({
            ticker: h.ticker, security: h.name, type: h.type, quantity: h.quantity, value: round2(h.value),
            ...(h.cost_basis != null ? { cost_basis: round2(h.cost_basis), gain: round2(h.value - h.cost_basis) } : {}),
            ...(total > 0 ? { share_pct: round2((h.value / total) * 100) } : {}), currency: h.currency,
          }));
      }
      const stale = Object.entries(fresh.byCurrency || {}).filter(([, v]) => v.stale).map(([c, v]) => ({ currency: c, data_as_of: v.dataAsOf }));
      if (stale.length) result.stale_data = stale;
      if (!accounts.length) result.note = ids.length ? 'No such account.' : 'No accounts match.';
      return result;
    },
  },

  {
    name: 'find_merchants',
    description: 'Look up how merchants actually appear in the ledger before filtering by them — bank descriptors are messy ("UBER *TRIP", "Uber Eats"). Returns matching merchant names with charge counts, amount spent per currency (never added across currencies), first/last date and usual category.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string', description: 'A name or part of one, e.g. "uber" or "coffee"' } },
      required: ['query'],
    },
    describe: (a) => `Looked up merchants matching “${a.query}”`,
    run({ query }) {
      const q = String(query || '').trim();
      if (q.length < 2) return { error: 'Give at least two characters.' };
      const pat = `%${escapeLike(q)}%`;
      const rows = db.prepare(`
        SELECT merchant, name, COALESCE(merchant, name) AS raw, display_name, category, kind, excluded, amount, date, pending, currency
        FROM transactions
        WHERE COALESCE(kind, '') NOT IN ('income', 'card_payment', 'loan_payment', 'investment')
          AND COALESCE(category, '') <> 'INCOME'
          AND (merchant LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\' OR display_name LIKE ? ESCAPE '\\')
        ORDER BY date DESC`).all(pat, pat, pat)
        .map((r) => ({ ...r, label: r.display_name || r.raw }));
      const byKey = new Map();
      let p2p = 0;
      for (const r of rows) {
        if (P2P.test(r.raw || '') || P2P.test(r.name || '') || P2P.test(r.label || '')) { p2p++; continue; }
        if (!isSpend(r)) continue;
        const key = merchantKey(r.label) || r.label.toLowerCase();
        // Spent per currency: one merchant can bill in two (a CAD and a USD
        // card at the same chain), and the two are never added.
        const m = byKey.get(key) || { merchant: r.label, charges: 0, spent: {}, first: r.date, last: r.date, categories: {} };
        m.charges++;
        if (isSpend(r)) m.spent[r.currency] = round2((m.spent[r.currency] || 0) + r.amount);
        m.first = r.date;
        m.categories[r.category || 'OTHER'] = (m.categories[r.category || 'OTHER'] || 0) + 1;
        byKey.set(key, m);
      }
      const merchants = [...byKey.values()]
        .sort((a, b) => b.charges - a.charges)
        .slice(0, 15)
        .map(({ categories, ...m }) => ({ ...m, usual_category: Object.entries(categories).sort((a, b) => b[1] - a[1])[0][0] }));
      return {
        merchants,
        ...(p2p ? { person_to_person_payments_matched: p2p } : {}),
        ...(!merchants.length && !p2p ? { note: 'No merchant matches. Try a shorter or different spelling.' } : {}),
      };
    },
  },

  {
    name: 'spending',
    description: 'Money spent in a period (transfers between your own accounts, card payments and income are excluded; refunds net against their category). Optionally filtered by category or sub-category, merchants and/or accounts, and grouped by category, subcategory, merchant, account, month, week or weekday. The total is in one currency; without a currency, other currencies come back separately and are never added to it.',
    inputSchema: {
      type: 'object',
      properties: {
        ...PERIOD_PROPS, ...FILTER_PROPS,
        group_by: { type: 'string', enum: ['none', 'category', 'subcategory', 'merchant', 'account', 'month', 'week', 'weekday'] },
      },
      required: ['from'],
    },
    describe: (a) => ['Spending', filterLabel(a), periodLabel(a.from, a.to), a.group_by && a.group_by !== 'none' ? `by ${a.group_by}` : ''].filter(Boolean).join(' · '),
    run(a) {
      const p = periodOf(a.from, a.to);
      const f = spendFilters(a, p);
      const { sql, args } = spendWhere(f);
      const t = db.prepare(`SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS n ${sql}`).get(...args);
      return {
        currency: f.currency, from: p.from, to: p.to, ...echo(f),
        total: round2(t.total), transactions: t.n,
        ...(grouped(a.group_by, sql, args) || {}),
        ...otherCurrencies(a, f, (c) => {
          const o = spendWhere({ ...f, currency: c });
          return db.prepare(`SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS n ${o.sql}`).get(...o.args);
        }),
      };
    },
  },

  {
    name: 'compare_periods',
    description: 'Compare spending between two periods, overall or per category/subcategory/merchant/account, with the change and percentage for each. Use for "did X go up", "this month vs last", "before vs after".',
    inputSchema: {
      type: 'object',
      properties: {
        first: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } }, required: ['from', 'to'] },
        second: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } }, required: ['from', 'to'] },
        group_by: { type: 'string', enum: ['none', 'category', 'subcategory', 'merchant', 'account'] },
        ...FILTER_PROPS,
        currency: PERIOD_PROPS.currency,
      },
      required: ['first', 'second'],
    },
    describe: (a) => ['Compared spending', filterLabel(a), `${periodLabel(a.first?.from, a.first?.to)} vs ${periodLabel(a.second?.from, a.second?.to)}`].filter(Boolean).join(' · '),
    run(a) {
      if (!a.first || !a.second) bad('Give both periods: first: { from, to } and second: { from, to }.');
      const base = spendFilters(a, {});
      const side = (range) => {
        const p = periodOf(range?.from, range?.to);
        const { sql, args } = spendWhere({ ...base, ...p });
        const t = db.prepare(`SELECT COALESCE(SUM(amount), 0) AS total, COUNT(*) AS n ${sql}`).get(...args);
        const g = ['category', 'subcategory', 'merchant', 'account'].includes(a.group_by) ? grouped(a.group_by, sql, args)?.groups || [] : [];
        return { period: p, total: round2(t.total), transactions: t.n, groups: g };
      };
      const one = side(a.first);
      const two = side(a.second);
      const pct = (x, y) => (x ? round2(((y - x) / Math.abs(x)) * 100) : null);
      const out = {
        currency: base.currency, ...echo(base),
        first: { ...one.period, total: one.total, transactions: one.transactions },
        second: { ...two.period, total: two.total, transactions: two.transactions },
        change: round2(two.total - one.total), change_pct: pct(one.total, two.total),
      };
      if (one.groups.length || two.groups.length) {
        const keys = new Set([...one.groups, ...two.groups].map((g) => g.key));
        const find = (side, k) => side.groups.find((g) => g.key === k)?.total || 0;
        out.groups = [...keys]
          .map((k) => ({ key: k, first: find(one, k), second: find(two, k), change: round2(find(two, k) - find(one, k)), change_pct: pct(find(one, k), find(two, k)) }))
          .sort((x, y) => Math.abs(y.change) - Math.abs(x.change))
          .slice(0, 15);
      }
      return out;
    },
  },

  {
    name: 'list_transactions',
    description: 'Individual transactions — only when specific ones matter ("what was that big charge", "my last few Uber rides", "what went into my savings account"). Spending only by default; include "all" to also see income, refunds, transfers and card payments in the account(s), each with its direction. At most 20, newest or largest first. Prefer the aggregate tools for totals.',
    inputSchema: {
      type: 'object',
      properties: {
        ...PERIOD_PROPS, ...FILTER_PROPS,
        include: { type: 'string', enum: ['spending', 'all'], description: 'spending (default) or all money in and out' },
        min_amount: { type: 'number' },
        sort: { type: 'string', enum: ['largest', 'recent'] },
        limit: { type: 'integer', minimum: 1, maximum: 20 },
      },
      required: ['from'],
    },
    describe: (a) => [a.include === 'all' ? 'Listed transactions' : 'Listed charges', filterLabel(a), periodLabel(a.from, a.to), a.sort === 'largest' ? 'largest first' : ''].filter(Boolean).join(' · '),
    run(a) {
      const p = periodOf(a.from, a.to);
      const f = spendFilters(a, p);
      const all = a.include === 'all';
      let { sql, args } = spendWhere(f);
      if (all) {
        // The same filters over every row that isn't set aside, money in and
        // out alike.
        sql = sql.replace(SPEND_FILTER, 'excluded = 0');
      }
      const amount = all ? 'ABS(amount)' : 'amount';
      if (Number.isFinite(a.min_amount)) { sql += ` AND ${amount} >= ?`; args = [...args, a.min_amount]; }
      const limit = Math.min(Math.max(Number(a.limit) || 10, 1), 20);
      const matching = db.prepare(`SELECT COUNT(*) AS n ${sql}`).get(...args).n;
      const rows = db.prepare(`SELECT date, display_name, merchant, name, COALESCE(merchant, name) AS raw, amount, category, category_detail,
          kind, pending, account_id, pair_id ${sql}
        ORDER BY ${a.sort === 'largest' ? `${amount} DESC` : 'date DESC'} LIMIT ?`).all(...args, limit);
      const accts = allAccounts();
      const otherLeg = db.prepare('SELECT account_id FROM transactions WHERE pair_id = ? AND account_id != ? LIMIT 1');
      const safeRow = (r) => (P2P.test(`${r.merchant || ''} ${r.name || ''} ${r.display_name || ''}`)
        ? 'Person-to-person payment'
        : safeLabel(r.display_name, r.raw));
      return {
        currency: f.currency, from: p.from, to: p.to, ...echo(f), matching, shown: rows.length,
        transactions: rows.map((r) => {
          const other = all && r.pair_id ? otherLeg.get(r.pair_id, r.account_id) : null;
          return all
            ? {
              date: r.date, what: rowLabel(r), direction: r.amount >= 0 ? 'out' : 'in', amount: round2(Math.abs(r.amount)),
              category: r.category, kind: r.kind, in_account: labelOf(r.account_id, accts),
              ...(other ? { other_side: labelOf(other.account_id, accts) } : {}),
              ...(r.pending ? { pending: true } : {}),
            }
            : { date: r.date, merchant: safeRow(r), amount: r.amount, category: r.category };
        }),
      };
    },
  },

  {
    name: 'income',
    description: 'Money received in a period: pay, contract work, tax refunds, interest and dividends. Group by month or by kind. Sources are described by kind, never by employer name. The total is in one currency; without a currency, other currencies come back separately and are never added to it.',
    inputSchema: {
      type: 'object',
      properties: { ...PERIOD_PROPS, accounts: ACCOUNTS_PROP, group_by: { type: 'string', enum: ['none', 'month', 'kind'] } },
      required: ['from'],
    },
    describe: (a) => ['Income', filterLabel(a), periodLabel(a.from, a.to), a.group_by && a.group_by !== 'none' ? `by ${a.group_by}` : ''].filter(Boolean).join(' · '),
    run(a) {
      const p = periodOf(a.from, a.to);
      const accounts = accountsArg(a.accounts);
      const currency = currencyFor(a, accounts);
      const inAccounts = accounts.length ? ` AND account_id IN (${accounts.join(', ')})` : '';
      const incomeIn = (c) => db.prepare(`
        SELECT date, -amount AS amount, category_detail FROM transactions
        WHERE ${INCOME_FILTER} AND currency = ? AND date BETWEEN ? AND ?${inAccounts}`).all(c, p.from, p.to);
      const rows = incomeIn(currency);
      const out = {
        currency, from: p.from, to: p.to, ...(accounts.length ? { accounts: accounts.map(accountRef) } : {}),
        total: round2(rows.reduce((s, r) => s + r.amount, 0)), deposits: rows.length,
      };
      Object.assign(out, otherCurrencies(a, { currency, accounts }, (c) => {
        const r = incomeIn(c);
        return { total: r.reduce((s, x) => s + x.amount, 0), n: r.length };
      }));
      if (a.group_by === 'month' || a.group_by === 'kind') {
        const m = new Map();
        for (const r of rows) {
          const key = a.group_by === 'month' ? r.date.slice(0, 7) : INCOME_LABELS[incomeKind(r.category_detail)];
          m.set(key, round2((m.get(key) || 0) + r.amount));
        }
        out.groups = [...m].map(([key, total]) => ({ key, total })).sort((x, y) => (a.group_by === 'month' ? x.key.localeCompare(y.key) : y.total - x.total));
      }
      return out;
    },
  },

  {
    name: 'balances',
    description: 'Current totals by kind — cash, investments, other assets (property, vehicles, valuables), debts — and net worth, per currency, as of the latest sync, with how current the data is. Accounts the user has taken out of net worth are not counted. For one account at a time, use the accounts tool.',
    inputSchema: { type: 'object', properties: {} },
    describe: () => 'Checked current balances',
    run() {
      const fresh = freshness();
      return {
        today: today(),
        currencies: activeCurrencies().map((c) => ({
          currency: c,
          cash: currentValue('cash', c), investments: currentValue('investments', c),
          // Property, vehicles and other hand-valued things: without this line
          // cash + investments − debts doesn't add up to net worth.
          other_assets: round2(currentValue('net_worth', c) + currentValue('debt', c)
            - currentValue('cash', c) - currentValue('investments', c)),
          debts_owed: currentValue('debt', c), net_worth: currentValue('net_worth', c),
          ...(fresh.byCurrency?.[c] ? { data_as_of: fresh.byCurrency[c].dataAsOf, stale: fresh.byCurrency[c].stale } : {}),
        })),
      };
    },
  },

  {
    name: 'net_worth_history',
    description: 'How net worth (or cash, investments, debt, or one account\'s balance) moved over time: month-end values plus the start and end of the period.',
    inputSchema: {
      type: 'object',
      properties: {
        measure: { type: 'string', enum: ['net_worth', 'cash', 'investments', 'debt'] },
        account: { type: 'string', description: 'One account\'s own balance instead, by reference ("A3")' },
        ...PERIOD_PROPS,
      },
    },
    describe: (a) => (given(a.account) ? `Balance history of ${a.account}` : `${({ cash: 'Cash', investments: 'Investments', debt: 'Debt' })[a.measure] || 'Net worth'} over time`),
    run(a) {
      const [accountId] = accountsArg(given(a.account) ? [a.account] : []);
      const measure = accountId ? 'account' : ['net_worth', 'cash', 'investments', 'debt'].includes(a.measure) ? a.measure : 'net_worth';
      const currency = currencyFor(a, accountId ? [accountId] : []);
      const what = accountId ? { account_ref: accountRef(accountId), measure: labelOf(accountId) } : { measure };
      // The whole history: an account linked later shows up in
      // added_by_new_accounts instead of cutting the history short.
      const series = valueSeries(measure, currency, accountId ?? null, { complete: false });
      if (!series.length) return { ...what, currency, note: 'No balance history yet.' };
      const p = periodOf(a.from, a.to, series[0].date);
      const inRange = series.filter((pt) => pt.date >= p.from && pt.date <= p.to);
      if (!inRange.length) return { ...what, currency, note: `No history between ${p.from} and ${p.to}; it starts ${series[0].date}.` };
      const monthEnds = new Map();
      for (const pt of inRange) monthEnds.set(pt.date.slice(0, 7), pt);
      const points = [inRange[0], ...monthEnds.values()].filter((pt, i, arr) => arr.findIndex((x) => x.date === pt.date) === i).slice(-40);
      const first = inRange[0];
      const last = inRange[inRange.length - 1];
      return {
        ...what, currency, history_starts: series[0].date,
        ...(accountId && isDebtType(allAccounts().find((x) => x.id === accountId)?.type) ? { values_are: 'amount owed' } : {}),
        start: { date: first.date, value: round2(first.value) }, end: { date: last.date, value: round2(last.value) },
        change: round2(last.value - first.value),
        // Accounts first seen inside the period add their opening balance to
        // the total; that is when counting began, not money arriving. Accounts
        // closed inside it take their last balance away (usually into the
        // account that replaced them, which then joins); that is when counting
        // stopped, not money lost. The change excluding both is what activity
        // and markets did.
        added_by_new_accounts: round2(((last.joined ?? 0) + (last.left ?? 0)) - ((first.joined ?? 0) + (first.left ?? 0))),
        removed_by_closed_accounts: round2((last.left ?? 0) - (first.left ?? 0)),
        change_excluding_new_accounts: round2((last.value - (last.joined ?? 0)) - (first.value - (first.joined ?? 0))),
        month_ends: points.map((pt) => ({ date: pt.date, value: round2(pt.value) })),
      };
    },
  },

  {
    name: 'investment_performance',
    description: 'How the investments did over a period, in money: value at the start and end, what was put in or taken out, and the market gain or loss (the change that was not contributions). Overall per currency, or for chosen investment accounts, with each account\'s own figures.',
    inputSchema: {
      type: 'object',
      properties: {
        period: { type: 'string', enum: GAIN_KEYS, description: '1m, 3m, ytd, 1y (default) or all (since tracking began)' },
        accounts: ACCOUNTS_PROP,
        currency: PERIOD_PROPS.currency,
      },
    },
    describe: (a) => ['Investment returns', filterLabel(a), GAIN_PERIODS.find((p) => p.key === a.period)?.long || 'Past year'].filter(Boolean).join(' · '),
    run(a) {
      const period = given(a.period) ? String(a.period).toLowerCase() : '1y';
      if (!GAIN_KEYS.includes(period)) bad(`"period" is one of ${GAIN_KEYS.join(', ')}.`);
      const ids = accountsArg(a.accounts);
      const currency = currencyFor(a, ids);
      const g = periodGain({ currency, period, accountIds: ids.length ? ids : null });
      if (!g.available) return { currency, period: g.label, available: false, reason: g.reason };
      const accts = allAccounts();
      return {
        currency, period: g.label, from: g.from, to: g.to,
        start_value: g.startValue, end_value: g.endValue,
        contributed: g.contributed, withdrawn: g.withdrawn,
        // Accounts that joined or left inside the period, at the balance they
        // arrived or left with: counting, not money moving.
        arrived_with_new_accounts: g.arrived, left_with_closed_accounts: g.left,
        net_contributions: g.netContributions, market_gain: g.gain,
        by_account: g.accounts.map((r) => ({
          label: labelOf(r.id, accts), start_value: r.startValue, end_value: r.endValue,
          net_contributions: r.netContributions, market_gain: r.gain, ...(r.joined ? { tracked_from: r.joined } : {}),
        })),
      };
    },
  },

  {
    name: 'recurring',
    description: 'Subscriptions, bills and regular deposits FinStore detected from their rhythm: amount, cadence, monthly equivalent, next date and any price change.',
    inputSchema: {
      type: 'object',
      properties: { direction: { type: 'string', enum: ['out', 'in', 'all'] }, currency: PERIOD_PROPS.currency },
    },
    describe: () => 'Checked subscriptions and recurring bills',
    run(a) {
      const currency = currencyArg(a.currency) || primaryCurrency();
      const dir = ['out', 'in'].includes(a.direction) ? a.direction : 'all';
      // Bills from the spending view; paycheques only exist in the cash view
      // (see recurring.js for why the two differ).
      const streams = [
        ...(dir !== 'in' ? detectStreams({}) : []),
        ...(dir !== 'out' ? detectStreams({ scope: 'cash' }).filter((s) => s.direction === 'in') : []),
      ].filter((s) => s.currency === currency);
      return {
        currency,
        streams: streams.slice(0, 30).map((s) => ({
          name: s.direction === 'in' ? 'Regular deposit (pay or similar)' : safeMerchant(s.merchant),
          direction: s.direction === 'in' ? 'in' : 'out', status: s.status,
          category: s.category, cadence: s.cadenceLabel, amount: s.amount,
          monthly_equivalent: s.monthly, next_date: s.nextDate, last_date: s.lastDate,
          ...(s.priceChange ? { price_change: s.priceChange } : {}),
        })),
      };
    },
  },

  {
    name: 'budgets',
    description: "A month's budgets against spending by category, with pace, projected month-end, the typical month and a suggested budget.",
    inputSchema: { type: 'object', properties: { month: { type: 'string', description: 'YYYY-MM; default this month' }, currency: PERIOD_PROPS.currency } },
    describe: (a) => `Checked budgets${a.month ? ` for ${a.month}` : ''}`,
    run(a) {
      if (given(a.month) && !/^\d{4}-(0[1-9]|1[0-2])$/.test(String(a.month))) bad(`"month" is written YYYY-MM (got "${a.month}").`);
      const b = budgetStatus({ currency: currencyArg(a.currency) || primaryCurrency(), ...(given(a.month) ? { month: String(a.month) } : {}) });
      return {
        month: b.month, currency: b.currency, day_of_month: b.dayOfMonth, days_in_month: b.daysInMonth, has_budgets: b.hasBudgets,
        categories: b.categories.filter((c) => c.budget != null || c.spent > 0).slice(0, 20).map((c) => ({
          category: c.category, budget: c.budget, spent: round2(c.spent),
          projected_month_end: c.projected == null ? null : round2(c.projected),
          status: c.status, typical_month: c.medianMonth, suggested_budget: c.suggested,
        })),
      };
    },
  },

  {
    name: 'goals',
    description: 'The savings and payoff goals the user set: target, where it stands now, percent done, what is left, the current pace per month, the date that pace reaches it, and against a deadline whether it is on track and what it needs per month.',
    inputSchema: { type: 'object', properties: {} },
    describe: () => 'Checked goals',
    run() {
      const goals = goalsWithStatus();
      if (!goals.length) return { goals: [], note: 'No goals are set.' };
      const accts = allAccounts();
      return {
        goals: goals.map((g) => ({
          name: g.name, measures: g.label, currency: g.currency, direction: g.direction,
          target: g.target, current: g.current, progress_pct: g.pct, remaining: g.remaining, reached: g.reached,
          ...(g.account_id ? { tracks: labelOf(g.account_id, accts) } : {}),
          pace_per_month: g.perMonth, projected_date: g.projectedDate,
          ...(g.deadline ? {
            target_date: g.deadline.date, days_left: g.deadline.daysLeft, on_track: g.deadline.onTrack,
            needed_per_month: g.deadline.requiredPerMonth, shortfall_per_month: g.deadline.shortfallPerMonth,
          } : {}),
        })),
      };
    },
  },

  {
    name: 'contribution_room',
    description: "Canadian registered accounts (TFSA, RRSP, FHSA) this year: the limit, what has been contributed, the room left, whether it's over, and the caveats that apply (a figure FinStore can't know, a feed that starts late). Only what FinStore can state; when it can't, it says so.",
    inputSchema: { type: 'object', properties: {} },
    describe: () => 'Checked TFSA / RRSP / FHSA room',
    run() {
      const r = registeredStatus();
      if (!r.tracked) return { tracked: false, note: 'No TFSA, RRSP or FHSA accounts are linked.' };
      return {
        year: r.year, currency: r.currency, rrsp_deadline: r.rrspDeadline, days_left_in_year: r.daysLeftInYear,
        plans: r.buckets.map((b) => ({
          plan: b.label, balance: b.balance, annual_limit: b.annualLimit, limit: b.limit,
          contributed: b.contributed, contributed_this_year: b.thisYear, remaining_room: b.remaining,
          ...(b.over ? { over_contributed: true } : {}),
          ...(b.unknown ? { room_unknown: true } : {}),
          ...(b.upperBound ? { remaining_is_an_upper_bound: true } : {}),
          ...(b.contributedFloor || b.partialHistory ? { contributions_may_be_incomplete: true } : {}),
          ...(b.withdrawnThisYear ? { withdrawn_this_year: b.withdrawnThisYear, room_returns_on: b.roomReturnsOn } : {}),
          caveats: (b.caveats || []).slice(0, 3),
        })),
      };
    },
  },

  {
    name: 'cash_forecast',
    description: 'Where the chequing balance is heading over the next 60 days from scheduled bills and pay: the low point, income and bills in the next 30 days, and what is safe to spend before the next paycheque.',
    inputSchema: { type: 'object', properties: { currency: PERIOD_PROPS.currency } },
    describe: () => 'Projected cash for the next 60 days',
    run(a) {
      const currency = currencyArg(a.currency) || primaryCurrency();
      const f = cashForecast({ currency });
      if (!f.available) return { available: false, reason: f.reason };
      const s = safeToSpend({ currency });
      return {
        currency, chequing_now: round2(f.startBalance), lowest_point: f.low, in_60_days: f.endBalance,
        income_next_30_days: f.incomeNext30, bills_next_30_days: f.billsNext30, confidence: f.confidence,
        upcoming: f.events.slice(0, 12).map((e) => ({ date: e.date, what: e.direction === 'in' ? 'Deposit' : safeMerchant(e.merchant), direction: e.direction, amount: e.amount })),
        ...(s.available ? {
          safe_to_spend_before_next_paycheque: s.amount, buffer_kept: s.buffer,
          next_paycheque: s.nextIncome ? { date: s.nextIncome.date, amount: s.nextIncome.amount } : null,
        } : {}),
      };
    },
  },

  {
    name: 'insights',
    description: "FinStore's own ranked findings right now: spending running ahead, categories that jumped, price increases, duplicate charges, fees, expiring contribution room.",
    inputSchema: { type: 'object', properties: {} },
    describe: () => "Read FinStore's current insights",
    run() {
      return {
        findings: generateInsights({}).insights.slice(0, 15).map((i) => ({
          severity: i.severity, kind: i.kind, finding: i.title, detail: i.detail, currency: i.currency,
        })),
      };
    },
  },

  {
    name: 'portfolio',
    description: 'What the investments hold, combined across accounts: total, largest positions and their share, concentration, funds that overlap, and the blended fee. For one account\'s holdings, use the accounts tool with its reference.',
    inputSchema: { type: 'object', properties: { currency: PERIOD_PROPS.currency } },
    describe: () => 'Looked at the investment portfolio',
    run(a) {
      const p = portfolioAnalysis({ currency: currencyArg(a.currency) || primaryCurrency() });
      if (!p.available) return { available: false, ...(p.reason ? { reason: p.reason } : {}) };
      // Never send employer stock ticker names (identifies the employer) and
      // respect portfolioAnalysis's coverage gating on overlap & fees.
      const concentration = p.concentration
        ? { ...p.concentration, employerStock: p.concentration.employerStock ? { value: p.concentration.employerStock.value, share: p.concentration.employerStock.share } : null }
        : null;
      return stripAccounts({
        currency: p.currency, total: p.total, positions: p.positions,
        concentration,
        overlap: p.overlap?.shown === false
          ? { withheld: true, reason: p.overlap.reason || 'Too little of the portfolio is classified.' }
          : p.overlap?.findings?.map((f) => ({ statement: f.statement, share: f.share })),
        unrecognised: p.overlap?.unknown?.map((u) => u.label),
        fees: p.fees && (p.fees.shown === false
          ? { withheld: true, reason: p.fees.reason || 'Too little of the portfolio has known fees.' }
          : { blended_expense_ratio_pct: p.fees.blendedPct, annual_cost: p.fees.annualCost, funds: p.fees.funds }),
        mix: p.mix,
      });
    },
  },
  {
    name: 'savings_rate',
    description: 'The savings rate as FinStore itself shows it on Home: saved ÷ (spending + saved), where saved also counts payroll to workplace plans, the employer match, vested stock and other money that reached investment accounts. Use this rather than working income − spending out yourself. Default period is the year so far.',
    inputSchema: { type: 'object', properties: { from: PERIOD_PROPS.from, to: PERIOD_PROPS.to, currency: PERIOD_PROPS.currency } },
    describe: (a) => ['Worked out the savings rate', periodLabel(a.from, a.to, `${today().slice(0, 4)}-01-01`)].filter(Boolean).join(' · '),
    run(a) {
      const p = periodOf(a.from, a.to, `${today().slice(0, 4)}-01-01`);
      const currency = currencyArg(a.currency) || primaryCurrency();
      const r = savingsRate({ currency, from: p.from, to: p.to });
      if (!r.available) return { currency, from: p.from, to: p.to, available: false, reason: r.reason };
      return {
        currency, from: r.from, to: r.to, definition: SAVINGS_DEFINITION,
        rate_pct: r.rate, rate_without_match_pct: r.rateWithoutMatch,
        cash_only_rate_pct: r.cashOnlyRate, income: r.income, spending: r.spending, saved: r.saved,
        parts: r.parts.map((x) => ({ part: x.label, amount: x.amount, known: x.known, basis: x.basis })),
        ...(r.estimated ? { estimated: true } : {}),
        ...(r.partial ? { note: `The ledger only covers ${r.from} to ${r.to} of the period asked.` } : {}),
      };
    },
  },
];

// A wrong argument comes back as { error } the agent can act on; anything
// else that throws is a real failure and is reported as one (ai-agent.js).
for (const t of TOOLS) {
  const run = t.run;
  t.run = (args) => {
    try {
      return run.call(t, args && typeof args === 'object' && !Array.isArray(args) ? args : {});
    } catch (e) {
      if (e instanceof ArgError) return { error: e.message };
      throw e;
    }
  };
}

// The combined portfolio is about what is held, not where; which account a
// holding sits in is exactly the detail that answer doesn't need.
function stripAccounts(v) {
  if (Array.isArray(v)) return v.map(stripAccounts);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v)
      .filter(([k]) => !/^account/i.test(k))
      .map(([k, x]) => [k, stripAccounts(x)]));
  }
  return v;
}

export const toolByName = (name) => TOOLS.find((t) => t.name === name);

// ---------- where the answer's numbers live ----------
//
// Every lookup that read data points at the FinStore page showing the same
// thing in full, built from the arguments the agent actually used: a charge
// list the answer cut at twenty opens as every matching row in Transactions
// (where it can be edited or exported), a net worth answer opens the chart.
// These go to the panel only, never to the model, and are made here rather
// than by the model so a link can't point anywhere a lookup didn't go.
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const dayOf = (d) => `${MON[Number(d.slice(5, 7)) - 1]} ${Number(d.slice(8, 10))}`;
/** "2026-08-01", "2026-10-31" → "Aug 1 – Oct 31, 2026". */
export const rangeLabel = (from, to) => (from.slice(0, 4) === to.slice(0, 4)
  ? `${dayOf(from)} – ${dayOf(to)}, ${to.slice(0, 4)}`
  : `${dayOf(from)}, ${from.slice(0, 4)} – ${dayOf(to)}, ${to.slice(0, 4)}`);
function txLink(a) {
  const p = periodOf(a.from, a.to);
  const f = spendFilters(a, p);
  // The Transactions page filters by one search term and one account.
  if (f.merchants.length > 1 || f.accounts.length > 1 || f.subcategory) return null;
  const params = { from: p.from, to: p.to, currency: f.currency };
  if (f.category) params.category = f.category;
  if (f.merchants.length) params.q = f.merchants[0];
  if (f.accounts.length) params.account_id = f.accounts[0];
  const what = [f.merchants[0], f.category && catLabel(f.category), f.accounts.length && accountRef(f.accounts[0])].filter(Boolean).join(', ');
  // The currency is in the label: one question often makes a USD and a CAD
  // link that would otherwise read the same.
  return { page: 'Transactions', params, label: [what, f.currency, rangeLabel(p.from, p.to)].filter(Boolean).join(' · ') };
}
const oneAccount = (a, key) => {
  const ids = accountsArg(given(a[key]) ? [].concat(a[key]) : []);
  return ids.length === 1 ? ids[0] : null;
};
const LINKS = {
  list_transactions: txLink,
  spending: (a) => (given(a.merchants) || given(a.category) || given(a.accounts) ? txLink(a) : { page: 'Month', label: 'Month' }),
  compare_periods: () => ({ page: 'Month', label: 'Month' }),
  income: () => ({ page: 'Month', params: { view: 'flow' }, label: 'Money in and out' }),
  recurring: () => ({ page: 'Month', label: 'Bills & subscriptions' }),
  cash_forecast: () => ({ page: 'Month', label: 'Cash forecast' }),
  budgets: () => ({ page: 'Month', params: { focus: 'budgets' }, label: 'Budgets' }),
  accounts: (a) => {
    const id = oneAccount(a, 'accounts');
    return id ? { page: 'Wealth', params: { tab: 'networth', account: id }, label: accountRef(id) } : { page: 'Wealth', params: { tab: 'networth' }, label: 'Net worth' };
  },
  balances: () => ({ page: 'Wealth', params: { tab: 'networth' }, label: 'Net worth' }),
  net_worth_history: (a) => {
    const id = oneAccount(a, 'account');
    return id ? { page: 'Wealth', params: { tab: 'networth', account: id }, label: accountRef(id) } : { page: 'Wealth', params: { tab: 'networth' }, label: 'Net worth' };
  },
  investment_performance: () => ({ page: 'Wealth', params: { tab: 'investments' }, label: 'Investments' }),
  portfolio: () => ({ page: 'Wealth', params: { tab: 'investments' }, label: 'Investments' }),
  goals: () => ({ page: 'Plan', params: { tab: 'goals' }, label: 'Goals' }),
  contribution_room: () => ({ page: 'Plan', params: { tab: 'room' }, label: 'Contribution room' }),
  insights: () => ({ page: 'Home', params: { findings: true }, label: 'Findings' }),
  savings_rate: () => ({ page: 'Home', label: 'Savings rate' }),
};
/** The page a lookup's figures can be seen on, or null. Never throws. */
export function linkFor(name, args) {
  try {
    const make = Object.hasOwn(LINKS, name) ? LINKS[name] : null;
    return make ? make(args && typeof args === 'object' && !Array.isArray(args) ? args : {}) : null;
  } catch {
    return null;
  }
}

// What the agent is told up front, so it doesn't spend steps discovering it.
export function ledgerContext() {
  const span = db.prepare('SELECT MIN(date) AS first, MAX(date) AS last, COUNT(*) AS n FROM transactions').get();
  const spend = new Set(SPEND_CATEGORIES());
  const subcategories = {};
  for (const c of listCategories()) {
    if (!spend.has(c.key)) continue;
    for (const s of c.subcategories) subcategories[s.key] = s.label;
  }
  const fresh = freshness();
  return {
    today: today(),
    currencies: activeCurrencies(),
    main_currency: primaryCurrency(),
    transactions_from: span.first, transactions_to: span.last, transaction_count: span.n,
    ...(fresh.linked ? { bank_data_as_of: fresh.dataAsOf, bank_data_stale: fresh.stale } : {}),
    // Which accounts exist, by reference only: no balances (those come from a
    // tool, like every figure) and no names.
    accounts: allAccounts().filter((a) => !a.closed_at)
      .map((a) => `${accountRef(a.id)}: ${kindName(a)}, ${a.institution_name}, ${a.currency}`),
    categories: Object.fromEntries(SPEND_CATEGORIES().map((c) => [c, catLabel(c)])),
    ...(Object.keys(subcategories).length ? { subcategories } : {}),
  };
}
