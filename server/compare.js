import { monthOf, shiftMonth, daysInMonth, monthStart, monthEnd, addDays, daysBetween, isIsoDate } from './analytics.js';
import { badRequest } from './errors.js';

// Like-for-like comparisons for a month in progress.
//
// "Spending is up 40% on last month" on the 15th, against all thirty-one days
// of last month, is a sentence that is wrong every day of the month: it panics
// on the 2nd and reassures on the 30th. The honest comparison is the same days:
// the 1st to the 15th of this month against the 1st to the 15th of the others.
//
// Two edges:
//
//   * Short months. Day 30 of March against February stops at February's last
//     day (the 28th or 29th): there is no February 30th to stop at, and all of
//     February has happened by "day 30".
//   * The last day of a month. On March 31 the month is whole, so it is compared
//     with whole months, February included. Without this, a 30-day April on its
//     last day would be measured against the first 30 days of a 31-day March.

const pad = (n) => String(n).padStart(2, '0');

// The day of month `ym` that lines up with `asOf`.
export function comparableDay(asOf, ym) {
  const day = Number(asOf.slice(8, 10));
  const dim = daysInMonth(ym);
  if (day >= daysInMonth(monthOf(asOf))) return dim;   // asOf closes its month
  return Math.min(day, dim);
}

// The dates in `ym` that line up with the 1st to `asOf` of asOf's month.
export function comparableRange(asOf, ym) {
  return { month: ym, from: monthStart(ym), to: `${ym}-${pad(comparableDay(asOf, ym))}` };
}

// The month so far: the 1st of asOf's month to asOf itself. Rows dated after
// asOf (a test clock in the past, a bank's post-dated row) are not "so far".
export function monthToDate(asOf) {
  const ym = monthOf(asOf);
  return { month: ym, from: monthStart(ym), to: asOf };
}

// The same stretch of each of the `n` whole months before asOf's month, oldest
// first.
export function sameDaysWindows(asOf, n) {
  const cur = monthOf(asOf);
  return Array.from({ length: n }, (_, i) => comparableRange(asOf, shiftMonth(cur, -(n - i))));
}

// A short label for the stretch: "Oct 1–15", or "October" when it is whole.
export function rangeLabel({ month, to }) {
  const d = new Date(`${month}-15T12:00:00`);
  const day = Number(to.slice(8, 10));
  if (day >= daysInMonth(month)) return d.toLocaleString('en-US', { month: 'long' });
  return `${d.toLocaleString('en-US', { month: 'short' })} 1–${day}`;
}

// ---------- any two stretches of time (the Spending page) ----------
//
// A period is { from, to }, both real dates, inclusive. The page compares one
// against another: "this month so far against last month's same days", "this
// year to date against last year's", or two ranges the person picked.

// At most three years in one range: enough for "this year against the last
// two", and a bound on how much one request asks the ledger to add up.
export const MAX_RANGE_DAYS = 3 * 365 + 1;

export const dayCount = ({ from, to }) => daysBetween(from, to) + 1;

/**
 * A range from a request, checked: both ends real dates, from ≤ to, and at most
 * three years long. `what` names it in the message ("The second period …").
 */
// isIsoDate throws on a month or day out of range ("2026-13-01"); here that is
// just not a date.
export const realDate = (v) => {
  if (typeof v !== 'string') return false;
  try { return isIsoDate(v); } catch { return false; }
};

export function parseRange(from, to, what = 'The period') {
  if (!realDate(from)) throw badRequest(`${what} needs a real start date (YYYY-MM-DD).`);
  if (!realDate(to)) throw badRequest(`${what} needs a real end date (YYYY-MM-DD).`);
  if (from > to) throw badRequest(`${what} starts after it ends.`);
  if (dayCount({ from, to }) > MAX_RANGE_DAYS) throw badRequest(`${what} is longer than three years.`);
  return { from, to };
}

const isMonthEnd = (d) => Number(d.slice(8, 10)) === daysInMonth(monthOf(d));
const yearOf = (d) => Number(d.slice(0, 4));

// The same calendar day `months` months away. A day past the end of the
// target month stops at its last day, and a month's last day stays a month's
// last day: Feb 29 2028 a year back is Feb 28 2027, and Apr 30 a month back is
// Mar 31 (all of March, as all of April was asked for).
export function shiftDate(d, months) {
  const ym = shiftMonth(monthOf(d), months);
  const dim = daysInMonth(ym);
  const day = isMonthEnd(d) ? dim : Math.min(Number(d.slice(8, 10)), dim);
  return `${ym}-${pad(day)}`;
}

/**
 * The stretch before `range` that it is fairly measured against.
 *
 *   * Within one month, from its 1st: the same days of the month before, by
 *     the rules above (comparableRange): the 1st–15th of November against the
 *     1st–15th of October, a whole month against a whole month.
 *   * From January 1st, within one year: the same days of the year before.
 *   * Whole months (the 1st of one to the last day of another): as many whole
 *     months, just before.
 *   * Anything else: as many days, just before.
 */
export function previousPeriod({ from, to }) {
  const startsMonth = from.slice(8, 10) === '01';
  if (startsMonth && monthOf(from) === monthOf(to)) {
    const r = comparableRange(to, shiftMonth(monthOf(from), -1));
    return { from: r.from, to: r.to, sameDays: true };
  }
  if (from.slice(5) === '01-01' && yearOf(from) === yearOf(to)) {
    return { from: `${yearOf(from) - 1}-01-01`, to: shiftDate(to, -12), sameDays: true };
  }
  if (startsMonth && isMonthEnd(to)) {
    const months = (yearOf(to) - yearOf(from)) * 12 + Number(to.slice(5, 7)) - Number(from.slice(5, 7)) + 1;
    return { from: monthStart(shiftMonth(monthOf(from), -months)), to: monthEnd(shiftMonth(monthOf(from), -1)), sameDays: false };
  }
  const n = dayCount({ from, to });
  return { from: addDays(from, -n), to: addDays(from, -1), sameDays: false };
}

// The same dates a year earlier.
export const yearBefore = ({ from, to }) => ({ from: shiftDate(from, -12), to: shiftDate(to, -12), sameDays: true });
