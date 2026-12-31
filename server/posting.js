import db from './db.js';
import { addDays } from './analytics.js';

// When money moving in or out of an investment account reaches its balance.
//
// A brokerage dates a transfer the day it is booked, but the balance a sync
// reads often shows it a day or two later, once it settles: Fidelity booked a
// $10,000 deposit on August 20, read $47,795 on the 21st and $57,526 on the
// 22nd. Counted as money in on the 20th, the two days between read as a $10,000
// market loss and then a $10,000 market gain. Every figure that takes money in
// away from a change in value (flows.js externalFlows) and the rebuilt cash
// (reconstruct.js) read the day from here, so they agree with the readings.
//
// The rule asks the readings, and moves a transfer only on their evidence: the
// first reading on or after the booked day does not show it (it moved the
// balance by under a third of the amount since the reading before), and a
// later one within LAG_DAYS does (it moved by at least LANDS of it, in the same
// direction). Then the transfer is dated by that reading. With no reading in
// the window, or readings that don't say so plainly, the booked day stands.

const LAG_DAYS = 5;
const LANDS = 0.6;
const MISSING = 1 / 3;
const MIN_AMOUNT = 100;

function readingsOf(accountId) {
  return db.prepare(`SELECT date, balance FROM balance_snapshots
    WHERE account_id = ? AND source IN ('observed', 'import') ORDER BY date`).all(accountId);
}

/**
 * Booked day → the day the balance shows it, for the days whose transfers
 * moved. `moves` are [{ date, amount }], money in positive; transfers booked on
 * the same day move together.
 */
export function postingShifts(accountId, moves, readings = readingsOf(accountId)) {
  const byDay = new Map();
  for (const m of moves) byDay.set(m.date, (byDay.get(m.date) || 0) + m.amount);
  const shifts = new Map();
  if (readings.length < 2) return shifts;
  // Track remaining unattributed balance delta per reading index so two
  // sequential delayed transfers cannot both claim the same day's jump.
  const remaining = readings.map((r, k) => (k > 0 ? r.balance - readings[k - 1].balance : 0));
  for (const [day, amount] of [...byDay.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    if (Math.abs(amount) < MIN_AMOUNT) continue;
    const last = addDays(day, LAG_DAYS);
    let i = readings.findIndex((r) => r.date >= day);
    if (i <= 0 || readings[i].date > last) continue; // nothing before it to measure from, or no reading in the window
    if (Math.abs(remaining[i]) >= MISSING * Math.abs(amount)) continue; // the first reading already shows something: as booked
    for (i += 1; i < readings.length && readings[i].date <= last; i++) {
      const d = remaining[i];
      if (Math.sign(d) === Math.sign(amount) && Math.abs(d) >= LANDS * Math.abs(amount)) {
        shifts.set(day, readings[i].date);
        remaining[i] -= amount;
        break;
      }
      if (Math.abs(d) >= MISSING * Math.abs(amount)) break; // something else moved it: don't guess
    }
  }
  return shifts;
}
