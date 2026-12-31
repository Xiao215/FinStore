import db, { setSetting } from './db.js';
import { ensurePrices, loadPriceSeries, priceOn } from './prices.js';
import { today as localToday, addDays, daysBetween } from './analytics.js';
import { rateOn } from './fx.js';
import { postingShifts } from './posting.js';

// A price is in its security's own currency; an account's value is in the
// account's. A US fund held in a Canadian account is converted at the day's
// rate — with no rate for that day the day can't be priced honestly.
function inAccountCurrency() {
  const secCur = new Map(db.prepare('SELECT id, currency FROM securities').all().map((r) => [r.id, r.currency]));
  return (secId, acctCurrency, date) => {
    const from = secCur.get(secId);
    if (!from || !acctCurrency || from === acctCurrency) return 1;
    return rateOn(from, acctCurrency, date)?.rate ?? null;
  };
}

// Rebuild what each investment account was worth on days before FinStore existed.
//
// Method: today's share counts are known from /investments/holdings. Per-day unit
// DELTAS are derived from the transaction log; subtracting them all gives the share
// map at the start, and replaying forward — applying each day's deltas ON that day —
// values every date. Estimates are tagged source='reconstructed', regenerated from
// scratch on every run, and never overwrite an observed snapshot.
//
// Transaction semantics learned from real data (do not "simplify" these):
// - Only type buy/sell/transfer/fee rows carry real unit quantities. type='cash'
//   rows (contributions, deposits, dividends) mirror the AMOUNT sign in their qty
//   field — e.g. a 401(k) contribution shows qty -385.38 on the cash security for
//   money coming IN. Including them creates phantom cash positions.
// - 401(k) recordkeepers report each contribution's fund purchase as a same-day
//   ± transfer pair on the same security ("Source to Source/Fund to Fund") that
//   nets to zero, even though units really did increase. The positive leg is the
//   purchase (qty × price == contribution amount); the negative leg is source
//   bookkeeping. Drop negative legs that have an exact same-day |qty| twin.
// - Some stock-plan custodians report grant bookkeeping as type='transfer'
//   "Distribution" rows: one per grant every month, adding up to many times the
//   shares actually released. Walking those back from today's holding puts the
//   account at a large negative share count — a negative net worth on the
//   chart. The tell is general, not institution-specific: a log that implies
//   a materially NEGATIVE starting position is not describing real share
//   movement. For such a security the transfers are distrusted and only
//   buys/sells/fees replayed; if even those can't be reconciled, its deltas are
//   ignored altogether. "Materially" matters: real logs drift a little — a
//   brokerage's fractional-share rounding (under one share) or a 401(k)'s
//   source/fund pairs (a few percent of the position) — and replaying them is
//   still far closer to the truth than discarding them. Only a shortfall beyond
//   a quarter of the position (and more than a share) counts; a stock plan's
//   grant bookkeeping misses by many times the position.

// Prepared per call — module-scope statements would pin the pre-switchDb connection
const insertSnap = { run: (...a) => db.prepare(
  `INSERT INTO balance_snapshots (account_id, date, balance, source) VALUES (?, ?, ?, 'reconstructed')
   ON CONFLICT(account_id, date) DO NOTHING`
).run(...a) };

// The cash sweep a holdings feed leaves out. Fidelity lists the stocks and
// funds but not the money market fund (SPAXX) that cash sits in, while the log
// records every sweep in and out of it. Walked back from nothing, those sweeps
// implied a negative cash position, so the fund's whole history was set aside
// — and a deposit raised the value only on the day it was invested, days
// after it counted as money in: a $10,000 deposit read as a $9,800 loss, then
// a $9,700 gain. The sweep rows themselves can't stand in for the cash either:
// they post a business day after the trades they pay for (settlement), which
// counted a purchase's shares and the cash that paid for them together for a
// day, and they leave out interest and dividends paid as cash rows.
//
// So the cash is rebuilt from what moves it, on the day the log dates it:
// deposits and withdrawals, buys and sells, income and fees (Plaid's amounts
// are cash out positive). It is replayed forward from nothing, and the
// account's readings set its level (anchorToReadings). Only when the log names
// exactly one $1 fund the feed doesn't list, and the balance holds cash beyond
// the listed holdings — otherwise the fund is the feed's to report.
const CASH_TYPES = ['cash', 'money market'];
function sweepOf(accountId) {
  const rows = db.prepare('SELECT security_id, value, currency FROM holdings WHERE account_id = ?').all(accountId);
  if (!rows.length) return null; // no holdings feed: nothing to measure the balance against
  const held = new Set(rows.map((h) => h.security_id));
  const sweeps = db.prepare(`
    SELECT DISTINCT it.security_id FROM investment_transactions it JOIN securities s ON s.id = it.security_id
    WHERE it.account_id = ? AND lower(s.type) IN (${CASH_TYPES.map(() => '?').join(',')}) AND it.type IN ('buy', 'sell')`)
    .all(accountId, ...CASH_TYPES).map((r) => r.security_id).filter((id) => !held.has(id));
  if (sweeps.length !== 1) return null;
  const acct = db.prepare('SELECT balance_current, currency FROM accounts WHERE id = ?').get(accountId);
  const balance = acct?.balance_current;
  let heldValue = 0;
  for (const h of rows) {
    if (h.currency && acct?.currency && h.currency !== acct.currency) {
      const fx = rateOn(h.currency, acct.currency)?.rate;
      if (!fx) return null; // can't compare mixed currencies without an FX rate
      heldValue += (h.value || 0) * fx;
    } else {
      heldValue += h.value || 0;
    }
  }
  const cash = (balance ?? 0) - heldValue;
  return cash > 0.005 ? sweeps[0] : null;
}

// The sweep's day-by-day change, as unit rows of a $1 fund.
function cashLedger(accountId, sweep) {
  const rows = db.prepare(`
    SELECT date, amount, type, subtype FROM investment_transactions
    WHERE account_id = ? AND amount IS NOT NULL AND amount != 0 AND (
      (type IN ('buy', 'sell') AND (security_id IS NULL OR security_id != ?))
      OR type IN ('cash', 'fee')
      OR (type = 'transfer' AND (security_id IS NULL OR security_id = ? OR security_id LIKE 'CUR:%')))
    ORDER BY date`).all(accountId, sweep, sweep);
  // Deposits and withdrawals arrive when the balance shows them, the day the
  // money-in line counts them (posting.js), so the two step together.
  const transfer = (r) => r.type === 'cash' && /deposit|contribution|withdrawal/i.test(r.subtype || '');
  const shifts = postingShifts(accountId, rows.filter(transfer).map((r) => ({ date: r.date, amount: -r.amount })));
  return rows.map((r) => ({
    date: transfer(r) && shifts.has(r.date) ? shifts.get(r.date) : r.date,
    security_id: sweep, quantity: -r.amount, type: 'cash',
  }));
}

/** What the account holds today, by security: the holdings feed, plus the cash sweep it leaves out. */
export function currentPositions(accountId) {
  const current = new Map(db.prepare('SELECT security_id, quantity FROM holdings WHERE account_id = ?').all(accountId)
    .map((h) => [h.security_id, h.quantity]));
  const sweep = sweepOf(accountId);
  if (sweep) current.set(sweep, cashLedger(accountId, sweep).reduce((t, r) => t + r.quantity, 0));
  return current;
}

// Unit deltas by date, after dropping what the log can't be trusted on (see the
// rules above). `current` is today's share map; `distrusted` names the securities
// whose transfers, or whole history, had to be set aside.
export function unitDeltasByDate(accountId, current = new Map()) {
  const rows = db.prepare(`
    SELECT date, security_id, quantity, type FROM investment_transactions
    WHERE account_id = ? AND security_id IS NOT NULL AND quantity IS NOT NULL AND quantity != 0
      AND type IN ('buy', 'sell', 'transfer', 'fee')
    ORDER BY date`).all(accountId);
  const sweep = sweepOf(accountId);
  if (sweep) {
    const others = rows.filter((r) => r.security_id !== sweep);
    rows.length = 0;
    rows.push(...[...others, ...cashLedger(accountId, sweep)].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)));
  }

  // Drop the negative twin of exactly-paired same-day transfers (401k source moves)
  const kept = [];
  const used = new Set();
  const pairedPositive = new Set();
  for (let i = 0; i < rows.length; i++) {
    const t = rows[i];
    if (used.has(i)) continue;
    if (t.type === 'transfer' && t.quantity < 0) {
      const twin = rows.findIndex((o, j) => !used.has(j) && !pairedPositive.has(j) && j !== i
        && o.type === 'transfer' && o.date === t.date && o.security_id === t.security_id
        && Math.abs(o.quantity + t.quantity) < 1e-9 && o.quantity > 0);
      if (twin !== -1) { used.add(i); pairedPositive.add(twin); continue; } // negative leg of a pair — bookkeeping noise
    }
    kept.push(t);
  }

  // Reconcile against today's holdings, one security at a time.
  const implied = (rowsFor, sec) => (current.get(sec) || 0) - rowsFor.reduce((s, t) => s + t.quantity, 0);
  const contradicts = (start, sec) => start < -Math.max(1, 0.25 * Math.abs(current.get(sec) || 0));
  const distrusted = [];
  let trusted = kept;
  for (const sec of new Set(kept.map((t) => t.security_id))) {
    const all = trusted.filter((t) => t.security_id === sec);
    if (!contradicts(implied(all, sec), sec)) continue;
    const withoutTransfers = all.filter((t) => t.type !== 'transfer');
    if (!contradicts(implied(withoutTransfers, sec), sec)) {
      trusted = trusted.filter((t) => t.security_id !== sec || t.type !== 'transfer');
      distrusted.push({ security_id: sec, dropped: 'transfers', rows: all.length - withoutTransfers.length });
    } else {
      trusted = trusted.filter((t) => t.security_id !== sec);
      distrusted.push({ security_id: sec, dropped: 'all', rows: all.length });
    }
  }

  const byDate = new Map(); // date -> Map(security_id -> qty delta)
  for (const t of trusted) {
    if (!byDate.has(t.date)) byDate.set(t.date, new Map());
    const m = byDate.get(t.date);
    m.set(t.security_id, (m.get(t.security_id) || 0) + t.quantity);
  }
  return { byDate, distrusted };
}

// Per-security daily value series for one account — same walk as the account-level
// reconstruction, but keeping each holding separate. Powers "how is each stock doing".
export function perSecuritySeries(accountId) {
  const series = loadPriceSeries();
  const fxFor = inAccountCurrency();
  const acctCurrency = db.prepare('SELECT currency FROM accounts WHERE id = ?').get(accountId)?.currency;
  const current = currentPositions(accountId);
  const { byDate: deltas } = unitDeltasByDate(accountId, current);
  if (!deltas.size && !current.size) return [];

  const qty = new Map(current);
  for (const m of deltas.values()) {
    for (const [sec, d] of m) qty.set(sec, (qty.get(sec) || 0) - d);
  }
  const today = localToday();
  const startDate = deltas.size ? [...deltas.keys()].sort()[0] : today;

  const names = new Map(db.prepare(`
    SELECT id, COALESCE(ticker, name) AS label FROM securities`).all().map((r) => [r.id, r.label]));
  const out = new Map(); // security_id -> [{date, value}]

  for (let date = startDate; date <= today; date = addDays(date, 1)) {
    const m = deltas.get(date);
    if (m) for (const [sec, d] of m) qty.set(sec, (qty.get(sec) || 0) + d);
    for (const [secId, q] of qty) {
      if (Math.abs(q) < 1e-9) continue;
      const p = priceOn(series.get(secId), date);
      const fx = fxFor(secId, acctCurrency, date);
      if (p == null || fx == null) continue;
      if (!out.has(secId)) out.set(secId, []);
      out.get(secId).push({ date, value: Math.round(q * p * fx * 100) / 100 });
    }
  }
  return [...out.entries()].map(([secId, pts]) => ({
    name: names.get(secId) || secId,
    series: pts,
  })).sort((a, b) => (b.series[b.series.length - 1]?.value || 0) - (a.series[a.series.length - 1]?.value || 0));
}

// A rebuild that started from about nothing (residual under 100) is an
// account opened inside the transaction window: it held nothing the day
// before its first reading. series.js bornInWindow reads it back from
// recon_meta; it lives here so series.js stays outside every import cycle.
export const startedFromNothing = (m) => !!m && Number.isFinite(Number(m.residual)) && Math.abs(m.residual) < 100;

/**
 * The walk's values, moved onto the account's real readings.
 *
 * The walk starts from today's holdings, so anything the log leaves out — a
 * vest the custodian never sent as a transaction, a deposit a feed dropped —
 * shifts every estimated day by the same amount, while the days a sync read
 * the balance sit at the true level. Interleaved, the two drew a sawtooth: a
 * stock plan read at $28k on synced days and $37k on the days between, and
 * every jump counted as market gain or loss.
 *
 * So each estimate keeps the walk's day-to-day movement (prices, and the
 * transactions it does know about) but takes its level from the readings: the
 * gap between walk and reading is measured at every reading, carried flat
 * before the first and after the last, and spread evenly across the days
 * between two readings, so the line meets each reading without a step.
 * `walked` maps date → value; `readings` are [{ date, balance }] ascending.
 * `bornOn` is the first day of an account opened inside the log, which held
 * nothing before it: the walk is right there by construction, so the gap is
 * pinned to nothing on that day rather than carried back onto its opening.
 * Returns date → value for every walked date that has no reading.
 */
export function anchorToReadings(walked, readings, { bornOn = null } = {}) {
  const gaps = readings.filter((r) => walked.has(r.date))
    .map((r) => ({ date: r.date, gap: r.balance - walked.get(r.date) }));
  if (bornOn && (!gaps.length || bornOn < gaps[0].date)) gaps.unshift({ date: bornOn, gap: 0 });
  const read = new Set(readings.map((r) => r.date));
  const out = new Map();
  let k = 0; // first gap on or after the date
  for (const [date, value] of [...walked].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (read.has(date)) continue;
    while (k < gaps.length && gaps[k].date < date) k++;
    const before = gaps[k - 1];
    const after = gaps[k];
    let gap = 0;
    if (before && after) {
      const t = daysBetween(before.date, date) / daysBetween(before.date, after.date);
      gap = before.gap + (after.gap - before.gap) * t;
    } else if (before || after) {
      gap = (before || after).gap;
    }
    out.set(date, value + gap);
  }
  return out;
}

export async function reconstructInvestmentHistory() {
  const accounts = db.prepare(`SELECT id, name, currency FROM accounts WHERE type = 'investment'`).all();
  if (!accounts.length) return { accounts: [], written: 0, priceNotes: [] };

  const earliestRow = db.prepare('SELECT MIN(date) AS d FROM investment_transactions').get();
  const earliest = earliestRow?.d;
  if (!earliest) return { accounts: [], written: 0, priceNotes: [], reason: 'no investment transactions synced' };

  const priceNotes = await ensurePrices(earliest);
  const series = loadPriceSeries();
  const fxFor = inAccountCurrency();
  const today = localToday();
  let written = 0;
  const summaries = [];
  const reconMeta = {};

  for (const acct of accounts) {
    const current = currentPositions(acct.id);
    const { byDate: deltas, distrusted } = unitDeltasByDate(acct.id, current);
    if (distrusted.length) console.warn(`[FinStore] ${acct.name}: transactions contradict holdings, set aside`, distrusted);
    if (!deltas.size) {
      db.prepare(`DELETE FROM balance_snapshots WHERE account_id = ? AND source = 'reconstructed'`).run(acct.id);
      summaries.push({ account: acct.name, days: 0, skipped: 'no unit-bearing transactions', distrusted });
      continue;
    }

    // Share map at the start = today's holdings minus every delta since
    const qty = new Map(current);
    for (const m of deltas.values()) {
      for (const [sec, d] of m) qty.set(sec, (qty.get(sec) || 0) - d);
    }

    const startDate = [...deltas.keys()].sort()[0];

    // Residual value at series start = positions the walk can't explain from
    // transactions. ~0 means the account was born inside the window (baseline
    // should count flows from zero); large means pre-existing capital (401k).
    let startResidual = 0;
    for (const [secId, q] of qty) {
      if (Math.abs(q) < 1e-9) continue;
      const p = priceOn(series.get(secId), startDate);
      const fx = fxFor(secId, acct.currency, startDate);
      if (p != null && fx != null) startResidual += q * p * fx;
    }
    reconMeta[acct.id] = { start: startDate, residual: Math.round(startResidual * 100) / 100 };

    const walked = new Map(); // date -> value the walk gives
    for (let date = startDate; date <= today; date = addDays(date, 1)) {
      // Apply the day's transactions at the START of the day: a deposit or buy
      // is part of that day's closing value — this is what keeps the value line
      // and the money-in line jumping on the same day.
      const m = deltas.get(date);
      if (m) for (const [sec, d] of m) qty.set(sec, (qty.get(sec) || 0) + d);

      let value = 0, missing = false;
      for (const [secId, q] of qty) {
        if (Math.abs(q) < 1e-9) continue;
        const p = priceOn(series.get(secId), date);
        const fx = fxFor(secId, acct.currency, date);
        if (p == null || fx == null) { missing = true; break; }
        value += q * p * fx;
      }
      if (missing) continue; // can't honestly price this day — leave it blank
      walked.set(date, value);
    }

    const anchored = anchorToReadings(walked, db.prepare(`
      SELECT date, balance FROM balance_snapshots
      WHERE account_id = ? AND source IN ('observed', 'import') ORDER BY date`).all(acct.id),
    { bornOn: startedFromNothing(reconMeta[acct.id]) ? startDate : null });
    let days = 0;
    // Delete and re-insert atomically so a mid-write failure never leaves an
    // account with its reconstructed history wiped.
    const write = db.transaction(() => {
      db.prepare(`DELETE FROM balance_snapshots WHERE account_id = ? AND source = 'reconstructed'`).run(acct.id);
      for (const [date, value] of anchored) {
        written += insertSnap.run(acct.id, date, Math.round(value * 100) / 100).changes;
        days++;
      }
    });
    write();
    summaries.push({ account: acct.name, days, from: startDate, ...(distrusted.length ? { distrusted } : {}) });
  }

  setSetting('recon_meta', JSON.stringify(reconMeta));
  return { accounts: summaries, written, priceNotes };
}
