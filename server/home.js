import db from './db.js';
import {
  SPEND_FILTER, INCOME_FILTER, round2, today, addDays, daysBetween, median, monthEnd, daysInMonth, accountsFor,
  currentValue, isDebtType, primaryCurrency,
} from './analytics.js';
import { valueSeries } from './series.js';
import { sameDaysWindows, monthToDate } from './compare.js';
import { usualWindows } from './spending.js';
import { externalFlows } from './flows.js';
import { ownSeries, accountMove, atOrBefore } from './accountseries.js';
import { savingsRates } from './savingsrate.js';

// The figures Home asks for that no other page computes: how net worth moved
// over a chosen period, split into what was saved and what markets did, and
// the month so far against the same days of a usual month.

// Accounts whose value moves on its own: investment accounts, and things you
// own that are valued by hand (a home, a car). What they did beyond the money
// that went in or came out is "market"; cash and debt only move by saving and
// spending.
const marketAccount = (a) => !isDebtType(a.type) && (a.type === 'investment' || a.type === 'other');

/**
 * Net worth over the last `days`, split three ways:
 *
 *   joined   what accounts brought with them when they were linked or added
 *            (less what closed accounts took away). Counting started; nothing
 *            was earned.
 *   market   what investment accounts and hand-valued assets did beyond the
 *            money that crossed their edge (contributions, withdrawals, shares
 *            delivered in kind; flows.js externalFlows).
 *   saved    the rest: what activity added (pay in, spending out, debt paid
 *            down, contributions made).
 *
 * change = saved + market + joined. Each market account is measured on its own
 * series, the same way the Investments gain measures it (accountseries.js):
 * one linked mid-window counts from its first balance, one that closed into a
 * counted account moved its money rather than took it away, and one rebuilt
 * from its first transaction starts from nothing.
 *
 * The period opens on the day asked for, at the figure carried forward to it;
 * `partial` says history starts later than that, and the change is since
 * `from`. `added` and `closed` split `joined` into what accounts brought and
 * what closed accounts took (joined = added - closed).
 */
export function netWorthChange({ currency = primaryCurrency(), days = 30, asOf = today() } = {}) {
  const series = valueSeries('net_worth', currency, null, { complete: false }).filter((p) => p.date <= asOf);
  const current = currentValue('net_worth', currency);
  const base = { currency, days, current };
  if (series.length < 2) return { ...base, available: false, reason: 'History builds with each sync.' };

  const end = series[series.length - 1];
  const wanted = addDays(asOf, -days);
  const before = atOrBefore(series, wanted);
  const start = before ? { ...before, date: wanted } : series[0];
  if (start.date >= end.date) return { ...base, available: false, reason: 'History builds with each sync.' };

  const change = round2(end.value - start.value);
  const joined = round2((end.joined ?? 0) - (start.joined ?? 0));
  const closed = round2((end.left ?? 0) - (start.left ?? 0));
  const moved = change - joined;

  // Every account is measured from the day asked for: one first read after
  // it opens at nothing, even when the total's history starts later.
  const accounts = accountsFor('net_worth', currency).filter(marketAccount);
  const own = ownSeries(accounts.map((a) => a.id), currency);
  let market = 0;
  for (const a of accounts) {
    const pts = (own.get(a.id) || []).filter((p) => p.date <= end.date);
    if (!pts.length) continue;
    const flows = a.type === 'investment' ? externalFlows(a.id) : [];
    market += accountMove(pts, flows, wanted, end.date).market;
  }
  market = round2(market);

  // A small line for the card: at most ~120 points across the window.
  const inWindow = [start, ...series.filter((p) => p.date > start.date)];
  const step = Math.max(1, Math.ceil(inWindow.length / 120));
  const points = inWindow.filter((_, i) => i % step === 0 || i === inWindow.length - 1)
    .map((p) => ({ date: p.date, net: p.value }));

  return {
    ...base,
    available: true,
    from: start.date,
    to: end.date,
    // History shorter than the period asked for: the change is since `from`.
    partial: !before,
    start: start.value,
    end: end.value,
    change,
    saved: round2(moved - market),
    market,
    joined,
    added: round2(joined + closed),
    closed,
    series: points,
  };
}

/**
 * The same split over a range of dates rather than the last `days`: from the
 * close of the day before `from` to the close of `to` (the year in review asks
 * for a calendar year). `to` stops at today.
 */
export function netWorthBetween({ currency = primaryCurrency(), from, to, asOf = today() } = {}) {
  const end = to < asOf ? to : asOf;
  const r = netWorthChange({ currency, days: daysBetween(addDays(from, -1), end), asOf: end });
  return { ...r, asked: { from, to: end } };
}

const total = (filter, sign, currency, { from, to }) => db.prepare(`
  SELECT SUM(amount) AS total FROM transactions
  WHERE ${filter} AND currency = ? AND date BETWEEN ? AND ?`).get(currency, from, to)?.total * sign || 0;

/**
 * The month so far: spent, against what the same days of a usual month cost
 * (the median of the last six months' same-days totals, compare.js), plus
 * money in and what is left of it. Only months the ledger covers from their
 * 1st count (spending.js usualWindows): a month before the ledger starts, or
 * the part-month it starts in, would be a false $0. `usual` is null until two
 * such months exist.
 */
export function monthPace({ currency = primaryCurrency(), asOf = today() } = {}) {
  const mtd = monthToDate(asOf);
  const spent = round2(total(SPEND_FILTER, 1, currency, mtd));
  const income = round2(total(INCOME_FILTER, -1, currency, mtd));
  const past = usualWindows(currency, sameDaysWindows(asOf, 6))
    .map((w) => ({
      sameDays: total(SPEND_FILTER, 1, currency, w),
      whole: total(SPEND_FILTER, 1, currency, { from: w.from, to: monthEnd(w.month) }),
    }));
  const enough = past.length >= 2;
  return {
    currency,
    month: mtd.month,
    day: Number(asOf.slice(8, 10)),
    daysInMonth: daysInMonth(mtd.month),
    spent,
    income,
    saved: round2(income - spent),
    usual: enough ? round2(median(past.map((p) => p.sameDays))) : null,
    usualMonth: enough ? round2(median(past.map((p) => p.whole))) : null,
    monthsCompared: past.length,
    // The true savings rate (savingsrate.js): this month so far, the year so
    // far and the last twelve whole months. `saved` above is only income less
    // spending, what the month card calls "kept".
    savings: savingsRates({ currency, asOf }),
  };
}
