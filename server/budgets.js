import db from './db.js';
import {
  SPEND_FILTER, round2, median, today,
  daysInMonth, monthOf, lastWholeMonths, firstWholeMonth,
} from './analytics.js';
import { badRequest } from './errors.js';
import { comparableDay } from './compare.js';
import { parseCurrency, strictNumber } from './validate.js';

// Monthly budgets, category by category.
//
// The design rule here: a budget is only useful if it tells you something on the
// 9th, not just on the 31st. So every category carries three numbers — what
// you've spent, what "on pace" would look like today, and where the month lands
// if nothing changes — and the status comes from the projection, not from the
// raw total. Being $40 into a $200 budget means nothing until you know whether
// it's the 3rd or the 27th.

// Up to asOf: a row dated later this month hasn't been spent yet.
const spentIn = (ym, currency, asOf = today()) => db.prepare(`
  SELECT COALESCE(category, 'OTHER') AS category, SUM(amount) AS total, COUNT(*) AS count
  FROM transactions
  WHERE ${SPEND_FILTER} AND currency = ? AND substr(date, 1, 7) = ? AND date <= ?
  GROUP BY 1`).all(currency, ym, asOf);

export const listBudgets = (currency) =>
  db.prepare('SELECT category, amount FROM budgets WHERE currency = ?').all(currency);

const MAX_BUDGET = 1e9;

export function setBudget(category, currency, amount) {
  if (typeof category !== 'string' || !category.trim() || !/^[A-Z][A-Z0-9_]*$/.test(category)) {
    throw badRequest('Invalid budget category.');
  }
  const cur = parseCurrency(currency, () => { throw badRequest('A currency is a three-letter code, like USD.'); });
  if (amount == null || amount === '') {
    db.prepare('DELETE FROM budgets WHERE category = ? AND currency = ?').run(category, cur);
    return null;
  }
  const n = strictNumber(amount);
  if (!Number.isFinite(n)) throw badRequest('A budget must be a number.');
  if (n > MAX_BUDGET) throw badRequest('Budget amount is too large.');
  const rounded = round2(n);
  if (rounded <= 0) {
    db.prepare('DELETE FROM budgets WHERE category = ? AND currency = ?').run(category, cur);
    return null;
  }
  db.prepare(`
    INSERT INTO budgets (category, currency, amount, updated_at) VALUES (?, ?, ?, datetime('now'))
    ON CONFLICT(category, currency) DO UPDATE SET amount = excluded.amount, updated_at = excluded.updated_at`)
    .run(category, cur, rounded);
  return { category, currency: cur, amount: rounded };
}

// A suggestion has to be livable or it gets ignored: the median of recent whole
// months (resistant to the one month you flew somewhere), nudged up a little for
// headroom, then rounded to a number a person would actually choose.
function roundBudget(n) {
  if (n <= 0) return 0;
  if (n < 60) return Math.ceil(n / 5) * 5;
  if (n < 250) return Math.ceil(n / 10) * 10;
  if (n < 1000) return Math.ceil(n / 25) * 25;
  return Math.ceil(n / 50) * 50;
}

export function suggestions(currency, { months = 6, asOf = today() } = {}) {
  const window = lastWholeMonths(months, asOf);
  const rows = db.prepare(`
    SELECT COALESCE(category, 'OTHER') AS category, substr(date, 1, 7) AS month, SUM(amount) AS total
    FROM transactions
    WHERE ${SPEND_FILTER} AND currency = ? AND substr(date, 1, 7) IN (${window.map(() => '?').join(',')})
    GROUP BY 1, 2`).all(currency, ...window);

  const byCat = new Map();
  for (const r of rows) {
    if (!byCat.has(r.category)) byCat.set(r.category, new Map());
    byCat.get(r.category).set(r.month, r.total);
  }

  const whole = firstWholeMonth(currency);
  const eligible = whole ? window.filter((m) => m >= whole) : [];
  const out = [];
  for (const [category, months_] of byCat) {
    // Months with no charge in a category are real zeros for the median — a
    // category you hit once in six months shouldn't be budgeted from only the
    // months after that charge. Only months before the ledger's first whole
    // month are excluded.
    const vals = eligible.map((m) => months_.get(m) || 0);
    if (vals.length < 2) continue;
    const med = median(vals);
    if (med < 5) continue; // not worth a budget line
    out.push({
      category,
      suggested: roundBudget(med * 1.1),
      median: round2(med),
      max: round2(Math.max(...vals)),
      monthsOfData: vals.length,
    });
  }
  return out.sort((a, b) => b.median - a.median);
}

// Recent per-month totals for a category, for the sparkline next to each budget.
function historyFor(currency, months = 6, asOf = today()) {
  const window = lastWholeMonths(months, asOf);
  const rows = db.prepare(`
    SELECT COALESCE(category, 'OTHER') AS category, substr(date, 1, 7) AS month, SUM(amount) AS total
    FROM transactions
    WHERE ${SPEND_FILTER} AND currency = ? AND substr(date, 1, 7) IN (${window.map(() => '?').join(',')})
    GROUP BY 1, 2`).all(currency, ...window);
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.category)) map.set(r.category, new Map());
    map.get(r.category).set(r.month, round2(r.total));
  }
  return { window, get: (cat) => window.map((m) => ({ month: m, total: map.get(cat)?.get(m) ?? 0 })) };
}

// What a category usually spends AFTER a given day of the month, per category —
// the median, across recent whole months, of the spending dated past that day.
//
// The projection used to carry the month-to-date burn rate to the 31st, which is
// right for groceries and absurd for rent: $1,450 paid on the 1st became a
// "$15,000 month" on the 3rd. Asking "what normally still happens after today?"
// gets both right — rent has nothing left to come, groceries have most of the
// month left — without having to know which kind of category it is.
//
// "After today" is read through comparableDay (compare.js), so the last day of
// a short month lines up with the last day of a long one: on Feb 28 nothing is
// left to come, not the 29th to the 31st of every January.
function typicalAfter(currency, months = 6, asOf = today()) {
  const window = lastWholeMonths(months, asOf);
  const cutoff = new Map(window.map((m) => [m, comparableDay(asOf, m)]));
  const daily = db.prepare(`
    SELECT COALESCE(category, 'OTHER') AS category, substr(date, 1, 7) AS month,
           CAST(substr(date, 9, 2) AS INTEGER) AS day, SUM(amount) AS total
    FROM transactions
    WHERE ${SPEND_FILTER} AND currency = ? AND substr(date, 1, 7) IN (${window.map(() => '?').join(',')})
    GROUP BY 1, 2, 3`).all(currency, ...window);
  const rows = [];
  const sums = new Map();
  for (const r of daily) {
    const k = `${r.category}|${r.month}`;
    if (!sums.has(k)) { sums.set(k, { category: r.category, month: r.month, after: 0 }); rows.push(sums.get(k)); }
    if (r.day > cutoff.get(r.month)) sums.get(k).after += r.total;
  }
  // Only months the ledger actually covers count; a month before the first
  // transaction isn't a month of spending nothing.
  const covered = new Set(db.prepare(`
    SELECT DISTINCT substr(date, 1, 7) AS month FROM transactions
    WHERE currency = ? AND substr(date, 1, 7) IN (${window.map(() => '?').join(',')})`).all(currency, ...window).map((r) => r.month));
  const byCat = new Map();
  for (const r of rows) {
    if (!byCat.has(r.category)) byCat.set(r.category, new Map());
    byCat.get(r.category).set(r.month, r.after);
  }
  const whole = firstWholeMonth(currency);
  const months_ = window.filter((m) => covered.has(m) && whole && m >= whole);
  return {
    months: months_.length,
    get: (cat) => (months_.length ? Math.max(0, median(months_.map((m) => byCat.get(cat)?.get(m) ?? 0))) : null),
  };
}

/**
 * Budget status for one month.
 * Past months report what happened; the current month reports pace and a
 * projection. `asOf` exists so tests can stand anywhere in the month.
 */
export function budgetStatus({ month = monthOf(today()), currency = 'USD', asOf = today() } = {}) {
  const dim = daysInMonth(month);
  const isCurrent = month === monthOf(asOf);
  const isFuture = month > monthOf(asOf);
  const dayOfMonth = isCurrent ? Math.min(Number(asOf.slice(8, 10)), dim) : dim;
  const elapsed = dayOfMonth / dim;

  const budgets = new Map(listBudgets(currency).map((b) => [b.category, b.amount]));
  const spent = new Map(spentIn(month, currency, asOf).map((r) => [r.category, r]));
  const hist = historyFor(currency, 6, asOf);
  const sugg = new Map(suggestions(currency, { asOf }).map((s) => [s.category, s]));
  const after = isCurrent ? typicalAfter(currency, 6, asOf) : null;

  const categories = [...new Set([...budgets.keys(), ...spent.keys(), ...sugg.keys()])].map((category) => {
    const budget = budgets.get(category) ?? null;
    const used = round2(spent.get(category)?.total || 0);
    const count = spent.get(category)?.count || 0;
    // Projection = spent so far + what usually still comes after today. With
    // under two months of history to ask, fall back to the burn rate carried to
    // month end. Either way it never claims less than what's already spent.
    const rest = after && after.months >= 2 ? after.get(category) : null;
    const projected = isFuture ? 0
      : isCurrent
        ? round2(rest != null ? used + rest : Math.max(used, used / Math.max(elapsed, 0.001)))
        : used;
    const pace = budget != null && isCurrent ? round2(budget * elapsed) : null;
    let status = 'none';
    if (budget != null) {
      if (used > budget) status = 'over';
      else if (isCurrent && dayOfMonth >= 5 && projected > budget * 1.05) status = 'at-risk';
      else status = 'ok';
    }
    return {
      category,
      budget,
      spent: used,
      count,
      pace,
      projected,
      remaining: budget != null ? round2(budget - used) : null,
      // What's left per remaining day — the number that actually changes behaviour
      // ("$14 a day for the rest of the month"), only meaningful mid-month.
      dailyAllowance: budget != null && isCurrent && dayOfMonth < dim
        ? round2(Math.max(0, budget - used) / (dim - dayOfMonth))
        : null,
      status,
      history: hist.get(category),
      suggested: sugg.get(category)?.suggested ?? null,
      medianMonth: sugg.get(category)?.median ?? null,
    };
  });

  // Budgeted lines first (they're the ones being tracked), then everything else
  // by size — the unbudgeted list doubles as the menu for adding one.
  categories.sort((a, b) => {
    if ((a.budget != null) !== (b.budget != null)) return a.budget != null ? -1 : 1;
    return b.spent - a.spent || (b.budget ?? 0) - (a.budget ?? 0);
  });

  const budgeted = categories.filter((c) => c.budget != null);
  const totals = {
    budget: round2(budgeted.reduce((s, c) => s + c.budget, 0)),
    spent: round2(budgeted.reduce((s, c) => s + c.spent, 0)),
    projected: round2(budgeted.reduce((s, c) => s + c.projected, 0)),
    // Spending outside every budget line still spends money — a budget page that
    // hides it would report a calm month while the account drains.
    unbudgetedSpent: round2(categories.filter((c) => c.budget == null).reduce((s, c) => s + c.spent, 0)),
    allSpent: round2(categories.reduce((s, c) => s + c.spent, 0)),
  };

  return {
    month, currency, daysInMonth: dim, dayOfMonth, isCurrent,
    categories, totals,
    hasBudgets: budgeted.length > 0,
    monthsOfHistory: hist.window.length,
  };
}
