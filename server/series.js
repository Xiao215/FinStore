import db, { getSetting } from './db.js';
import { addDays, round2, accountsFor, isDebtType } from './analytics.js';
import { externalFlows } from './flows.js';
import { startedFromNothing } from './reconstruct.js';

// Daily series of balances: totals across accounts carried forward, each
// account on its own, and a kind's value over time (net worth, cash, a debt).
//
// Kept apart from analytics.js because a born account's first balance is
// settled against its contributions (flows.js), and flows.js imports
// analytics.js: reading flows from there would make a cycle. Nothing flows.js
// or anything it loads imports this module (a test holds that).

// Balance snapshots are sparse — a row exists only for the days an account was
// actually observed — so any total across accounts has to carry each account's
// last known balance forward. Summing raw rows instead makes an account blink out
// of existence on every day it wasn't synced.
//
// Every point also carries `joined`: the running total of what accounts brought
// with them on the day each was first seen (signed like the total), less what
// accounts took with them when they were closed. An account linked or added
// today steps the total up by its whole balance, and that step is when
// counting began, not money arriving. Closing is the same thing backwards: a
// sync that stops seeing an account, or a disconnect, writes a 0 snapshot with
// source 'closed', and the drop to 0 is when counting stopped, not money lost
// (it usually reappears in whatever account replaced it, which joins). So
// `value - joined` moves only when a balance already being counted moves, and
// differences of it are what changed through activity and markets; trendPerDay
// fits on it. `left` is the departures part of `joined` on its own (the
// running total closed accounts took away, signed like the total), for copy
// that wants to name arrivals and departures separately.
//
// A closing is a departure only when the money left what is being counted.
// A GIC that matures into chequing, or a loan paid off from it, closes with
// its money already landed in a counted account: that is real movement inside
// the total (the two steps cancel), and treating the drop as a departure
// would book the arrival as a gain. So a closing is left alone when the
// account's paired transfers out (pair_id) to counted accounts after its last
// non-zero balance add up to that balance (within 2%), or another counted
// account's figure moved by about the same amount (within 2%, same direction
// in the total) within three days either side of it. Either way the receiving
// account must already have been counted before the closing: a replacement
// that joins with the money brings it as an arrival, so the closing has to
// take it away again. Paired transfers that carried only part of it in leave
// the rest as the departure.
//
// An account rebuilt from its transactions (reconstruct.js) whose rebuild
// started from about nothing (residual under 100) was opened inside the
// transaction window: it held nothing the day before its first reading.
// Brokerages post a first buy a day or so before the contribution that paid
// for it, so read as an ordinary first sighting its first balance would be
// capital already there, and the contribution moving it in would count again.
// Read from recon_meta once per call when `meta` is passed.
export function bornInWindow(accountId, meta = readReconMeta()) {
  return startedFromNothing(meta[accountId]);
}
function readReconMeta() {
  try { return JSON.parse(getSetting('recon_meta') || '{}') || {}; } catch { return {}; }
}

// The snapshots of `loadIds`, and the departure rule judged against the
// accounts in `countedIds`: what carryForwardSeries totals and accountSeries
// splits per account both read their closings through this one place.
//
// An account born in the window (bornInWindow) is read at nothing the day
// before its first reading (a row marked `zero`). Its first balance is booked
// as arriving, and released from `joined` as the contributions that paid for
// it land (flows.js externalFlows): a brokerage posts the first buy a day or
// so before the deposit, so for that day the balance is there and the
// chequing drop is not, and booking it as movement straight away would show
// net worth up by the purchase for a day. Once the deposit lands the balance
// is money that moved in (from a counted account, whose drop is the other
// side, or from outside, which is saving), not an arrival. Whatever no
// contribution ever covers stays an arrival, as for any account first seen.
//
// Only contributions dated up to FUNDING_DAYS after the first reading can pay
// for it (earlier ones too). What is still owed after that is an arrival for
// good, as for any account first seen: a deposit months later, or the next
// one after a first balance a few dollars above its funding, is new money in
// that account, not the first balance landing late.
const FUNDING_DAYS = 7;
function snapshotContext(loadIds, countedIds, sign) {
  const meta = readReconMeta();
  const born = new Set(loadIds.map(Number).filter((id) => bornInWindow(id, meta)));
  const read = db.prepare(`
    SELECT s.account_id, s.date, s.balance, s.source, s.is_valuation, a.closed_at
    FROM balance_snapshots s JOIN accounts a ON a.id = s.account_id
    WHERE s.account_id IN (${loadIds.map(() => '?').join(',')})
    ORDER BY s.date`).all(...loadIds);
  // A born account's zero day: the day before its first reading, at nothing.
  const zeroDays = [];
  const seen = new Set();
  for (const r of read) {
    if (seen.has(r.account_id)) continue;
    seen.add(r.account_id);
    if (born.has(r.account_id)) zeroDays.push({ ...r, date: addDays(r.date, -1), balance: 0, source: null, zero: true });
  }
  const rows = zeroDays.length ? [...zeroDays, ...read].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)) : read;
  // The closing 0 written by sync.js (account no longer returned),
  // relink.js (disconnect) and closing by hand (routes/accounts.js). A 0 on
  // or after closed_at counts too: a closing written before the snapshot
  // carried its source, and a hand-valued account whose own valuation of 0
  // stands on its closing day (step reads that one as the value falling to
  // 0 first, so nothing departs).
  const departs = (r) => r.balance === 0 && !r.zero
    && (r.source === 'closed' || (r.closed_at != null && r.date >= r.closed_at));
  const byDate = new Map();
  const byAcct = new Map();
  for (const r of rows) {
    if (!byDate.has(r.date)) byDate.set(r.date, []);
    byDate.get(r.date).push(r);
    if (!byAcct.has(r.account_id)) byAcct.set(r.account_id, []);
    byAcct.get(r.account_id).push(r);
  }
  // An account's balance at the end of `date`, undefined before it was seen.
  const balanceAt = (id, date) => {
    let b;
    for (const r of byAcct.get(id)) { if (r.date > date) break; b = r.balance; }
    return b;
  };
  const firstSeen = new Map();
  for (const r of rows) if (!firstSeen.has(r.account_id)) firstSeen.set(r.account_id, r.date);
  const counted = new Set(countedIds.map(Number));
  const near = (x, target) => Math.abs(x - target) <= Math.abs(target) * 0.02;
  // How much of the closing account's last balance left what is counted: none
  // when it all landed in a counted account, less what paired transfers
  // carried into one when only part of it did.
  const departing = (id, date, lastBal) => {
    const c = sign(id) * lastBal;
    const from = addDays(date, -4);
    const to = addDays(date, 3);
    // Counted before the closing; an account first seen around it is joining
    // (and brings the money with it), not receiving.
    const wasCounted = (o) => counted.has(o) && firstSeen.has(o) && firstSeen.get(o) < from;
    const lastNonZero = byAcct.get(id).filter((r) => r.date < date && r.balance !== 0).pop()?.date || '';
    const isDebt = sign(id) < 0;
    const paired = db.prepare(`
      SELECT o.account_id AS other, t.amount FROM transactions t
      JOIN transactions o ON o.pair_id = t.pair_id AND o.id <> t.id
      WHERE t.account_id = ? AND t.pair_id IS NOT NULL AND ${isDebt ? 't.amount < 0' : 't.amount > 0'} AND t.date >= ? AND t.date <= ?`)
      .all(id, lastNonZero, to);
    const movedIn = paired.filter((p) => wasCounted(p.other)).reduce((sum, p) => sum + Math.abs(p.amount), 0);
    if (movedIn > 0 && near(movedIn, Math.abs(lastBal))) return 0;
    for (const o of byAcct.keys()) {
      if (o === id || !wasCounted(o)) continue;
      const before = balanceAt(o, from);
      if (before === undefined) continue;
      const delta = sign(o) * (balanceAt(o, to) - before);
      if (near(delta, c)) return 0;
    }
    // Part of an asset's balance moved to a counted account before it closed:
    // that part stayed inside (a card or loan has no outflow to subtract).
    if (sign(id) > 0 && lastBal > 0) return lastBal - Math.min(movedIn, lastBal);
    return lastBal;
  };
  // One snapshot row applied to its account's running state ({ last, gone }):
  // what it brought with it (first seen, or reopened after a closing) and what
  // it took away (a closing), both in the account's own balance.
  const step = (st, r) => {
    let arrived = 0;
    let away = 0;
    if (r.zero) {
      st.last = 0;
      st.opening = true;
      return { arrived, away };
    }
    if (st.opening && !departs(r)) {
      // A born account's first reading: owed to the contributions that pay
      // for it (settle releases it).
      st.opening = false;
      arrived = r.balance;
      st.owed = Math.max(0, r.balance);
      st.fundBy = addDays(r.date, FUNDING_DAYS);
      st.last = r.balance;
      return { arrived, away };
    }
    st.opening = false;
    if (departs(r) && r.is_valuation && r.source !== 'closed') {
      // The person's own valuation of 0 on or after the closing: what it was
      // worth fell to nothing (a car written off, a loan forgiven), and only
      // then did counting stop, with nothing left to take away.
      st.gone = true;
    } else if (departs(r)) {
      // It takes its last balance with it — unless that money landed in an
      // account already counted.
      if (st.last !== undefined && !st.gone && st.last !== 0) away = departing(r.account_id, r.date, st.last);
      st.gone = true;
    } else if (st.last === undefined || st.gone) {
      // First seen, or counted again after a closing.
      arrived = r.balance;
      st.gone = false;
    }
    st.last = r.balance;
    return { arrived, away };
  };
  // How much of a born account's first balance the contributions landed by
  // `date` paid for: released from `joined` (in the account's own balance).
  const funding = new Map();
  const settle = (st, id, date) => {
    if (!st.owed) return 0;
    if (!funding.has(id)) funding.set(id, { i: 0, flows: externalFlows(id).filter((f) => f.amount > 0) });
    const f = funding.get(id);
    let released = 0;
    while (st.owed > 0 && f.i < f.flows.length && f.flows[f.i].date <= date && f.flows[f.i].date <= st.fundBy) {
      const take = Math.min(st.owed, f.flows[f.i].amount - (f.used || 0));
      st.owed -= take;
      released += take;
      f.used = (f.used || 0) + take;
      if (f.used >= f.flows[f.i].amount - 0.005) { f.i++; f.used = 0; }
    }
    // Past the window, what nothing paid for stays an arrival.
    if (date >= st.fundBy) st.owed = 0;
    return released;
  };
  return { byDate, byAcct, firstSeen, born, step, settle };
}

export function carryForwardSeries(accountIds, { sign = () => 1, coverageIgnore = null, complete = true } = {}) {
  if (!accountIds.length) return [];
  const { byDate, firstSeen, born, step, settle } = snapshotContext(accountIds, accountIds, sign);
  // With `complete` (the default), an account whose history starts later than
  // its siblings truncates the total to the day every account is present: a
  // total read as a level is only meaningful once nothing is missing.
  //
  // `coverageIgnore` is for accounts that JOIN rather than were missed. A bank
  // account whose snapshots start in March was always there and simply wasn't
  // being watched, so the total before March is genuinely incomplete. A condo you
  // entered this morning is different in kind: its first date is when you started
  // counting it, and letting that truncate the series would throw away fifteen
  // months of real history.
  //
  // A trend doesn't need either: `joined` takes each account's arrival out of
  // the movement, so `complete: false` keeps the whole history for fitting.
  let coverage = '';
  if (complete) {
    const forCoverage = [...firstSeen.entries()]
      .filter(([id]) => !coverageIgnore?.has(id))
      .map(([, d]) => d)
      .sort();
    coverage = forCoverage.pop() ?? [...firstSeen.values()].sort()[0];
  }

  const state = new Map();
  let joined = 0;
  let left = 0;
  const out = [];
  for (const date of [...byDate.keys()].sort()) {
    for (const r of byDate.get(date)) {
      const s = sign(r.account_id);
      if (!state.has(r.account_id)) state.set(r.account_id, {});
      const { arrived, away } = step(state.get(r.account_id), r);
      joined += s * (arrived - away);
      left += s * away;
    }
    for (const id of born) if (state.has(id)) joined -= sign(id) * settle(state.get(id), id, date);
    if (date < coverage) continue;
    let total = 0;
    for (const [id, st] of state) total += sign(id) * st.last;
    out.push({ date, value: round2(total), joined: round2(joined), left: round2(left) });
  }
  return out;
}

/**
 * Each account in `only` on its own: its balance on every day it was read,
 * with `joined` and `left` as carryForwardSeries keeps them, in the account's
 * own balance (not signed into a total). Closings are judged against the
 * accounts in `countedIds`, exactly as their total judges them, so money that
 * left this account and landed in a counted one is movement out of it, not a
 * departure. Returns a Map of id to series.
 */
export function accountSeries(countedIds, { sign = () => 1, only = countedIds } = {}) {
  const ids = only.map(Number);
  const out = new Map(ids.map((id) => [id, []]));
  if (!ids.length) return out;
  const { byAcct, step, settle } = snapshotContext([...new Set([...countedIds.map(Number), ...ids])], countedIds, sign);
  for (const id of ids) {
    const st = {};
    let joined = 0;
    let left = 0;
    for (const r of byAcct.get(id) || []) {
      const { arrived, away } = step(st, r);
      joined += arrived - away - settle(st, id, r.date);
      left += away;
      const p = { date: r.date, value: round2(r.balance), joined: round2(joined), left: round2(left) };
      if (r.zero) p.zero = true;
      out.get(id).push(p);
    }
  }
  return out;
}

// Daily history of the same figure. `complete: false` keeps history from
// before a later account was first seen — what a trend wants, since `joined`
// already takes that account's arrival out of the movement.
export function valueSeries(kind, currency, accountId = null, { complete = true } = {}) {
  const accts = accountsFor(kind, currency, accountId);
  const debt = new Set(accts.filter((a) => isDebtType(a.type)).map((a) => a.id));
  const sign = kind === 'net_worth' ? (id) => (debt.has(id) ? -1 : 1) : () => 1;
  // A hand-valued account and one born in the window both start when counting
  // did: the total before them is not missing anything.
  const meta = readReconMeta();
  const coverageIgnore = new Set(accts.filter((a) => a.is_manual || bornInWindow(a.id, meta)).map((a) => a.id));
  return carryForwardSeries(accts.map((a) => a.id), { sign, coverageIgnore, complete });
}
