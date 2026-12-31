import db from './db.js';
import { round2, today, isDebtType, monthOf, shiftMonth, median, firstWholeMonth, SPEND_FILTER, INCOME_FILTER } from './analytics.js';
import { badRequest, notFound } from './errors.js';
import { onlyKeys, strictNumber } from './validate.js';
import { bankDetail, setTerm, sourceOf, rollMonthly } from './liabilities.js';

// What the debt actually costs, and the shortest way out.
//
// A balance tells you what you owe. It does not tell you that the 22.99% card is
// quietly costing four times what the 4.79% mortgage does per dollar, that paying
// an extra hundred a month gets you out fourteen months sooner, or that the order
// you pay them in is worth more than the amount. Those three facts are the whole
// feature, and every one of them needs an interest rate — which is why the first
// job here is being honest about not having one.
//
// The arithmetic is deliberately the boring kind: monthly compounding, payments
// applied at the end of the month, no fees, no promotional rates expiring, no
// minimum-payment formula that changes as the balance falls. Lenders differ on
// every one of those, so a projection accurate to the dollar would be a lie with
// more decimal places. Accurate to the month is the honest claim, and it's the
// one people act on.

const MAX_MONTHS = 12 * 40; // a 40-year run is "never" for anything on this page

// A card's minimum comes from the bank where it shares one (liabilities.js),
// or from the person. Absent both, we use the shape almost every issuer uses:
// a small percentage of the balance, with a floor. Marked as an estimate
// everywhere it surfaces.
const CARD_MIN_RATE = 0.02;
const CARD_MIN_FLOOR = 25;

// A card's minimum of 0 is read the way the bank's 0 is (liabilities.js
// bankTerms): no minimum on file, not a card that may go unpaid forever — a
// balance on a card always has one.
export const estimateMinimum = (a) => {
  if (!(a.balance > 0)) return { amount: 0, estimated: false };
  const cardZero = a.type === 'credit' && Number(a.minimum_payment) === 0 && a.balance > 0;
  if (a.minimum_payment != null && !cardZero) return { amount: round2(a.minimum_payment), estimated: false };
  if (a.type !== 'credit') return { amount: null, estimated: false };
  return { amount: round2(Math.min(a.balance, Math.max(a.balance * CARD_MIN_RATE, CARD_MIN_FLOOR))), estimated: true };
};

// Where money paid towards each debt shows up, between `from` and `to`
// (exclusive). Three sources, strongest first:
//
//   1. A pair (classify.js): the out-leg's pair_id is "<outId>|<inId>", and the
//      in-leg's account is the debt it paid. Exact, whatever the bank called it.
//   2. A payment that landed on the debt with no other side FinStore can see
//      (paid from an account that isn't linked).
//   3. Only for a debt with neither of those in the window — a loan whose feed
//      shows nothing at all — an unpaired outflow from a bank account whose
//      description names it. A description that names two debts is skipped
//      rather than credited to both.
//
// Each payment carries `inSpend`: whether its out-leg already counts as
// spending (a loan payment does; a card payment doesn't, its purchases do).
function paymentsTo(debts, currency, from, to = '9999-12-31') {
  const ids = debts.map((a) => a.id);
  const out = new Map(ids.map((id) => [id, []]));
  if (!ids.length) return { byDebt: out, unseen: [] };
  const inList = ids.map(() => '?').join(',');
  const spendKind = (k, excluded) => (k === 'spend' || k === 'refund') && !excluded;

  const paired = db.prepare(`
    SELECT o.date, o.amount, o.kind, o.excluded, i.account_id
    FROM transactions o
    JOIN transactions i ON i.pair_id = o.pair_id AND o.pair_id = o.id || '|' || i.id
    WHERE o.pair_id IS NOT NULL AND o.amount > 0 AND o.pending = 0
      AND o.date >= ? AND o.date < ? AND i.account_id IN (${inList})`).all(from, to, ...ids);
  for (const r of paired) out.get(r.account_id).push({ date: r.date, amount: r.amount, inSpend: spendKind(r.kind, r.excluded), via: 'pair' });

  const landed = db.prepare(`
    SELECT account_id, date, -amount AS amount FROM transactions
    WHERE account_id IN (${inList}) AND pair_id IS NULL AND amount < 0 AND pending = 0 AND split_of IS NULL
      AND kind IN ('card_payment', 'transfer') AND date >= ? AND date < ?`).all(...ids, from, to);
  for (const r of landed) out.get(r.account_id).push({ date: r.date, amount: r.amount, inSpend: false, via: 'account' });

  // Unpaired payments leaving a bank account for a debt.
  const loose = db.prepare(`
    SELECT LOWER(COALESCE(t.merchant, t.name)) AS who, t.date, t.amount, t.kind, t.excluded
    FROM transactions t JOIN accounts a ON a.id = t.account_id
    WHERE t.currency = ? AND t.date >= ? AND t.date < ? AND t.pending = 0 AND t.split_of IS NULL
      AND t.pair_id IS NULL AND t.amount > 0 AND a.type NOT IN ('credit', 'loan')
      AND (t.category = 'LOAN_PAYMENTS' OR t.kind = 'card_payment')`).all(currency, from, to);
  const quiet = debts.filter((a) => !out.get(a.id).length);
  const wordsOf = (a) => a.name.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3);
  const unseen = [];
  for (const p of loose) {
    const named = debts.filter((a) => wordsOf(a).some((w) => p.who.includes(w)));
    const pay = { date: p.date, amount: p.amount, inSpend: spendKind(p.kind, p.excluded), via: 'name' };
    if (named.length === 1 && quiet.includes(named[0])) out.get(named[0].id).push(pay);
    // Paying a debt FinStore can't see (or can't tell which): still money
    // already spoken for.
    else if (!named.length) unseen.push(pay);
  }
  return { byDebt: out, unseen };
}

/**
 * Everything owed in one currency, with whatever FinStore knows about the terms.
 *
 * `observedPayment` is the median of what was actually paid towards this debt
 * over the last six months — the number that tells someone their "minimum" is
 * fiction because they have been paying three times it. Shown to the person,
 * never fed into the maths.
 *
 * An account taken out of net worth is out of the plan too: it isn't the
 * person's to pay down.
 */
export function debtAccounts(currency) {
  const rows = db.prepare(`
    SELECT a.id, a.item_id, a.name, a.type, a.subtype, a.currency, a.balance_current AS balance,
           a.credit_limit, a.apr, a.minimum_payment, a.manual_kind,
           a.apr_source, a.minimum_source, a.next_due_date, a.next_due_source,
           i.institution_name AS institution, i.is_manual
    FROM accounts a JOIN items i ON i.id = a.item_id
    WHERE a.currency = ? AND a.type IN ('credit', 'loan') AND a.closed_at IS NULL AND a.include_in_net_worth != 0
    ORDER BY a.balance_current DESC`).all(currency);

  const since = `${shiftMonth(monthOf(today()), -6)}-01`;
  const { byDebt } = paymentsTo(rows, currency, since);
  const bank = bankDetail(rows);
  const asOf = today();

  return rows.map(({ apr_source: aprSrc, minimum_source: minSrc, next_due_date: due, next_due_source: dueSrc, ...a }) => {
    const min = estimateMinimum(a);
    const mine = byDebt.get(a.id).map((p) => p.amount);
    const dueSource = sourceOf(due, dueSrc);
    return {
      ...a,
      balance: round2(a.balance),
      minimum: min.amount,
      minimumEstimated: min.estimated,
      // Where each figure came from: 'plaid' (the bank), 'user' (typed, and
      // it wins over the bank's), or for the minimum 'estimate'.
      aprSource: sourceOf(a.apr, aprSrc),
      minimumSource: min.estimated ? 'estimate' : sourceOf(a.minimum_payment, minSrc),
      // A typed due date rolls on a month once it passes; the bank's is shown
      // as the bank sent it.
      nextDueDate: due ? (dueSource === 'plaid' ? due : rollMonthly(due, asOf)) : null,
      nextDueSource: dueSource,
      // What the bank says, whatever was typed over it (null for an account
      // the bank was never asked about).
      bank: bank.get(a.id) ?? null,
      observedPayment: mine.length >= 3 ? round2(median(mine)) : null,
      utilisation: a.credit_limit ? Math.round((a.balance / a.credit_limit) * 100) : null,
      // A rate of zero is a real answer (an interest-free plan); null is "nobody
      // has told us", and the two must never be conflated.
      hasRate: a.apr != null,
      monthlyInterest: a.apr != null ? round2((a.balance * (a.apr / 100)) / 12) : null,
    };
  });
}

// One month of one debt, applied in the order a lender applies it: interest is
// added first, then the payment lands.
function step(balance, annualRate, payment) {
  const interest = round2((balance * (annualRate / 100)) / 12);
  const applied = Math.min(payment, balance + interest);
  return { interest, principal: round2(applied - interest), balance: round2(balance + interest - applied), paid: round2(applied) };
}

/**
 * Run every debt forward month by month under one ordering strategy.
 *
 * `roll` is what separates a plan from a habit: when a debt clears, its payment
 * joins the next one in order instead of quietly being absorbed by ordinary
 * spending. The do-nothing baseline turns it off, because that is what actually
 * happens to money nobody has assigned a job.
 */
export function simulate(accounts, { extra = 0, strategy = 'avalanche', roll = true } = {}) {
  const live = accounts
    .filter((a) => a.balance > 0 && a.minimum != null && a.apr != null)
    .map((a) => ({ id: a.id, name: a.name, balance: a.balance, apr: a.apr, minimum: a.minimum }));
  if (!live.length) return null;

  const order = [...live].sort((x, y) => (strategy === 'snowball'
    ? x.balance - y.balance || y.apr - x.apr
    // Highest rate first is the cheapest order there is; ties break towards the
    // smaller balance so it also clears something sooner.
    : y.apr - x.apr || x.balance - y.balance));

  const state = new Map(live.map((a) => [a.id, { ...a, interest: 0, paid: 0, clearedMonth: null }]));
  const timeline = [];
  let month = 0;
  let totalInterest = 0;
  const balancesByMonth = [new Map([...state].map(([id, a]) => [id, a.balance]))];

  while (month < MAX_MONTHS) {
    const owing = order.filter((a) => state.get(a.id).balance > 0.005);
    if (!owing.length) break;
    month += 1;

    // Everything still owing gets its minimum; the freed-up minimums of cleared
    // debts plus the user's extra all pile onto whichever is first in order.
    //
    // Whatever the first debt can't absorb falls through to the next one, and so
    // on down the order: in the month a debt is finished off, the money beyond
    // what it took is still in the person's hand, and a plan that quietly drops
    // it puts the payoff date months late and the interest total high. One pass
    // in payment order carries it as far as it needs to go, even past several
    // debts cleared in the same month.
    let budget = extra + (roll ? [...state.values()].reduce((s, a) => s + (a.clearedMonth ? a.minimum : 0), 0) : 0);
    let monthInterest = 0;

    // Pass 1: every owing debt gets its interest and minimum payment. Any
    // leftover from a debt cleared by its minimum joins the rollover budget.
    for (const a of owing) {
      const st = state.get(a.id);
      const r = step(st.balance, st.apr, st.minimum);
      st.balance = r.balance;
      st.interest = round2(st.interest + r.interest);
      st.paid = round2(st.paid + r.paid);
      monthInterest += r.interest;
      if (roll) budget = round2(budget + Math.max(0, st.minimum - r.paid));
      if (st.balance <= 0.005 && !st.clearedMonth) st.clearedMonth = month;
    }
    // Pass 2: direct the remaining extra + rolled budget in priority order.
    for (const a of owing) {
      if (budget <= 0.005) break;
      const st = state.get(a.id);
      if (st.balance <= 0.005) continue;
      const applied = round2(Math.min(budget, st.balance));
      st.balance = round2(st.balance - applied);
      st.paid = round2(st.paid + applied);
      budget = round2(budget - applied);
      if (st.balance <= 0.005 && !st.clearedMonth) st.clearedMonth = month;
    }
    totalInterest = round2(totalInterest + monthInterest);
    timeline.push({
      month,
      balance: round2([...state.values()].reduce((s, a) => s + a.balance, 0)),
      interest: round2(monthInterest),
    });
    // A payment schedule that never gets anywhere is a real outcome — a card at
    // 25% with a 2% minimum genuinely never clears — and saying so is the point.
    // Stalled means no debt got any smaller in two years. The TOTAL can rise
    // for a while on a plan that does finish — a loan whose payment is under
    // its interest grows while the card ahead of it is paid down, then the
    // card's payment rolls onto it — so the total alone would call it "never".
    balancesByMonth.push(new Map([...state].map(([id, a]) => [id, a.balance])));
    if (month > 24) {
      const then = balancesByMonth[month - 25];
      const progress = [...state].some(([id, a]) => a.balance < (then.get(id) ?? 0) - 0.005);
      if (!progress) break;
    }
  }

  // Anything still owing when the loop stops — stalled, or simply still going at
  // the 40-year cap — is a run that was cut off rather than measured. The months
  // and the interest it happened to reach by then are not a payoff, so they are
  // reported as unknown: quote them and every comparison downstream (the saving
  // against the baseline, the months gained) is measured against a fiction.
  const never = [...state.values()].some((a) => a.balance > 0.005);

  return {
    months: never ? null : month,
    totalInterest: never ? null : totalInterest,
    timeline,
    never,
    accounts: [...state.values()].map((a) => ({
      id: a.id, name: a.name, interest: a.interest, paid: a.paid, clearedMonth: a.clearedMonth,
    })),
  };
}

const addMonths = (n) => {
  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() + n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};

/**
 * The page's whole payload: what's owed, what it costs to stand still, and the
 * three futures worth comparing.
 */
export function debtPlan({ currency, extra = 0 } = {}) {
  const accounts = debtAccounts(currency);
  const owing = accounts.filter((a) => a.balance > 0);
  const total = round2(owing.reduce((s, a) => s + a.balance, 0));

  if (!owing.length) {
    return { available: false, reason: 'clear', currency, accounts: [], total: 0 };
  }

  const missingRate = owing.filter((a) => a.apr == null).map((a) => ({ id: a.id, name: a.name }));
  const missingMin = owing.filter((a) => a.minimum == null).map((a) => ({ id: a.id, name: a.name }));
  const ready = owing.filter((a) => a.apr != null && a.minimum != null);
  // A debt the simulation can't run (no rate, or a loan with no payment) is not
  // in any payoff date below. It is named, with its balance, so "debt-free by
  // March" can say "except the student line" instead of quietly meaning it.
  const leftOut = owing.filter((a) => a.apr == null || a.minimum == null).map((a) => ({
    id: a.id, name: a.name, balance: a.balance, reason: a.apr == null ? 'no-rate' : 'no-minimum',
  }));

  // Weighted average rate: the single number that answers "what is this debt
  // costing me", weighted so a small furious card can't hide behind a large calm
  // mortgage — or vice versa.
  const rated = owing.filter((a) => a.apr != null);
  const ratedTotal = rated.reduce((s, a) => s + a.balance, 0);
  const avgRate = ratedTotal ? round2(rated.reduce((s, a) => s + a.apr * a.balance, 0) / ratedTotal) : null;
  const monthlyInterest = rated.length ? round2(rated.reduce((s, a) => s + (a.balance * (a.apr / 100)) / 12, 0)) : null;

  // How many of the figures the plan runs on came from the bank, were typed,
  // or (minimums only) are estimates.
  const tally = (key) => owing.reduce((t, a) => (a[key] ? { ...t, [a[key]]: (t[a[key]] || 0) + 1 } : t), {});

  const plan = {
    available: ready.length > 0,
    currency,
    accounts,
    sources: { apr: tally('aprSource'), minimum: tally('minimumSource') },
    total,
    totalRated: round2(ratedTotal),
    avgRate,
    monthlyInterest,
    // What standing still costs, expressed as the thing people actually feel.
    dailyInterest: monthlyInterest != null ? round2((monthlyInterest * 12) / 365) : null,
    minimumsTotal: round2(owing.reduce((s, a) => s + (a.minimum || 0), 0)),
    minimumsEstimated: owing.some((a) => a.minimumEstimated),
    missingRate,
    missingMin,
    leftOut,
    // What the payoff dates cover; equal to `total` only when nothing is left out.
    totalPlanned: round2(ready.reduce((s, a) => s + a.balance, 0)),
    extra: round2(extra),
  };

  if (!plan.available) {
    plan.reason = missingRate.length ? 'no-rate' : 'no-minimum';
    return plan;
  }

  const runs = {};
  for (const [key, opts] of Object.entries({
    minimums: { extra: 0, strategy: 'avalanche', roll: false },
    avalanche: { extra, strategy: 'avalanche' },
    snowball: { extra, strategy: 'snowball' },
  })) {
    const r = simulate(ready, opts);
    if (!r) continue;
    runs[key] = {
      months: r.months,
      never: r.never,
      totalInterest: r.totalInterest,
      freeOn: r.months ? addMonths(r.months) : null,
      // The debts this date does not include (see leftOut).
      excludes: leftOut.map((a) => a.name),
      timeline: r.timeline,
      accounts: r.accounts.map((a) => ({ ...a, clearedOn: a.clearedMonth ? addMonths(a.clearedMonth) : null })),
    };
  }
  plan.runs = runs;

  // The two comparisons worth naming. Both are stated as differences rather than
  // as advice — the snowball's smaller-first order costs money and buys momentum,
  // and which of those someone needs is not a thing software can know.
  //
  // Neither can be subtracted from a run that never finishes: there is no total
  // to compare against, so the difference isn't small or large, it doesn't exist.
  // The page says the more useful thing in that case, which is that one of these
  // gets there and the other doesn't.
  const finished = (r) => r && !r.never && r.months != null && r.totalInterest != null;
  if (finished(runs.avalanche) && finished(runs.minimums)) {
    plan.extraSaves = {
      interest: round2(runs.minimums.totalInterest - runs.avalanche.totalInterest),
      months: runs.minimums.months - runs.avalanche.months,
    };
  }
  if (finished(runs.avalanche) && finished(runs.snowball)) {
    plan.orderCosts = {
      interest: round2(runs.snowball.totalInterest - runs.avalanche.totalInterest),
      months: runs.snowball.months - runs.avalanche.months,
    };
  }

  return plan;
}

/**
 * What's left over each month, as a starting suggestion for the extra payment.
 *
 * Median of the last six whole months of income minus spending, less what is
 * already going to debts without being counted as spending, halved — the
 * halving is not timidity, it's that a plan built on every spare dollar breaks
 * the first month something goes wrong, and a broken plan gets abandoned.
 *
 * "Already going to debts": a loan payment is spending, so it is out of the
 * surplus already. A card payment isn't (the purchases are), so paying a card
 * down beyond what was charged to it looked like money left over — and the
 * plan then spent it twice, once as the minimum and again as the extra. The
 * same goes for a payment to a debt FinStore can't see, and for a loan payment
 * someone has re-marked as a transfer. Paying down is measured over the whole
 * six months per debt (payments less new charges), then spread evenly over the
 * months the ledger covers, so a card paid in full a month in arrears doesn't
 * swing between months.
 *
 * `observed` is the median itself, returned alongside rather than left for the
 * page to reconstruct: rounding and halving aren't invertible, and a page that
 * doubles the suggestion back tells someone with $6 spare that they had $50.
 */
export function suggestedExtra(currency, { asOf = today() } = {}) {
  const curMonth = monthOf(asOf);
  const whole = firstWholeMonth(currency);
  const winStart = shiftMonth(curMonth, -6);
  const startMonth = whole && whole > winStart ? whole : winStart;
  const from = `${startMonth}-01`;
  const to = `${curMonth}-01`;
  if (from >= to) return null;
  const rows = db.prepare(`
    SELECT substr(date, 1, 7) AS month,
      SUM(CASE WHEN ${SPEND_FILTER} THEN amount ELSE 0 END) AS spend,
      SUM(CASE WHEN ${INCOME_FILTER} THEN -amount ELSE 0 END) AS income
    FROM transactions
    WHERE currency = ? AND date >= ? AND date < ?
    GROUP BY month`).all(currency, from, to);
  const surpluses = rows.filter((r) => r.income > 0).map((r) => r.income - r.spend);
  if (surpluses.length < 3) return null;

  // Every debt in the currency, including ones taken out of net worth: money
  // leaving to pay them is not spare either way.
  const debts = db.prepare(`SELECT id, name FROM accounts WHERE currency = ? AND type IN ('credit', 'loan')`).all(currency);
  const { byDebt, unseen } = paymentsTo(debts, currency, from, to);
  const charged = new Map(debts.length ? db.prepare(`
    SELECT account_id, SUM(amount) AS total FROM transactions
    WHERE ${SPEND_FILTER} AND account_id IN (${debts.map(() => '?').join(',')}) AND date >= ? AND date < ?
    GROUP BY account_id`).all(...debts.map((a) => a.id), from, to).map((r) => [r.account_id, r.total]) : []);
  let committed = unseen.filter((p) => !p.inSpend).reduce((s, p) => s + p.amount, 0);
  for (const a of debts) {
    const paid = byDebt.get(a.id).filter((p) => !p.inSpend).reduce((s, p) => s + p.amount, 0);
    committed += Math.max(0, paid - Math.max(0, charged.get(a.id) || 0));
  }
  // Per month the ledger actually covers in the window: a ledger four months
  // old must not spread four months of payments over six.
  const debtPayments = committed / Math.max(1, rows.length);

  const m = median(surpluses) - debtPayments;
  if (m <= 0) return null;
  // Rounded to the nearest 25 because 63 reads as a calculation and 50 reads as
  // a choice. When half the surplus rounds away to nothing there is nothing to
  // suggest — a floor here would be inventing money the months don't show.
  const amount = Math.round((m / 2) / 25) * 25;
  if (amount <= 0) return null;
  // `debtPayments`, when there are any: the monthly figure already taken out.
  return debtPayments > 0.005 ? { amount, observed: round2(m), debtPayments: round2(debtPayments) } : { amount, observed: round2(m) };
}

// Terms are editable on any debt account, linked or hand-added. A typed figure
// wins over the bank's and survives every sync; sending null (or an empty
// string) clears it, which hands the figure back to the bank where the bank
// has one (liabilities.js).
const TERM_LIMITS = { apr: 100, minimum_payment: 1e9 };
export function setTerms(accountId, body) {
  onlyKeys(body ?? {}, ['apr', 'minimum_payment', 'next_due_date'], 'terms');
  const a = db.prepare('SELECT id, type, currency FROM accounts WHERE id = ?').get(accountId);
  if (!a) throw notFound();
  if (!isDebtType(a.type)) throw badRequest('only a credit card or loan has terms');
  const clean = (field, v) => {
    if (v == null || v === '') return null;
    if (field === 'next_due_date') {
      const t = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? Date.parse(`${v}T00:00:00Z`) : NaN;
      if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== v) throw badRequest('A due date is a real day, written YYYY-MM-DD.');
      return v;
    }
    const n = strictNumber(v);
    if (!Number.isFinite(n) || n < 0 || n > TERM_LIMITS[field]) throw badRequest('out of range');
    return n;
  };
  // Every field is checked before any is written.
  const changes = Object.keys(body ?? {}).filter((k) => body[k] !== undefined).map((k) => [k, clean(k, body[k])]);
  db.transaction(() => { for (const [k, v] of changes) setTerm(accountId, k, v); })();
  return debtAccounts(a.currency);
}
