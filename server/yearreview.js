import db from './db.js';
import {
  INCOME_FILTER, round2, today, incomeKind, INCOME_LABELS, categoryLabel,
} from './analytics.js';
import { spendingYear, parseYear, categoryTotalsIn, ledgerStart } from './spending.js';
import { yearBefore } from './compare.js';
import { netWorthBetween } from './home.js';
import { savingsRate } from './savingsrate.js';

// The year in review (Phase 5): one calendar year, told once.
//
//   spending   each category's total for the year, the sum of its months
//              (spending.js spendingYear), against the year before. A year
//              still running is compared with the same dates a year earlier,
//              never a part year with a whole one (compare.js yearBefore);
//              the whole of the year before is there too.
//   movers     the categories that moved most, either way.
//   income     the year's income, by kind, against the year before.
//   savings    the year's savings rate (savingsrate.js).
//   netWorth   the change across the year, split into saved, market and
//              accounts added and closed (home.js netWorthBetween, the same
//              split as Home's).
//
// Everything is in one currency; nothing adds two together.

const MOVERS = 5;

function incomeByKind(currency, { from, to }) {
  const out = new Map();
  for (const r of db.prepare(`
    SELECT category_detail AS detail, SUM(-amount) AS total FROM transactions
    WHERE currency = ? AND date BETWEEN ? AND ? AND ${INCOME_FILTER}
    GROUP BY category_detail`).all(currency, from, to)) {
    const kind = incomeKind(r.detail);
    out.set(kind, (out.get(kind) || 0) + r.total);
  }
  return [...out].map(([kind, total]) => ({ kind, label: INCOME_LABELS[kind] || 'Other income', total: round2(total) }))
    .sort((a, b) => b.total - a.total);
}

/**
 * How much of a range the ledger covers: 'full', 'partial' (it starts inside
 * the range) or 'none' (it starts after, or there is no ledger). A year the
 * ledger doesn't reach is not a year of spending nothing.
 */
function coverage(start, { from, to }) {
  if (!start || start > to) return 'none';
  return start > from ? 'partial' : 'full';
}

export function yearReview({ year, currency, asOf = today() }) {
  const y = parseYear(year, asOf);
  const thisYear = Number(asOf.slice(0, 4));
  const inProgress = y === thisYear;
  const range = { from: `${y}-01-01`, to: inProgress ? asOf : `${y}-12-31` };
  const start = ledgerStart(currency);

  // This year, month by month: every total below is the sum of its months.
  const yr = spendingYear({ year: y, currency, asOf });
  const spend = yr.totals.spendTotal;
  const income = yr.totals.incomeTotal;

  // The year before: the same dates while this one runs, and the whole of it.
  const prevWhole = { from: `${y - 1}-01-01`, to: `${y - 1}-12-31` };
  const prevSame = inProgress ? yearBefore(range) : prevWhole;
  const prevOk = y - 1 >= 1970;
  const before = prevOk ? categoryTotalsIn(currency, prevSame) : null;
  const beforeWhole = prevOk ? (inProgress ? categoryTotalsIn(currency, prevWhole) : before) : null;
  const prevCoverage = prevOk ? coverage(start, prevSame) : 'none';
  const compared = prevCoverage !== 'none';

  const keys = new Set([...yr.categories.map((c) => c.category), ...(before ? before.categories.keys() : [])]);
  const byKey = new Map(yr.categories.map((c) => [c.category, c]));
  const categories = [...keys].map((category) => {
    const c = byKey.get(category);
    const total = c ? c.total : 0;
    const prior = compared ? (before.categories.get(category)?.total ?? 0) : null;
    return {
      category,
      label: c?.label || categoryLabel(category),
      total,
      months: c ? c.months : yr.months.map(() => null),
      prior,
      priorWhole: compared ? (beforeWhole.categories.get(category)?.total ?? 0) : null,
      change: prior == null ? null : round2(total - prior),
      changePct: prior ? round2(((total - prior) / Math.abs(prior)) * 100) : null,
    };
  }).sort((a, b) => b.total - a.total || (b.prior || 0) - (a.prior || 0));

  const movers = compared
    ? categories.filter((c) => Math.abs(c.change) >= 0.5)
      .sort((a, b) => Math.abs(b.change) - Math.abs(a.change)).slice(0, MOVERS)
      .map(({ category, label, total, prior, change, changePct }) => ({ category, label, total, prior, change, changePct }))
    : [];

  const savings = savingsRate({ currency, from: range.from, to: `${y}-12-31`, asOf });
  const netWorth = netWorthBetween({ currency, from: range.from, to: range.to, asOf });

  return {
    year: y,
    currency,
    from: range.from,
    to: range.to,
    inProgress,
    // How much of the year (and of the year it is compared with) the ledger
    // holds. A total over part of a year says so.
    coverage: coverage(start, range),
    ledgerStart: start,
    months: yr.months,
    monthly: { spend: yr.totals.spend, income: yr.totals.income },
    spending: {
      total: spend,
      prior: compared ? before.spend : null,
      priorWhole: compared ? beforeWhole.spend : null,
      change: compared ? round2(spend - before.spend) : null,
    },
    comparedWith: compared ? { from: prevSame.from, to: prevSame.to, sameDays: inProgress, coverage: prevCoverage, whole: prevWhole } : null,
    categories,
    movers,
    income: {
      total: income,
      prior: compared ? before.income : null,
      priorWhole: compared ? beforeWhole.income : null,
      change: compared ? round2(income - before.income) : null,
      byKind: incomeByKind(currency, range),
    },
    kept: round2(income - spend),
    savings,
    netWorth: netWorth.available
      ? {
        available: true,
        from: netWorth.from,
        to: netWorth.to,
        partial: netWorth.partial,
        start: netWorth.start,
        end: netWorth.end,
        change: netWorth.change,
        saved: netWorth.saved,
        market: netWorth.market,
        joined: netWorth.joined,
        added: netWorth.added,
        closed: netWorth.closed,
        series: netWorth.series,
      }
      : { available: false, reason: netWorth.reason },
    years: yr.years,
  };
}
