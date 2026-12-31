import db, { getSetting } from './db.js';

// Shared vocabulary for everything that reads the ledger: which transactions
// count as spending, how a set of balances becomes a daily series, and the small
// statistics the analysis modules keep reaching for.

// Which rows are spending and which are income comes from each row's `kind`
// (classify.js): a card payment is the same money as the purchases behind it,
// a transfer to savings isn't spent, and an autopay's credit leg isn't income
// however the bank labelled it. Refunds count with spending, as negative rows in
// their own category: "you spent $376 on shopping and got $50 back" nets to
// $326, which is why the filter does not test `amount > 0`.
//
// Excluded rows (the person said "don't count this") and pending rows never
// count. A row not classified yet (kind NULL: between a sync writing it and the
// classifier running) falls back to the bank's category, the rule this replaced.
export const NON_SPEND_CATEGORIES = ['TRANSFER_OUT', 'TRANSFER_IN', 'LOAN_PAYMENTS', 'LOAN_DISBURSEMENTS', 'INCOME'];
const NON_SPEND = `(${NON_SPEND_CATEGORIES.map((c) => `'${c}'`).join(',')})`;
export const SPEND_KINDS = ['spend', 'refund'];
// The same filter with its columns qualified, for a query that joins another
// table carrying its own `amount` or `category`.
export const spendFilter = (alias = '') => {
  const p = alias ? `${alias}.` : '';
  return `${p}pending = 0 AND ${p}excluded = 0 AND (${p}kind IN ('spend', 'refund')`
    + ` OR (${p}kind IS NULL AND (${p}category IS NULL OR ${p}category NOT IN ${NON_SPEND})))`;
};
export const SPEND_FILTER = spendFilter();
// Money in that is income, once it has posted. Counting a pending paycheque as
// income while pending purchases are left out of spending overstated what a
// month kept.
export const incomeFilter = (alias = '') => {
  const p = alias ? `${alias}.` : '';
  return `${p}pending = 0 AND ${p}excluded = 0 AND ${p}amount < 0`
    + ` AND (${p}kind = 'income' OR (${p}kind IS NULL AND ${p}category = 'INCOME'))`;
};
export const INCOME_FILTER = incomeFilter();

// Income, told apart by what kind it is. Plaid's detail code already knows the
// difference between a salary deposit, a contractor payment and a tax refund —
// treating all three as "income" is what makes a month look like a raise.
export const INCOME_KINDS = {
  INCOME_WAGES: 'salary',
  INCOME_SALARY: 'salary',
  INCOME_OTHER_INCOME: 'other',
  INCOME_CONTRACTOR: 'contractor',
  INCOME_FREELANCE: 'contractor',
  INCOME_TAX_REFUND: 'refund',
  INCOME_DIVIDENDS: 'investment',
  INCOME_INTEREST_EARNED: 'investment',
  INCOME_RETIREMENT_PENSION: 'pension',
  INCOME_UNEMPLOYMENT: 'benefits',
};
export const INCOME_LABELS = {
  salary: 'Pay', contractor: 'Contract & freelance', refund: 'Tax refund',
  investment: 'Interest & dividends', pension: 'Pension', benefits: 'Benefits', other: 'Other income',
};
export const incomeKind = (detail) => INCOME_KINDS[detail] || 'other';

// Category labels live in categories.js (built-in and the person's own), one
// copy for the server and, through GET /api/categories, the web app.
export { categoryLabel } from './categories.js';

export const round2 = (n) => Math.round(n * 100) / 100;
export const median = (xs) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
// Calendar dates are 'YYYY-MM-DD' strings, and day arithmetic on them is done in
// UTC on purpose: a UTC day is always 24 hours, so there is no DST hour to round
// away, and parsing and printing agree in every timezone. (Local noon printed
// with toISOString() is the previous day anywhere east of UTC+12 — every shift
// in New Zealand came out a day short.)
const utcMs = (date) => Date.parse(`${date}T00:00:00Z`);
export const addDays = (date, n) => new Date(utcMs(date) + n * 86400000).toISOString().slice(0, 10);
export const daysBetween = (a, b) => Math.round((utcMs(b) - utcMs(a)) / 86400000);
// "Today" is the user's wall-calendar day, not UTC's. FinStore runs on the
// user's own machine, so local time IS their time; toISOString() would roll the
// date over at 5pm in California and put an evening's sync, a month boundary or
// a "due today" bill on tomorrow.
export const localDate = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export const today = () => localDate();
// A real calendar date, not just the shape of one — '2026-02-31' is not a day.
// False, never a throw, for a month of 13 or a day of 00 (Date can't print those).
export const isIsoDate = (s) => {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  try { return addDays(s, 0) === s; } catch { return false; }
};

// Month helpers. Months are the unit budgets and reviews are denominated in, and
// getting "how far into the month are we" right is what separates a useful pace
// figure from a scary one on the 2nd.
export const monthOf = (date) => date.slice(0, 7);
export const daysInMonth = (ym) => {
  const [y, m] = ym.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
};
export const monthStart = (ym) => `${ym}-01`;
export const monthEnd = (ym) => `${ym}-${String(daysInMonth(ym)).padStart(2, '0')}`;
export function shiftMonth(ym, n) {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
export function lastWholeMonths(n, asOf = today()) {
  const cur = monthOf(asOf);
  return Array.from({ length: n }, (_, i) => shiftMonth(cur, -(n - i)));
}

// The last day an IRA or HSA contribution can count for `year`: April 15 of
// the next year, moved to Monday when it lands on a weekend (as the filing
// deadline is; tax.js shiftForWeekend). Holidays aren't applied, as there.
export function iraDeadline(year) {
  const date = `${Number(year) + 1}-04-15`;
  const d = new Date(`${date}T12:00:00Z`).getUTCDay();
  return d === 6 ? addDays(date, 2) : d === 0 ? addDays(date, 1) : date;
}

// The first month the ledger covers from its 1st, per currency. A ledger that
// starts on the 20th has ten days of that month, and a "typical month" that
// counts it as a whole one comes out a third too low — so every median over
// whole months starts here. Null with no rows.
export function firstWholeMonth(currency) {
  const start = db.prepare('SELECT MIN(date) AS d FROM transactions WHERE currency = ?').get(currency)?.d;
  if (!start) return null;
  return start.slice(8, 10) === '01' ? monthOf(start) : shiftMonth(monthOf(start), 1);
}

// The daily series (carry-forward totals, each account on its own, a kind's
// value over time) are built in series.js, which reads investment flows
// (flows.js) and so can't live in a module flows.js itself imports.

export const isDebtType = (type) => type === 'credit' || type === 'loan';

// Which currency this person actually lives in. Defaulting endpoints to USD
// would hand a Canadian user four empty pages and no clue why — the answer is
// whichever currency holds the most money, and USD only as a last resort when
// there are no accounts at all.
// The person's home currency, one answer everywhere (Home, the profile, every
// endpoint called without a currency, the AI's "main currency"): the one they
// chose, while they still have accounts in it; else the biggest among open
// accounts counted in net worth — a parent's account they can see, or one
// that closed, doesn't decide it; else the biggest of any; else USD.
export function primaryCurrency() {
  const saved = getSetting('home_currency');
  const all = db.prepare(`
    SELECT currency,
           MAX(closed_at IS NULL AND include_in_net_worth != 0) AS held,
           SUM(CASE WHEN closed_at IS NULL AND include_in_net_worth != 0 THEN ABS(balance_current) ELSE 0 END) AS held_size,
           SUM(ABS(balance_current)) AS size
    FROM accounts GROUP BY currency`).all();
  if (saved && all.some((r) => r.currency === saved)) return saved;
  const byHeld = (a, b) => b.held_size - a.held_size || b.size - a.size;
  const bySize = (a, b) => b.size - a.size;
  return all.filter((r) => r.held).sort(byHeld)[0]?.currency || all.sort(bySize)[0]?.currency || 'USD';
}

// Currencies with accounts, biggest first — what a per-currency switcher offers.
export const activeCurrencies = () => db.prepare(`
  SELECT currency FROM accounts GROUP BY currency ORDER BY SUM(ABS(balance_current)) DESC`)
  .all().map((r) => r.currency);

// The account sets the goal kinds and the forecast are defined over. One place,
// so "cash" means the same thing on every page.
//
// An account the person has taken out of net worth (include_in_net_worth = 0:
// a parent's card they can see, a joint account that is really someone else's)
// is out of every total here. Only a goal pinned to that one account still
// reads it, because pinning it is asking for exactly that account.
export function accountsFor(kind, currency, accountId = null) {
  const all = db.prepare(`
    SELECT a.id, a.type, a.subtype, a.currency, a.balance_current, a.include_in_net_worth, i.is_manual
    FROM accounts a JOIN items i ON i.id = a.item_id`).all();
  if (kind === 'account') return all.filter((a) => a.id === Number(accountId));
  const inCur = all.filter((a) => a.currency === currency && a.include_in_net_worth !== 0);
  switch (kind) {
    case 'cash': return inCur.filter((a) => a.type === 'depository');
    case 'investments': return inCur.filter((a) => a.type === 'investment');
    case 'debt': return inCur.filter((a) => isDebtType(a.type));
    case 'net_worth': return inCur;
    default: return [];
  }
}

// Current value of a kind, with debts subtracted for net worth and counted as
// positive magnitude for a debt-payoff goal (where "down" is progress).
export function currentValue(kind, currency, accountId = null) {
  const accts = accountsFor(kind, currency, accountId);
  return round2(accts.reduce((s, a) => {
    if (kind === 'net_worth') return s + (isDebtType(a.type) ? -a.balance_current : a.balance_current);
    return s + a.balance_current;
  }, 0));
}

// Pace, per day, over the trailing window — the basis for "at this pace you'll
// get there in March".
//
// Two things make it survive real data. It is fitted, not drawn between two
// endpoints: least squares over every day in the window, so one odd day at
// either end (a payday, a market dip on the last sync) doesn't set it. And it
// is fitted on `value - joined`, so an account linked or added mid-window
// counts only for how its balance moves after it was first seen — never for
// the balance it arrived with. Adding a condo changes net worth, not pace.
//
// Days between observations are interpolated, so a series synced daily and one
// valued monthly are weighed by time, not by how often someone looked.
export function trendPerDay(series, windowDays = 90) {
  if (series.length < 2) return null;
  const level = (p) => p.value - (p.joined ?? 0);
  const last = series[series.length - 1];
  const from = addDays(last.date, -windowDays);
  const start = series[0].date > from ? series[0].date : from;
  const span = daysBetween(start, last.date);
  if (span < 7) return null; // a few days of drift is noise, not a trend

  // Value at any day by straight-line interpolation between observations.
  let i = 0;
  const at = (date) => {
    while (i < series.length - 1 && series[i + 1].date <= date) i++;
    const a = series[i];
    const b = series[i + 1];
    if (!b || a.date >= date) return level(a);
    const w = daysBetween(a.date, date) / daysBetween(a.date, b.date);
    return level(a) + (level(b) - level(a)) * w;
  };
  let n = 0; let sx = 0; let sy = 0; let sxx = 0; let sxy = 0;
  for (let x = 0; x <= span; x++) {
    const y = at(addDays(start, x));
    n++; sx += x; sy += y; sxx += x * x; sxy += x * y;
  }
  const perDay = (n * sxy - sx * sy) / (n * sxx - sx * sx);
  // The figure on the first day of the window, for "since <date>" copy:
  // interpolated between the observations either side, like every day of the
  // fit, rather than whatever observation last came before it (which can be
  // months older for an account valued by hand).
  const after = series.findIndex((p) => p.date >= start);
  const b = series[after];
  const a = after > 0 ? series[after - 1] : null;
  const fromValue = !a || b.date === start
    ? b.value
    : a.value + (b.value - a.value) * (daysBetween(a.date, start) / daysBetween(a.date, b.date));
  return { perDay, spanDays: span, from: start, fromValue: round2(fromValue), method: 'fit' };
}
