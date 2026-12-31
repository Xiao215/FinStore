import db from './db.js';
import { badRequest, notFound } from './errors.js';
import { addDays, isIsoDate, round2, today as localToday, primaryCurrency } from './analytics.js';
import {
  CADENCE_KEYS, cadenceByKey, scheduleFor, nextOccurrence, nextAfterCharge, monthlyFor, merchantKey,
  buildStream, collapseSameDay, groupKey, detectStreams, onRhythm,
} from './recurring.js';

// Bills the person has ruled on (migration 4, table `bills`).
//
// The detector in recurring.js is a guess, and a guess about money people plan
// around has to be correctable — once. A ruling is stored by what the stream
// IS (merchant key, direction, currency and amount), never by transaction ids,
// so it survives every sync: rows re-keyed from pending to posted, a feed row
// replacing an imported one, rules re-run.
//
//   confirmed  "this repeats": the stream is kept even when the detector would
//              drop it (a skipped charge, a short history), rebuilt from the
//              ledger rows that match it and the cadence the person accepted
//   rejected   "this doesn't": the stream is dropped from streams, upcoming
//              bills and the forecast, in every view
//   manual     added by hand: name, amount, cadence, a due date and optionally
//              the account it is paid from
//
// Applied by recurring.js detectStreams (billOverlay), which only reads;
// refreshRulings keeps each ruling's amount, key and name in step with its
// stream after the ledger changes (called from rules.js applyAllRules). The
// routes are in routes/plan.js.

const SCOPES = ['spend', 'cash'];
const DIRECTIONS = ['out', 'in'];

const rows = () => db.prepare('SELECT * FROM bills ORDER BY id').all();

// Does a ruling still describe this stream? Same merchant key, direction and
// currency always; then, by what the ruling says:
//
//   confirmed  "this repeats" follows the stream through price changes: its
//              amount sits inside the band the stream's charges span (with
//              the band's own slack), or within a third of what the stream
//              charges now. The stored amount is refreshed after every sync
//              and import (refreshRulings), so a series of rises is followed
//              one at a time, however far it goes in total.
//   rejected   "this doesn't" is about the charges it was made on, not the
//              merchant: the same cadence or one next to it (the detector
//              can re-fit every two weeks as twice a month, and so on), and an
//              amount inside the stream's range give or take a tenth.
//              Rejecting a $12.99 habit must not hide a $14.99 subscription
//              that starts later at the same place, nor a monthly ruling a
//              quarterly charge.
//
// A variable stream (a card autopay, payroll) is the merchant whatever the
// amount, for either ruling.
function amountMatches(b, s) {
  if (b.variable || s.elastic || b.amount == null) return true;
  if (b.status === 'rejected') return b.amount >= s.minAmount * 0.9 && b.amount <= s.maxAmount * 1.1;
  return (b.amount >= s.minAmount * 0.75 && b.amount <= s.maxAmount * 1.33)
    || Math.abs(b.amount - s.amount) <= s.amount / 3;
}

// Cadences the detector can confuse from one fit to the next: their gap
// ranges overlap.
const ADJACENT = new Set(['weekly|biweekly', 'biweekly|semimonthly', 'semimonthly|monthly']);
export const adjacentCadence = (a, b) => a === b || ADJACENT.has(`${a}|${b}`) || ADJACENT.has(`${b}|${a}`);

function candidate(b, s) {
  if (b.status === 'manual') return false;
  if (b.merchant_key !== s.merchantKey || b.direction !== s.direction || b.currency !== s.currency) return false;
  if (b.status === 'rejected' && b.cadence && !adjacentCadence(b.cadence, s.cadence)) return false;
  return amountMatches(b, s);
}

// A detected stream that is plausibly the one a confirmed ruling was made on:
// the same merchant group and cadence, and an amount the ruling would follow.
const sameAsRuling = (b, s) => b.merchant_key === s.merchantKey && b.direction === s.direction
  && b.currency === s.currency && (!b.cadence || b.cadence === s.cadence) && amountMatches(b, s);

// Every ruling to at most one stream and every stream to at most one ruling,
// closest amount first (relative, so a $10 and a $1,000 stream are judged
// alike), then the stream key the ruling was made on, then the latest ruling.
// Two plans at one merchant with a ruling each keep their own ruling.
function assignRulings(bills, streams, groups) {
  const pairs = [];
  for (const s of streams) {
    for (const b of bills) {
      if (!candidate(b, s)) continue;
      const d = b.variable || s.elastic || b.amount == null ? 0 : Math.abs(b.amount - s.amount) / Math.max(s.amount, 0.01);
      pairs.push({ s, b, d, same: b.stream_key === s.key ? 0 : 1 });
    }
  }
  pairs.sort((x, y) => x.d - y.d || x.same - y.same || y.b.id - x.b.id);
  const byStream = new Map();
  const usedBills = new Set();
  for (const p of pairs) {
    if (byStream.has(p.s) || usedBills.has(p.b.id)) continue;
    byStream.set(p.s, p.b);
    usedBills.add(p.b.id);
  }
  // A confirmed ruling whose price moved further than any of that can follow
  // (nobody opened the app through a big rise) still names its stream when
  // the merchant has exactly one stream on its cadence left unruled, and the
  // charges at the ruling's price stopped before that stream's began: the
  // same thing at a new price, not a second plan running beside it.
  for (const b of bills) {
    if (b.status !== 'confirmed' || usedBills.has(b.id) || b.amount == null) continue;
    const free = streams.filter((s) => !byStream.has(s) && b.merchant_key === s.merchantKey && b.direction === s.direction
      && b.currency === s.currency && (!b.cadence || b.cadence === s.cadence));
    if (free.length !== 1) continue;
    const old = (groups?.get(groupKey(b.direction, b.currency, b.merchant_key)) || [])
      .filter((r) => Math.abs(Math.abs(r.amount) - b.amount) <= Math.max(0.01, b.amount * 0.02))
      .reduce((m, r) => (r.date > m ? r.date : m), '');
    if (old && old < free[0].firstDate) { byStream.set(free[0], b); usedBills.add(b.id); }
  }
  return byStream;
}

/**
 * A ruling remembers what its stream looks like now, so the next price change
 * is measured from there: amount, key and name, from the stream it matches
 * today in the scope it was made in. Run after the ledger changes (rules.js
 * applyAllRules: every sync, import and edit), never while reading — reading
 * streams writes nothing. Writes only what moved; a second run writes nothing.
 * @returns {number} rulings updated
 */
export function refreshRulings({ asOf = localToday() } = {}) {
  const ruled = rows().filter((b) => b.status !== 'manual');
  if (!ruled.length) return 0;
  const update = db.prepare(`UPDATE bills SET amount = ?, stream_key = ?, name = ?, updated_at = datetime('now') WHERE id = ?`);
  let n = 0;
  for (const scope of SCOPES) {
    const mine = ruled.filter((b) => b.scope === scope);
    if (!mine.length) continue;
    const streams = detectStreams({ scope, asOf, includeRejected: true });
    for (const b of mine) {
      const s = streams.find((x) => x.billId === b.id);
      if (!s) continue;
      const amount = b.variable || s.elastic ? b.amount : s.amount;
      if (amount === b.amount && s.key === b.stream_key && s.merchant === b.name) continue;
      update.run(amount, s.key, s.merchant, b.id);
      n++;
    }
  }
  return n;
}

// Which views a hand-added bill belongs to. Paid from a spending account (or
// none named): it moves cash, and money out is spending. Paid from a card: the
// card autopay already carries it to the cash forecast, so spending only.
function manualInScope(b, scope) {
  const role = b.account_id
    ? db.prepare(`SELECT COALESCE(role, CASE WHEN type = 'depository' THEN 'spending' END) AS role FROM accounts WHERE id = ?`).get(b.account_id)?.role
    : 'spending';
  if (scope === 'cash') return role === 'spending';
  return b.direction === 'out';
}

// A hand-added bill is due when the person said: on the anchor date's day of
// the month, every `months` months from it. Not fitted like a detected stream —
// one date fitted as if it were a charge reads a bill due on a Monday as one
// rolled from the weekend before it, and moved every later due date earlier.
function manualSchedule(b) {
  const cad = cadenceByKey(b.cadence);
  const d = Number(b.anchor_date.slice(8, 10));
  if (cad.key === 'semimonthly') {
    // Twice a month from one date: that day and the day half a month away. The
    // 15th pairs with the last day (31 is read as month-end), and so does a
    // month-end date: pay "on the 15th and the last day" lands on the 31st, not
    // the 30th.
    const ym = b.anchor_date.slice(0, 7);
    const monthEnd = d === new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).getUTCDate();
    if (d === 15 || monthEnd) return { type: 'months', step: 1, days: [15, 31], base: b.anchor_date };
    const other = d < 15 ? d + 15 : d - 15;
    return { type: 'months', step: 1, days: [Math.min(d, other), Math.max(d, other)], base: b.anchor_date };
  }
  if (cad.months) return { type: 'months', step: cad.months, days: [d], base: b.anchor_date };
  return scheduleFor(cad.key, [b.anchor_date]);
}

function manualStream(b, asOf, scope) {
  const cad = cadenceByKey(b.cadence);
  const schedule = manualSchedule(b);
  const nextDate = b.anchor_date >= asOf ? b.anchor_date : nextOccurrence(schedule, addDays(asOf, -1));
  const ended = !!b.end_date && (!nextDate || nextDate > b.end_date);
  const kind = b.kind || (b.direction === 'in' ? 'income' : 'spend');
  return {
    key: `bill:${b.id}`,
    merchant: b.name,
    rawMerchant: b.name,
    merchantKey: null, // matches no ledger rows: it is the person's word, not a pattern
    currency: b.currency,
    direction: b.direction,
    category: b.category,
    kind,
    accountId: b.account_id,
    cadence: cad.key,
    cadenceLabel: cad.label,
    cadenceDays: round2(cad.days),
    n: 0,
    amount: b.amount,
    lastAmount: b.amount,
    minAmount: b.amount,
    maxAmount: b.amount,
    variable: false,
    elastic: false,
    firstDate: null,
    lastDate: null,
    nextDate: ended ? null : nextDate,
    late: false,
    daysSinceLast: null,
    status: ended ? 'ended' : 'active',
    priceChange: null,
    monthly: monthlyFor(b.amount, cad.key),
    salary: b.direction === 'in' && kind === 'income' && ['weekly', 'biweekly', 'semimonthly', 'monthly'].includes(cad.key),
    incomeType: b.direction === 'in' ? 'other' : null,
    schedule,
    anchorDays: schedule.type === 'months' ? schedule.days : null,
    endDate: b.end_date,
    skipped: 0,
    extra: 0,
    scope,
    source: 'manual',
    confirmed: true,
    billId: b.id,
    note: b.note,
    avg_amount: b.amount,
    last_date: null,
  };
}

// A confirmed stream the detector no longer finds: rebuilt from the ledger rows
// that match it, on the cadence the person accepted. A confirmation is not a
// promise forever — a charge missing for two and a half cycles has ended.
function confirmedStream(b, groups, asOf, scope, keys) {
  const txs = (groups.get(groupKey(b.direction, b.currency, b.merchant_key)) || [])
    .filter((r) => b.variable || b.amount == null
      || (Math.abs(r.amount) >= b.amount * 0.75 && Math.abs(r.amount) <= b.amount * 1.33));
  if (!txs.length) return null;
  // Only the charges on the accepted rhythm: day passes at the membership's
  // price are what made the detector drop it, and must not set its schedule.
  const all = collapseSameDay(txs);
  const on = b.anchor_date ? all.filter((e) => onRhythm(e.date, b.cadence, b.anchor_date)) : all;
  const events = on.length ? on : all;
  // Keys stay unique: a stored key some detected stream now carries gets the
  // ruling's id.
  let key = b.stream_key || groupKey(b.direction, b.currency, b.merchant_key);
  if (keys.has(key)) key = `${key}|bill${b.id}`;
  const s = buildStream({
    key, dir: b.direction, currency: b.currency, mkey: b.merchant_key, events, cadenceKey: b.cadence,
    asOf, scope, elastic: !!b.variable, kind: b.kind,
  });
  const cad = cadenceByKey(b.cadence);
  s.status = s.daysSinceLast > cad.days * 2.5 + 7 ? 'ended' : 'active';
  s.nextDate = s.status === 'active' ? nextAfterCharge(s.schedule, cad.key, s.lastDate) : null;
  s.late = !!s.nextDate && s.nextDate < asOf;
  // The name is the ledger's current label (a display-name rename included),
  // as on a detected stream; the ruling's stored name is only what it was.
  return { ...s, source: 'confirmed', confirmed: true, billId: b.id };
}

// A hand-added bill that is a stream FinStore already sees: the same
// direction and currency, the same cadence, an amount within 15%, and the
// bill's name, keyed like a merchant, naming the stream: every word of one in
// the other, against the stream's merchant key or its displayed name ("Rent"
// and LANDLORD RENT; "Netflix" and NETFLIX.COM). The forecast then counts it
// once (upcoming() skips the detected copy, so the person's due date wins),
// and the Bills page says so.
const words = (x) => merchantKey(x || '').split(' ').filter((w) => w.length >= 3);
export const namesMatch = (a, b) => names(a, b);
const names = (a, b) => {
  const x = words(a); const y = words(b);
  if (!x.length || !y.length) return false;
  return x.every((w) => y.includes(w)) || y.every((w) => x.includes(w));
};
export function duplicateOf(b, streams) {
  if (!words(b.name).length) return null;
  return streams.find((s) => s.source !== 'manual' && !s.rejected && s.status === 'active'
    && s.direction === b.direction && s.currency === b.currency && s.cadence === b.cadence
    && (names(b.name, s.merchantKey) || names(b.name, s.merchant))
    && Math.abs(s.amount - b.amount) <= Math.max(1, s.amount * 0.15)) || null;
}

/**
 * Apply the person's rulings to detected streams (called by detectStreams).
 * `groups` holds the ledger rows of this scope by merchant group, so a
 * confirmed stream is rebuilt only in a view whose ledger contains it.
 */
export function billOverlay(streams, { scope, asOf, groups, includeRejected = false }) {
  const bills = rows();
  if (!bills.length) return streams;
  const out = [];
  const used = new Set();
  const ruled = assignRulings(bills.filter((b) => b.status !== 'manual'), streams, groups);
  for (const s of streams) {
    const b = ruled.get(s);
    if (!b) { out.push(s); continue; }
    used.add(b.id);
    if (b.status === 'rejected') {
      if (includeRejected) out.push({ ...s, rejected: true, source: 'rejected', billId: b.id });
      continue;
    }
    // The stream's own label wins: a rename in the ledger shows here too.
    out.push({ ...s, source: 'confirmed', confirmed: true, billId: b.id });
  }
  // A confirmed ruling that matched no stream is rebuilt from the ledger —
  // unless the detector produced a stream that is plausibly the same one
  // (same cadence, an amount the ruling would follow) and another ruling
  // holds it: a second, ended copy of a stream whose price moved used to
  // appear beside the real one that way. A different stream at the same
  // merchant (the $10 locker fee beside the $45 membership) is no reason to
  // drop the ruling.
  const keys = new Set(streams.map((s) => s.key));
  const manual = [];
  for (const b of bills) {
    if (used.has(b.id)) continue;
    if (b.status === 'confirmed' && b.cadence && cadenceByKey(b.cadence)) {
      if (streams.some((s) => sameAsRuling(b, s))) continue;
      const s = confirmedStream(b, groups, asOf, scope, keys);
      if (s) { keys.add(s.key); out.push(s); }
    } else if (b.status === 'manual' && manualInScope(b, scope)) {
      manual.push(manualStream(b, asOf, scope));
    }
  }
  for (const m of manual) {
    const dup = duplicateOf({ name: m.merchant, direction: m.direction, currency: m.currency, cadence: m.cadence, amount: m.amount }, out);
    if (dup) {
      m.duplicateOf = { key: dup.key, merchant: dup.merchant };
      dup.coveredBy = m.billId;
    }
    out.push(m);
  }
  return out;
}

// ---------- validation ----------
const fail = (msg) => { throw badRequest(msg); };
const CONTROL = /[\u0000-\u001f\u007f]/;

function onlyKeys(body, allowed) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('Expected a JSON object.');
  for (const k of Object.keys(body)) if (!allowed.includes(k)) fail(`Unknown field: ${String(k).slice(0, 40)}`);
}
function text(v, name, { max, required = false } = {}) {
  if (v == null || v === '') {
    if (required) fail(`${name} is required.`);
    return null;
  }
  if (typeof v !== 'string') fail(`${name} must be text.`);
  const s = v.trim();
  if (required && !s) fail(`${name} is required.`);
  if (s.length > max) fail(`${name} must be at most ${max} characters.`);
  if (CONTROL.test(s)) fail(`${name} has characters that aren't allowed.`);
  return s || null;
}
// Stored to the cent, so checked to the cent: 0.001 would pass "more than 0"
// and be stored as 0.
function money(v, name) {
  if (typeof v !== 'number' || !Number.isFinite(v)) fail(`${name} must be a number.`);
  const c = round2(v);
  if (c < 0.01 || c > 10_000_000) fail(`${name} must be at least 0.01 and at most 10,000,000.`);
  return c;
}
function oneOf(v, name, list) {
  if (!list.includes(v)) fail(`${name} must be one of: ${list.join(', ')}.`);
  return v;
}
function date(v, name, { min, max }) {
  if (typeof v !== 'string' || !isIsoDate(v)) fail(`${name} must be a real date (YYYY-MM-DD).`);
  if (v < min || v > max) fail(`${name} must be between ${min} and ${max}.`);
  return v;
}
export function parseId(v) {
  const s = String(v ?? '');
  if (!/^[1-9]\d{0,9}$/.test(s) || Number(s) > 2 ** 31 - 1) fail('Not a valid id.');
  return Number(s);
}

const MANUAL_FIELDS = ['name', 'amount', 'direction', 'currency', 'cadence', 'nextDate', 'endDate', 'accountId', 'category', 'note'];

// Every field of a hand-added bill, checked; `cur` is the stored bill when
// editing (fields left out keep their value).
function manualFields(body, cur = null) {
  onlyKeys(body, MANUAL_FIELDS);
  const has = (k) => Object.prototype.hasOwnProperty.call(body, k);
  const today = localToday();
  const f = {
    name: has('name') || !cur ? text(body.name, 'Name', { max: 80, required: true }) : cur.name,
    amount: has('amount') || !cur ? money(body.amount, 'Amount') : cur.amount,
    direction: has('direction') ? oneOf(body.direction, 'Direction', DIRECTIONS) : (cur?.direction || 'out'),
    currency: cur?.currency || primaryCurrency(),
    cadence: has('cadence') || !cur ? oneOf(body.cadence, 'Cadence', CADENCE_KEYS) : cur.cadence,
    anchor_date: has('nextDate') || !cur
      ? date(body.nextDate, 'Next due date', { min: addDays(today, -400), max: addDays(today, 800) })
      : cur.anchor_date,
    end_date: has('endDate') ? (body.endDate == null || body.endDate === '' ? null
      : date(body.endDate, 'End date', { min: addDays(today, -400), max: addDays(today, 3660) })) : (cur?.end_date ?? null),
    account_id: has('accountId') ? (body.accountId == null ? null : parseId(body.accountId)) : (cur?.account_id ?? null),
    category: has('category') ? text(body.category, 'Category', { max: 64 }) : (cur?.category ?? null),
    note: has('note') ? text(body.note, 'Note', { max: 200 }) : (cur?.note ?? null),
  };
  if (has('currency')) {
    if (typeof body.currency !== 'string' || !/^[A-Z]{3}$/.test(body.currency)) fail('Currency must be a three-letter code like USD.');
    f.currency = body.currency;
  }
  if (f.category && !/^[A-Z][A-Z0-9_]*$/.test(f.category)) fail('Category must be a category code like RENT_AND_UTILITIES.');
  if (f.end_date && f.end_date < f.anchor_date) fail('The end date must be on or after the next due date.');
  if (f.account_id != null) {
    const a = db.prepare('SELECT id, currency FROM accounts WHERE id = ?').get(f.account_id);
    if (!a) fail('No such account.');
    if (a.currency !== f.currency) fail(`That account holds ${a.currency}, not ${f.currency}.`);
  }
  return f;
}

// ---------- reading ----------
const shape = (b) => ({
  id: b.id,
  status: b.status,
  scope: b.scope,
  streamKey: b.stream_key,
  name: b.name,
  direction: b.direction,
  currency: b.currency,
  amount: b.amount,
  variable: !!b.variable,
  cadence: b.cadence,
  cadenceLabel: cadenceByKey(b.cadence)?.label || null,
  nextDate: b.status === 'manual' ? manualStream(b, localToday(), 'cash').nextDate : null,
  endDate: b.end_date,
  accountId: b.account_id,
  category: b.category,
  note: b.note,
  createdAt: b.created_at,
  updatedAt: b.updated_at,
});

export function listBills() {
  return rows().map(shape);
}

const getBill = (id) => {
  const b = db.prepare('SELECT * FROM bills WHERE id = ?').get(id);
  if (!b) throw notFound('No such bill.');
  return b;
};

// ---------- writing ----------
// A hand-added bill FinStore can already see repeating (duplicateOf) is
// saved, since the person may know better, but said: it is counted once, on
// the person's dates, and the warning says which stream it doubles.
function withDuplicate(id) {
  const b = shape(getBill(id));
  let dup = null;
  for (const scope of SCOPES) {
    const m = detectStreams({ scope }).find((x) => x.billId === id && x.source === 'manual');
    if (m?.duplicateOf) { dup = m.duplicateOf; break; }
  }
  return {
    ...b,
    duplicateOf: dup,
    warning: dup ? `FinStore already sees ${dup.merchant} repeating at about this amount. It is counted once, on the dates you entered; remove one if they are the same bill.` : null,
  };
}

export function createManualBill(body) {
  const f = manualFields(body);
  const id = db.prepare(`INSERT INTO bills (status, scope, direction, currency, name, amount, cadence, anchor_date, end_date, account_id, category, kind, note)
    VALUES ('manual', 'cash', @direction, @currency, @name, @amount, @cadence, @anchor_date, @end_date, @account_id, @category, @kind, @note)`)
    .run({ ...f, kind: f.direction === 'in' ? 'income' : 'spend' }).lastInsertRowid;
  return withDuplicate(Number(id));
}

export function updateManualBill(id, body) {
  const cur = getBill(id);
  if (cur.status !== 'manual') fail('Only a bill added by hand can be edited; change the ruling instead.');
  const f = manualFields(body, cur);
  db.prepare(`UPDATE bills SET direction = @direction, currency = @currency, name = @name, amount = @amount, cadence = @cadence,
      anchor_date = @anchor_date, end_date = @end_date, account_id = @account_id, category = @category, note = @note,
      kind = @kind, updated_at = datetime('now') WHERE id = @id`)
    .run({ ...f, kind: f.direction === 'in' ? 'income' : 'spend', id });
  return withDuplicate(id);
}

// Removing a ruling hands the stream back to the detector; removing a manual
// bill takes it off the schedule.
export function deleteBill(id) {
  getBill(id);
  db.prepare('DELETE FROM bills WHERE id = ?').run(id);
  return { ok: true };
}

/**
 * "This repeats" / "this doesn't" on a stream the detector showed.
 * body: { key: the stream's key, scope: 'spend' | 'cash', repeats: boolean }
 */
export function decideStream(body, { asOf = localToday() } = {}) {
  onlyKeys(body, ['key', 'scope', 'repeats']);
  const key = text(body.key, 'Stream key', { max: 300, required: true });
  const scope = oneOf(body.scope, 'Scope', SCOPES);
  if (typeof body.repeats !== 'boolean') fail('repeats must be true or false.');
  if (key.startsWith('bill:')) fail('That is a bill you added; edit or delete it instead.');
  const found = detectStreams({ scope, asOf, includeRejected: true }).filter((x) => x.key === key);
  if (!found.length) throw notFound('That repeating charge is no longer detected. Refresh and try again.');
  // Keys are unique (recurring.js band keys, confirmedStream); were two ever
  // to share one, ruling on either would be a guess.
  if (found.length > 1) throw badRequest('More than one repeating charge has that key. Refresh and try again.');
  const [s] = found;
  if (s.source === 'manual') fail('That is a bill you added; edit or delete it instead.');
  const status = body.repeats ? 'confirmed' : 'rejected';
  const fields = {
    status, scope, stream_key: s.key, merchant_key: s.merchantKey, direction: s.direction, currency: s.currency,
    name: s.merchant, amount: s.amount, variable: s.elastic ? 1 : 0, cadence: s.cadence,
    anchor_date: s.lastDate, account_id: s.accountId, category: s.category, kind: s.kind,
  };
  if (s.billId) {
    db.prepare(`UPDATE bills SET status = @status, scope = @scope, stream_key = @stream_key, merchant_key = @merchant_key,
        direction = @direction, currency = @currency, name = @name, amount = @amount, variable = @variable, cadence = @cadence,
        anchor_date = @anchor_date, account_id = @account_id, category = @category, kind = @kind, updated_at = datetime('now')
      WHERE id = @id`).run({ ...fields, id: s.billId });
    return shape(getBill(s.billId));
  }
  const id = db.prepare(`INSERT INTO bills (status, scope, stream_key, merchant_key, direction, currency, name, amount, variable,
      cadence, anchor_date, account_id, category, kind)
    VALUES (@status, @scope, @stream_key, @merchant_key, @direction, @currency, @name, @amount, @variable,
      @cadence, @anchor_date, @account_id, @category, @kind)`).run(fields).lastInsertRowid;
  return shape(getBill(id));
}

// A function, not a constant: recurring.js and this file import each other, so
// nothing from recurring.js may be read while the modules are still loading.
export const billCadences = () => CADENCE_KEYS.map((k) => ({ key: k, label: cadenceByKey(k).label }));
export { merchantKey };
