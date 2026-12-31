import { accountsFor, isDebtType } from './analytics.js';
import { accountSeries, bornInWindow } from './series.js';

// One account's level, and what its market did, over a period. Home's
// "market" (home.js netWorthChange) and the Investments gain (performance.js
// periodGain) are the same measurement, so both ask here.
//
// An account's level is `value - joined` on its own carry-forward series
// (series.js accountSeries): what it brought when counting started, and
// what it took when counting stopped, are not movement. Its closings are
// judged against every account counted in net worth in its currency, as the
// net-worth total judges them, so a closing whose money landed in chequing is
// money leaving the account (and the withdrawal that moved it cancels it), not
// a departure plus a withdrawal read as a gain.

// bornInWindow lives with the series (series.js), which applies it to the
// total as well; performance.js and routes/investments.js read it from here.
export { bornInWindow };

/** The last point on or before `date`, or null. */
export function atOrBefore(series, date) {
  let best = null;
  for (const p of series) { if (p.date <= date) best = p; else break; }
  return best;
}

const level = (p) => (p ? p.value - (p.joined ?? 0) : 0);

/**
 * Each of `ids` on its own series, with closings judged against the
 * accounts counted in `currency`'s net worth. An account born inside the
 * transaction window starts from its zero day (a point marked `zero`), so it
 * arrives with nothing: its first balance is what the money put in bought.
 */
export function ownSeries(ids, currency) {
  const counted = accountsFor('net_worth', currency);
  const debt = new Set(counted.filter((a) => isDebtType(a.type)).map((a) => a.id));
  return accountSeries(counted.map((a) => a.id), { sign: (id) => (debt.has(id) ? -1 : 1), only: ids });
}

/**
 * One account over (start, end]: its own series (ownSeries) and its external
 * flows (flows.js externalFlows, money in positive).
 *
 * The opening level is the account's last reading on or before `start`, and
 * the market move takes off the flows after THAT reading, not after `start`:
 * with readings months apart, a deposit between the last one and the
 * period's start is inside the change being measured. What is shown as put
 * in is only what crossed the edge inside the period; a deposit before the
 * start is part of where the account opened (`startValue`, the last reading
 * plus what moved in or out since), so opening + put in + gain still add up to
 * the end. An account first read inside the period opens at nothing, and
 * counts the flows after its first reading (which already holds that day's).
 */
export function accountMove(own, flows, start, end) {
  const s0 = atOrBefore(own, start);
  const s1 = atOrBefore(own, end);
  const from = s0 ? s0.date : own[0]?.date;
  const to = s1 ? s1.date : null;
  const after = from == null || to == null ? [] : flows.filter((f) => f.date > from && f.date <= to);
  const net = (fs) => fs.reduce((s, f) => s + f.amount, 0);
  const before = after.filter((f) => f.date <= start);
  const inside = after.filter((f) => f.date > start);
  const contributed = inside.filter((f) => f.amount > 0).reduce((s, f) => s + f.amount, 0);
  const withdrawn = -inside.filter((f) => f.amount < 0).reduce((s, f) => s + f.amount, 0);
  // What it brought when counted (or counted again), and what it took when it
  // closed: counting starting and stopping, neither of them gain.
  const left = (s1?.left ?? 0) - (s0?.left ?? 0);
  const arrived = (s1?.joined ?? 0) - (s0?.joined ?? 0) + left;
  return {
    s0,
    s1,
    // The first real reading of an account that arrived inside the period.
    joinedOn: s0 ? null : (own.find((p) => !p.zero)?.date ?? null),
    startValue: (s0?.value ?? 0) + net(before),
    endValue: s1?.value ?? 0,
    contributed,
    withdrawn,
    arrived,
    left,
    market: level(s1) - level(s0) - net(after),
  };
}
