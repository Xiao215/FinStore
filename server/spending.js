import db from './db.js';
import {
  SPEND_FILTER, INCOME_FILTER, today, median, round2, categoryLabel,
  monthOf, shiftMonth, monthStart, monthEnd, firstWholeMonth,
} from './analytics.js';
import { comparableRange, previousPeriod, yearBefore, parseRange, dayCount } from './compare.js';
import { badRequest } from './errors.js';
import { savingsRate } from './savingsrate.js';

// The Spending page's raw material: one month broken down by category, merchant
// and day, and a run of months for the income-versus-spending bars. Every row
// carries its currency and nothing here adds two currencies together — the page
// picks one and filters.

const TOP_MERCHANTS = 15;

// Rows dated after asOf (a bank's post-dated charge) haven't happened yet, so
// the current month stops at asOf.
export function spendingMonth(month, asOf = today()) {
  const to = month === monthOf(asOf) ? asOf : monthEnd(month);
  const byCategory = db.prepare(`
    SELECT currency, COALESCE(category, 'OTHER') AS category, SUM(amount) AS total, COUNT(*) AS count
    FROM transactions WHERE date BETWEEN ? AND ? AND ${SPEND_FILTER}
    GROUP BY 1, 2 ORDER BY total DESC`).all(monthStart(month), to);
  // Top merchants per currency. A single LIMIT across both used to hand all
  // fifteen places to whichever currency spends more, and the other currency's
  // list came back short or empty.
  const byMerchant = db.prepare(`
    SELECT currency, merchant, total, count FROM (
      SELECT currency, COALESCE(display_name, merchant, name) AS merchant, SUM(amount) AS total, COUNT(*) AS count,
             ROW_NUMBER() OVER (PARTITION BY currency ORDER BY SUM(amount) DESC) AS rank
      FROM transactions WHERE date BETWEEN ? AND ? AND ${SPEND_FILTER}
      GROUP BY currency, COALESCE(display_name, merchant, name)
    ) WHERE rank <= ? ORDER BY total DESC`).all(monthStart(month), to, TOP_MERCHANTS);
  const daily = db.prepare(`
    SELECT currency, date, SUM(amount) AS total
    FROM transactions WHERE date BETWEEN ? AND ? AND ${SPEND_FILTER}
    GROUP BY currency, date ORDER BY date`).all(monthStart(month), to);
  const totals = db.prepare(`
    SELECT currency,
      SUM(CASE WHEN ${SPEND_FILTER} THEN amount ELSE 0 END) AS spend,
      SUM(CASE WHEN ${INCOME_FILTER} THEN -amount ELSE 0 END) AS income
    FROM transactions WHERE date BETWEEN ? AND ? GROUP BY currency`).all(monthStart(month), to);
  return { month, byCategory, byMerchant, daily, totals };
}

// The last `n` months including this one, per currency.
export function spendingByMonth(n, asOf = today()) {
  return db.prepare(`
    SELECT substr(date, 1, 7) AS month, currency,
      SUM(CASE WHEN ${SPEND_FILTER} THEN amount ELSE 0 END) AS spend,
      SUM(CASE WHEN ${INCOME_FILTER} THEN -amount ELSE 0 END) AS income
    FROM transactions
    WHERE date >= date(?, 'start of month', ?) AND date <= ?
    GROUP BY month, currency ORDER BY month`).all(asOf, `-${n - 1} months`, asOf);
}

// Median monthly spend over the last six whole months, per currency — the
// Overview's runway read. Median, so one month with a flight in it doesn't
// shorten everyone's runway; a true median, so an even count of months
// averages the middle two instead of quietly taking the higher one.
export function typicalMonthlySpend(asOf = today()) {
  const rows = db.prepare(`
    SELECT currency, substr(date, 1, 7) AS month, SUM(amount) AS spend
    FROM transactions
    WHERE ${SPEND_FILTER}
      AND date >= date(?, 'start of month', '-6 months')
      AND date < date(?, 'start of month')
    GROUP BY currency, month`).all(asOf, asOf);
  const byCur = {};
  const whole = new Map();
  for (const r of rows) {
    if (!whole.has(r.currency)) whole.set(r.currency, firstWholeMonth(r.currency));
    if (r.month < whole.get(r.currency)) continue; // the ledger's part-month
    (byCur[r.currency] ||= []).push(r.spend);
  }
  return Object.fromEntries(Object.entries(byCur).map(([cur, vals]) => [cur, round2(median(vals))]));
}

// ---------- any two periods, by category (the Spending page) ----------
//
// One table answers "where did it go": each category's spending in a period,
// against a second period, against what it usually is by this point, with a
// year of months beside it. The split bar, the flow diagram and the budget
// list used to tell the same split three times; this is the one telling.

// A row's sub-category: the one the person (or a rule, or a split) gave it,
// else the bank's detail when that sits under the row's category. The same
// reading as the category filter on /api/transactions, so opening a
// sub-category shows exactly the charges it adds up.
export const SUB = `COALESCE(subcategory, CASE WHEN category IS NOT NULL
  AND substr(category_detail, 1, length(category) + 1) = category || '_' THEN category_detail END)`;

// validate.js holds it now; routes/ledger.js still reads it from here.
export { parseCurrency } from './validate.js';

// Spending in a range, by category and sub-category.
function categoriesIn(currency, { from, to }) {
  const rows = db.prepare(`
    SELECT COALESCE(category, 'OTHER') AS category, ${SUB} AS sub, SUM(amount) AS total, COUNT(*) AS n
    FROM transactions WHERE currency = ? AND date BETWEEN ? AND ? AND ${SPEND_FILTER}
    GROUP BY 1, 2`).all(currency, from, to);
  const out = new Map();
  for (const r of rows) {
    if (!out.has(r.category)) out.set(r.category, { total: 0, count: 0, subs: new Map() });
    const c = out.get(r.category);
    c.total += r.total;
    c.count += r.n;
    if (r.sub) {
      const s = c.subs.get(r.sub) || { total: 0, count: 0 };
      s.total += r.total;
      s.count += r.n;
      c.subs.set(r.sub, s);
    }
  }
  return out;
}

function totalsIn(currency, { from, to }) {
  const r = db.prepare(`
    SELECT
      SUM(CASE WHEN ${SPEND_FILTER} THEN amount ELSE 0 END) AS spend,
      SUM(CASE WHEN ${SPEND_FILTER} THEN 1 ELSE 0 END) AS n,
      SUM(CASE WHEN ${INCOME_FILTER} THEN -amount ELSE 0 END) AS income
    FROM transactions WHERE currency = ? AND date BETWEEN ? AND ?`).get(currency, from, to);
  const spend = round2(r?.spend || 0);
  const income = round2(r?.income || 0);
  return { spend, income, kept: round2(income - spend), count: r?.n || 0 };
}

const dailyIn = (currency, { from, to }) => db.prepare(`
  SELECT date, SUM(amount) AS total FROM transactions
  WHERE currency = ? AND date BETWEEN ? AND ? AND ${SPEND_FILTER}
  GROUP BY date ORDER BY date`).all(currency, from, to).map((r) => ({ date: r.date, total: round2(r.total) }));

// The period's biggest merchants, each with what it took in the other period.
const MERCHANT_NAME = 'COALESCE(display_name, merchant, name)';
function merchantsIn(currency, range, vs, limit = 10) {
  const top = db.prepare(`
    SELECT ${MERCHANT_NAME} AS merchant, SUM(amount) AS total, COUNT(*) AS count FROM transactions
    WHERE currency = ? AND date BETWEEN ? AND ? AND ${SPEND_FILTER}
    GROUP BY 1 ORDER BY total DESC LIMIT ?`).all(currency, range.from, range.to, limit);
  if (!top.length) return [];
  const before = new Map(db.prepare(`
    SELECT ${MERCHANT_NAME} AS merchant, SUM(amount) AS total FROM transactions
    WHERE currency = ? AND date BETWEEN ? AND ? AND ${SPEND_FILTER}
      AND ${MERCHANT_NAME} IN (${top.map(() => '?').join(',')})
    GROUP BY 1`).all(currency, vs.from, vs.to, ...top.map((t) => t.merchant)).map((r) => [r.merchant, r.total]));
  return top.map((t) => ({ merchant: t.merchant, total: round2(t.total), count: t.count, vs: round2(before.get(t.merchant) || 0) }));
}

// The first day the ledger has anything for a currency, or null.
export const ledgerStart = (currency) => db.prepare('SELECT MIN(date) AS d FROM transactions WHERE currency = ?').get(currency)?.d ?? null;

/**
 * Which of the same-days windows (compare.js) a "usual" may be read from. A
 * month the ledger doesn't reach isn't a month of spending nothing, and nor is
 * one it reaches only part of: a ledger that starts on the 20th has nothing
 * for the 1st to the 16th of that month, so a window counts only when it
 * starts on or after the ledger's first day, and has a row in its month.
 * Home's month pace and the Spending page's usual both read it.
 */
export function usualWindows(currency, windows) {
  const start = ledgerStart(currency);
  if (!start) return [];
  const hasRows = db.prepare('SELECT 1 FROM transactions WHERE currency = ? AND substr(date, 1, 7) = ? LIMIT 1');
  return windows.filter((w) => w.from >= start && hasRows.get(currency, w.month));
}

// What a category usually spends by this point in a month: the median of the
// six months before, each cut to the same days (compare.js), over the months
// the ledger covers (usualWindows); with fewer than two there is no "usual".
// Only a period inside one month, from its 1st, has a "this point in the
// month".
const USUAL_MONTHS = 6;
function usualFor(currency, range) {
  if (range.from.slice(8) !== '01' || monthOf(range.from) !== monthOf(range.to)) return null;
  const windows = Array.from({ length: USUAL_MONTHS },
    (_, i) => comparableRange(range.to, shiftMonth(monthOf(range.from), -(USUAL_MONTHS - i))));
  const covered = usualWindows(currency, windows);
  if (covered.length < 2) return null;
  const per = covered.map((w) => categoriesIn(currency, w));
  const sum = (m) => [...m.values()].reduce((s, c) => s + c.total, 0);
  const cats = new Set(per.flatMap((m) => [...m.keys()]));
  const byCategory = new Map([...cats].map((c) => [c, round2(median(per.map((m) => m.get(c)?.total || 0)))]));
  return { months: covered.length, total: round2(median(per.map(sum))), get: (c) => byCategory.get(c) ?? 0 };
}

// Twelve months of each category, ending with `endMonth`, for the trend. Rows
// dated after `asOf` (a bank's post-dated charge) haven't happened yet.
const TREND_MONTHS = 12;
const earlier = (a, b) => (a < b ? a : b);
function trendFor(currency, endMonth, asOf) {
  const months = Array.from({ length: TREND_MONTHS }, (_, i) => shiftMonth(endMonth, -(TREND_MONTHS - 1 - i)));
  const rows = db.prepare(`
    SELECT COALESCE(category, 'OTHER') AS category, substr(date, 1, 7) AS month, SUM(amount) AS total
    FROM transactions WHERE currency = ? AND date BETWEEN ? AND ? AND ${SPEND_FILTER}
    GROUP BY 1, 2`).all(currency, monthStart(months[0]), earlier(monthEnd(endMonth), asOf));
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.category)) map.set(r.category, new Map());
    map.get(r.category).set(r.month, round2(r.total));
  }
  return { months, get: (c) => months.map((m) => ({ month: m, total: map.get(c)?.get(m) ?? 0 })) };
}

/**
 * Spending in one period against another, category by category.
 *
 * `from`/`to` is the period. The other one is either named (`vsFrom`/`vsTo`)
 * or worked out: `vs: 'previous'` is the stretch just before on like-for-like
 * days (compare.js previousPeriod), `vs: 'year'` the same dates a year
 * earlier. Nothing has happened after today, so a period running past it is
 * read as far as today: "this month" on the 16th is the 1st to the 16th, and
 * is measured against the 1st to the 16th before it.
 */
export function comparePeriods({ currency, from, to, vs = 'previous', vsFrom, vsTo, asOf = today() }) {
  const asked = parseRange(from, to, 'The period');
  const a = { from: asked.from, to: asked.from <= asOf && asOf < asked.to ? asOf : asked.to };
  let b;
  if (vsFrom != null || vsTo != null) b = { ...parseRange(vsFrom, vsTo, 'The period to compare with'), sameDays: false };
  else if (vs === 'previous') b = previousPeriod(a);
  else if (vs === 'year') b = yearBefore(a);
  else throw badRequest('Compare with "previous", "year", or a range (vsFrom and vsTo).');

  const catsA = categoriesIn(currency, a);
  const catsB = categoriesIn(currency, b);
  const usual = usualFor(currency, a);
  const trend = trendFor(currency, monthOf(a.to), asOf);
  const keys = [...new Set([...catsA.keys(), ...catsB.keys()])];
  const categories = keys.map((category) => {
    const ca = catsA.get(category);
    const cb = catsB.get(category);
    const subKeys = [...new Set([...(ca?.subs.keys() || []), ...(cb?.subs.keys() || [])])];
    const spentA = round2(ca?.total || 0);
    const spentB = round2(cb?.total || 0);
    return {
      category,
      label: categoryLabel(category),
      a: spentA,
      b: spentB,
      countA: ca?.count || 0,
      change: round2(spentA - spentB),
      usual: usual ? usual.get(category) : null,
      trend: trend.get(category),
      subs: subKeys.map((key) => ({
        key,
        label: categoryLabel(key),
        a: round2(ca?.subs.get(key)?.total || 0),
        b: round2(cb?.subs.get(key)?.total || 0),
        countA: ca?.subs.get(key)?.count || 0,
      })).sort((x, y) => y.a - x.a || y.b - x.b),
    };
  }).sort((x, y) => y.a - x.a || y.b - x.b);

  return {
    currency,
    asOf,
    a: { ...a, asked: asked.to, days: dayCount(a), ...totalsIn(currency, a), savingsRate: periodRate(currency, a, asOf) },
    b: { from: b.from, to: b.to, sameDays: !!b.sameDays, days: dayCount(b), ...totalsIn(currency, b) },
    categories,
    usual: usual ? { months: usual.months, total: usual.total } : null,
    trendMonths: trend.months,
    merchants: merchantsIn(currency, a, b),
    daily: { a: dailyIn(currency, a), b: dailyIn(currency, b) },
  };
}

// The period's true savings rate (savingsrate.js), for the summary beside
// "kept": null when the period has nothing recorded.
function periodRate(currency, range, asOf) {
  const r = savingsRate({ currency, from: range.from, to: range.to, asOf });
  return r.available ? { rate: r.rate, saved: r.saved, estimated: r.estimated, definition: r.definition } : null;
}

/**
 * Spending by category and the period's totals, for a caller that wants the
 * figures without a comparison (the year in review reads the year before
 * this way).
 */
export function categoryTotalsIn(currency, range) {
  const cats = categoriesIn(currency, range);
  return {
    ...totalsIn(currency, range),
    categories: new Map([...cats].map(([k, c]) => [k, { total: round2(c.total), count: c.count }])),
  };
}

/** A year from a request: four digits, from 1970 to this year. */
export function parseYear(v, asOf = today()) {
  const s = String(v ?? '');
  const y = Number(s);
  const latest = Number(asOf.slice(0, 4));
  if (!/^\d{4}$/.test(s) || y < 1970 || y > latest) throw badRequest(`A year is four digits, from 1970 to ${latest}.`);
  return y;
}

/**
 * One year by month: each category (and its sub-categories) across twelve
 * months, and spending and income per month. A month the ledger doesn't
 * reach is null, not zero: one after this one hasn't happened, and one before
 * the ledger's first row wasn't recorded. Rows dated after today (a bank's
 * post-dated charge) are left for the month they land in. The page's "per
 * month" divides by the months that aren't null.
 */
export function spendingYear({ year, currency, asOf = today() }) {
  const y = parseYear(year, asOf);
  const months = Array.from({ length: 12 }, (_, i) => `${y}-${String(i + 1).padStart(2, '0')}`);
  const now = monthOf(asOf);
  const start = ledgerStart(currency);
  const first = start ? monthOf(start) : now;
  const blank = () => months.map((m) => (m <= now && m >= first ? 0 : null));
  const idx = new Map(months.map((m, i) => [m, i]));
  const range = [monthStart(months[0]), earlier(monthEnd(months[11]), asOf)];

  const rows = db.prepare(`
    SELECT COALESCE(category, 'OTHER') AS category, ${SUB} AS sub, substr(date, 1, 7) AS month, SUM(amount) AS total
    FROM transactions WHERE currency = ? AND date BETWEEN ? AND ? AND ${SPEND_FILTER}
    GROUP BY 1, 2, 3`).all(currency, ...range);
  const cats = new Map();
  for (const r of rows) {
    if (!cats.has(r.category)) cats.set(r.category, { months: blank(), subs: new Map() });
    const c = cats.get(r.category);
    const i = idx.get(r.month);
    c.months[i] = round2((c.months[i] || 0) + r.total);
    if (r.sub) {
      if (!c.subs.has(r.sub)) c.subs.set(r.sub, blank());
      c.subs.get(r.sub)[i] = round2((c.subs.get(r.sub)[i] || 0) + r.total);
    }
  }
  const sumOf = (xs) => round2(xs.reduce((s, v) => s + (v || 0), 0));
  const categories = [...cats.entries()].map(([category, c]) => ({
    category,
    label: categoryLabel(category),
    months: c.months,
    total: sumOf(c.months),
    subs: [...c.subs.entries()].map(([key, ms]) => ({ key, label: categoryLabel(key), months: ms, total: sumOf(ms) }))
      .sort((p, q) => q.total - p.total),
  })).sort((p, q) => q.total - p.total);

  const spend = blank();
  const income = blank();
  for (const r of db.prepare(`
    SELECT substr(date, 1, 7) AS month,
      SUM(CASE WHEN ${SPEND_FILTER} THEN amount ELSE 0 END) AS spend,
      SUM(CASE WHEN ${INCOME_FILTER} THEN -amount ELSE 0 END) AS income
    FROM transactions WHERE currency = ? AND date BETWEEN ? AND ? GROUP BY 1`).all(currency, ...range)) {
    const i = idx.get(r.month);
    spend[i] = round2(r.spend || 0);
    income[i] = round2(r.income || 0);
  }
  const thisYear = Number(asOf.slice(0, 4));
  const years = new Set(db.prepare('SELECT DISTINCT substr(date, 1, 4) AS y FROM transactions WHERE currency = ?')
    .all(currency).map((r) => Number(r.y)).filter((v) => v >= 1970 && v <= thisYear));
  years.add(thisYear);

  return {
    year: y,
    currency,
    months,
    // This year is the year so far: its last month with figures is still running.
    through: y === thisYear ? asOf : null,
    categories,
    totals: { spend, income, spendTotal: sumOf(spend), incomeTotal: sumOf(income) },
    years: [...years].sort((p, q) => q - p),
  };
}
