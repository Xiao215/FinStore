import db from './db.js';
import { round2, today, addDays, daysBetween, isIsoDate } from './analytics.js';
import { badRequest, notFound } from './errors.js';

// Things a bank can't tell you about.
//
// Plaid can reach a chequing account and a brokerage. It cannot reach the condo,
// the car, the hardware wallet, the loan from your parents, or the pension at a
// provider it has never heard of. For anyone whose money is mostly in those, a
// "net worth" built only from linked institutions isn't slightly incomplete — it
// is a different number about a different person.
//
// The design decision that makes this cheap: a manual asset is a REAL row in
// `accounts`, hanging off one synthetic item. Net worth, the composition bars,
// the history chart, goals, projections, search and the CSV export all read
// `accounts` and `balance_snapshots`, so every one of them picks these up without
// knowing they exist. The alternative — a parallel table plus a union in a dozen
// queries — is the same feature with a dozen places to forget it.

export const MANUAL_INSTITUTION = 'Added by you';

// What you can add, and how each one maps onto the account vocabulary the rest of
// the app already speaks. `bucket` overrides the Overview composition grouping so
// a condo doesn't get filed as "cash".
export const MANUAL_KINDS = [
  {
    key: 'property', label: 'Property', group: 'asset', type: 'other', subtype: 'real estate',
    bucket: 'property', blurb: 'A home, a condo, land — anything with a deed.',
  },
  {
    key: 'vehicle', label: 'Vehicle', group: 'asset', type: 'other', subtype: 'vehicle',
    bucket: 'vehicles', blurb: 'A car, a bike, a boat. Worth revisiting once a year.',
  },
  {
    key: 'crypto', label: 'Crypto', group: 'asset', type: 'investment', subtype: 'crypto',
    bucket: 'crypto', blurb: 'A wallet or an exchange FinStore can’t read.',
  },
  {
    key: 'cash', label: 'Cash or an unreachable account', group: 'asset', type: 'depository', subtype: 'other',
    bucket: 'cash', blurb: 'A bank Plaid doesn’t cover, or physical cash.',
  },
  {
    key: 'investment', label: 'Investment account', group: 'asset', type: 'investment', subtype: 'brokerage',
    bucket: 'investments', blurb: 'A brokerage, TFSA, RRSP or pension FinStore can’t link.',
    subtypes: [
      ['brokerage', 'Brokerage'], ['tfsa', 'TFSA'], ['rrsp', 'RRSP'], ['fhsa', 'FHSA'], ['resp', 'RESP'],
      ['roth', 'Roth IRA'], ['ira', 'Traditional IRA'], ['401k', '401(k)'], ['hsa', 'HSA'],
      ['pension', 'Pension'], ['other', 'Other'],
    ],
  },
  {
    key: 'valuable', label: 'Valuables', group: 'asset', type: 'other', subtype: 'valuable',
    bucket: 'valuables', blurb: 'Jewellery, instruments, a collection.',
  },
  {
    key: 'other_asset', label: 'Something else you own', group: 'asset', type: 'other', subtype: 'other',
    bucket: 'other', blurb: 'Money lent out, a stake in something, an expected payout.',
  },
  {
    key: 'mortgage', label: 'Mortgage', group: 'debt', type: 'loan', subtype: 'mortgage',
    blurb: 'What’s still owed on a property.',
  },
  {
    key: 'student_loan', label: 'Student loan', group: 'debt', type: 'loan', subtype: 'student',
    blurb: 'Government or private, wherever it’s held.',
  },
  {
    key: 'loan', label: 'Loan', group: 'debt', type: 'loan', subtype: 'other',
    blurb: 'A car loan, a personal loan, money owed to family.',
  },
  {
    key: 'credit', label: 'Credit card', group: 'debt', type: 'credit', subtype: 'credit card',
    blurb: 'A card FinStore can’t link.',
  },
  {
    key: 'other_debt', label: 'Something else you owe', group: 'debt', type: 'loan', subtype: 'other',
    blurb: 'Tax owing, a repayment plan, anything outstanding.',
  },
];

// No prototype: KIND['constructor'] or KIND['__proto__'] is not a kind.
const KIND = Object.assign(Object.create(null), Object.fromEntries(MANUAL_KINDS.map((k) => [k.key, k])));
export const manualKind = (key) => KIND[key] || null;
// Composition bucket for a manual account — read by the Overview so a car and a
// condo don't both land in "Other".
export const manualBucket = (kindKey) => KIND[kindKey]?.bucket || null;

// ---------- the one synthetic item everything hangs off ----------

// Exported for CSV import (importcsv.js), which files a new account for a bank
// Plaid can't reach under this same item — so it is excluded from sync and item
// removal by the same is_manual check, with nothing new to remember.
export function manualItemId() {
  const row = db.prepare('SELECT id FROM items WHERE is_manual = 1').get();
  if (row) return row.id;
  return db.prepare(`
    INSERT INTO items (plaid_item_id, access_token, institution_name, institution_id, is_demo, is_manual, last_sync)
    VALUES ('manual', NULL, ?, 'manual', 0, 1, datetime('now'))`).run(MANUAL_INSTITUTION).lastInsertRowid;
}

// ---------- valuations ----------

// A manual value is a statement about a date ("the condo was worth 640 in March"),
// not a live feed. Keeping the dated statements and deriving the daily series from
// them means an old valuation stays true rather than being retconned by the newest
// one, and two valuations three months apart draw a line rather than a cliff.
export const valuationsFor = (accountId) => db.prepare(
  `SELECT date, balance AS value FROM balance_snapshots WHERE account_id = ? AND source = 'manual' AND is_valuation = 1 ORDER BY date`,
).all(accountId);

/**
 * Rewrite the daily snapshot series for one manual account from its valuations.
 *
 * Straight lines between the dates you gave, flat after the last one. Flat is the
 * honest default: FinStore has no idea whether the car kept depreciating, and a
 * line that keeps falling on its own would be inventing news.
 *
 * Nothing before the first valuation is written at all, so adding a condo today
 * doesn't retroactively make you richer last spring. That does put a step in the
 * net-worth chart on the day it joins, which is why the history endpoint reports
 * the join date and the chart marks it.
 */
export function rebuildSeries(accountId) {
  const vals = valuationsFor(accountId);
  // Only the drawn line is redrawn: the closing 0 an account closed by hand
  // carries (source 'closed', routes/accounts.js) is left alone.
  db.prepare(`DELETE FROM balance_snapshots WHERE account_id = ? AND source = 'manual' AND is_valuation = 0`).run(accountId);
  if (!vals.length) return;

  // A closed account's line stops the day before its closing: from then on
  // it holds nothing (the closing row says so), and its balance stays 0.
  const closedAt = db.prepare('SELECT closed_at FROM accounts WHERE id = ?').get(accountId)?.closed_at ?? null;
  const end = closedAt ? addDays(closedAt, -1) : today();
  const points = [];
  for (let i = 0; i < vals.length; i++) {
    const a = vals[i];
    const b = vals[i + 1];
    if (!b) break;
    const span = daysBetween(a.date, b.date);
    if (span <= 0) continue;
    for (let d = 1; d < span; d++) {
      points.push({ date: addDays(a.date, d), value: round2(a.value + ((b.value - a.value) * d) / span) });
    }
  }
  // Flat from the last valuation to today.
  const last = vals[vals.length - 1];
  const tail = daysBetween(last.date, end);
  for (let d = 1; d <= tail; d++) points.push({ date: addDays(last.date, d), value: last.value });
  const drawn = points.filter((p) => p.date <= end);
  // A balance from an imported bank statement (source 'import') is what the bank
  // said on that day; a line drawn between two typed valuations doesn't outrank it.
  const ins = db.prepare(`
    INSERT INTO balance_snapshots (account_id, date, balance, source, is_valuation)
    VALUES (?, ?, ?, 'manual', 0)
    ON CONFLICT(account_id, date) DO UPDATE SET balance = excluded.balance, source = 'manual', is_valuation = 0
    WHERE balance_snapshots.is_valuation = 0 AND balance_snapshots.source NOT IN ('import', 'closed')`);
  const write = db.transaction(() => { for (const p of drawn) ins.run(accountId, p.date, p.value); });
  write();

  db.prepare(`UPDATE accounts SET balance_current = ?, updated_at = datetime('now') WHERE id = ?`).run(closedAt ? 0 : last.value, accountId);
}

// Every path that writes a value (Connections, a CSV of balances or holdings)
// comes through here, so a closed account refuses them all alike.
export function setValuation(accountId, date, value) {
  refuseIfClosed(accountId);
  db.prepare(`
    INSERT INTO balance_snapshots (account_id, date, balance, source, is_valuation)
    VALUES (?, ?, ?, 'manual', 1)
    ON CONFLICT(account_id, date) DO UPDATE SET balance = excluded.balance, source = 'manual', is_valuation = 1`)
    .run(accountId, date, round2(value));
  rebuildSeries(accountId);
}

// A closed account holds nothing from its closing day; a value written onto
// it would bring it back without reopening it.
function refuseIfClosed(accountId) {
  if (db.prepare('SELECT closed_at FROM accounts WHERE id = ?').get(accountId)?.closed_at != null) {
    throw badRequest('This account is closed. Reopen it first to change its value.');
  }
}

export function removeValuation(accountId, date) {
  if (!getManual(accountId)) throw notFound();
  refuseIfClosed(accountId);
  const rest = valuationsFor(accountId);
  // The last valuation is the account's whole reason to exist — deleting it would
  // leave a row with a balance nothing backs up.
  if (rest.length <= 1) throw badRequest('an account needs at least one valuation');
  const { changes } = db.prepare(`DELETE FROM balance_snapshots WHERE account_id = ? AND date = ? AND source = 'manual' AND is_valuation = 1`).run(accountId, date);
  if (!changes) throw notFound(`No valuation on ${date}.`);
  rebuildSeries(accountId);
}

// What every write path checks before a value reaches the ledger. The URL hands
// over an arbitrary account id, so "is this one of ours" is checked too: a
// valuation written onto a linked account would have its series rebuilt from
// the manual rows and its balance overwritten.
function valuationDate(asOf) {
  if (asOf == null || asOf === '') return today();
  if (!isIsoDate(asOf)) throw badRequest('date must be YYYY-MM-DD');
  if (asOf > today()) throw badRequest('a valuation can’t be dated in the future');
  return asOf;
}
function valuationAmount(value) {
  const v = value == null || value === '' ? NaN : Number(value);
  if (!Number.isFinite(v)) throw badRequest('value must be a number');
  // Debts are stored the way Plaid stores them: a positive number you owe. Letting
  // a minus sign through here would flip a mortgage into an asset.
  return round2(Math.abs(v));
}
function term(value, field) {
  if (value == null || value === '') return null;
  const v = Number(value);
  if (!Number.isFinite(v) || v < 0) throw badRequest(`${field} must be a number`);
  return v;
}

export function addValuation(accountId, date, value) {
  if (!getManual(accountId)) throw notFound();
  if (!isIsoDate(date)) throw badRequest('date must be YYYY-MM-DD');
  setValuation(accountId, valuationDate(date), valuationAmount(value));
  return getManual(accountId);
}

// ---------- accounts ----------

const shape = (a) => {
  const k = KIND[a.manual_kind];
  const vals = valuationsFor(a.id);
  return {
    id: a.id,
    name: a.name,
    kind: a.manual_kind,
    type: a.type,
    kindLabel: k?.label || 'Other',
    group: k?.group || 'asset',
    subtype: a.subtype,
    currency: a.currency,
    value: round2(a.balance_current),
    note: a.manual_note || null,
    apr: a.apr,
    minimum_payment: a.minimum_payment,
    updated_at: a.updated_at,
    valuations: vals.map((v) => ({ date: v.date, value: round2(v.value) })),
    since: vals[0]?.date || null,
    asOf: vals[vals.length - 1]?.date || null,
  };
};

export function listManual() {
  const rows = db.prepare(`
    SELECT a.* FROM accounts a JOIN items i ON i.id = a.item_id
    WHERE i.is_manual = 1 ORDER BY a.manual_kind, a.name`).all();
  return rows.map(shape);
}

export function getManual(id) {
  const row = db.prepare(`
    SELECT a.* FROM accounts a JOIN items i ON i.id = a.item_id
    WHERE i.is_manual = 1 AND a.id = ?`).get(id);
  return row ? shape(row) : null;
}

export function createManual({ name, kind, subtype, currency = 'USD', value, asOf, note, apr, minimum_payment }) {
  const k = Object.hasOwn(KIND, kind ?? '') ? KIND[kind] : null;
  if (!k) throw badRequest(`unknown kind: ${kind}`);
  if (typeof name !== 'string' || !name.trim()) throw badRequest('name is required');
  if (note != null && typeof note !== 'string') throw badRequest('note must be text');
  const validSubtypes = k.subtypes ? k.subtypes.map(([s]) => s) : null;
  if (subtype != null && validSubtypes && !validSubtypes.includes(subtype)) {
    throw badRequest(`subtype must be one of ${validSubtypes.join(', ')}`);
  }
  // It becomes one of the app's currencies (and can be made the home one), so
  // it has to be a real code, not "xau dollars".
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) throw badRequest('A currency is a three-letter code, like USD.');
  const amount = valuationAmount(value);
  const date = valuationDate(asOf);
  const rate = term(apr, 'apr');
  const minimum = term(minimum_payment, 'minimum_payment');

  const itemId = manualItemId();
  const id = db.prepare(`
    INSERT INTO accounts (item_id, plaid_account_id, name, official_name, mask, type, subtype, currency,
                          balance_current, balance_available, credit_limit, updated_at, manual_kind, manual_note, apr, minimum_payment, apr_source, minimum_source)
    VALUES (?, ?, ?, NULL, NULL, ?, ?, ?, ?, NULL, NULL, datetime('now'), ?, ?, ?, ?, ?, ?)`)
    .run(itemId, `manual_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`, name.trim(),
      k.type, (k.subtypes ? subtype : null) || k.subtype, currency, amount,
      kind, note ? note.trim() : null,
      rate, minimum, rate != null ? 'user' : null, minimum != null ? 'user' : null).lastInsertRowid;

  setValuation(id, date, amount);
  return getManual(id);
}

const PATCHABLE = { name: 'name', note: 'manual_note', subtype: 'subtype', apr: 'apr', minimum_payment: 'minimum_payment' };

export function updateManual(id, patch) {
  if (patch == null || typeof patch !== 'object' || Array.isArray(patch)) throw badRequest('Send an object.');
  const existing = getManual(id);
  if (!existing) throw notFound();
  const k = KIND[existing.kind];
  // Everything is checked before anything is written, so a bad value doesn't
  // leave the rename beside it half-applied.
  const valuation = patch.value != null
    ? { date: valuationDate(patch.asOf), amount: valuationAmount(patch.value) }
    : null;
  // Renaming or a note is fine on a closed account; a new value is not.
  if (valuation) refuseIfClosed(id);
  const updates = [];
  for (const [field, col] of Object.entries(PATCHABLE)) {
    if (!Object.hasOwn(patch, field)) continue;
    let v = patch[field];
    if (field === 'name') {
      if (typeof v !== 'string' || !v.trim()) throw badRequest('name is required');
      v = v.trim();
    } else if (field === 'note') {
      if (v != null && typeof v !== 'string') throw badRequest('note must be text');
      v = v ? v.trim() : null;
    } else if (field === 'subtype') {
      const validSubtypes = k?.subtypes ? k.subtypes.map(([s]) => s) : null;
      if (v != null && (typeof v !== 'string' || (validSubtypes && !validSubtypes.includes(v)))) {
        throw badRequest(validSubtypes ? `subtype must be one of ${validSubtypes.join(', ')}` : 'subtype must be text');
      }
      v = v || k?.subtype || null;
    } else if (field === 'apr' || field === 'minimum_payment') {
      v = term(v, field);
      updates.push([field === 'apr' ? 'apr_source' : 'minimum_source', v != null ? 'user' : null]);
    }
    updates.push([col, v ?? null]);
  }
  db.transaction(() => {
    for (const [col, v] of updates) db.prepare(`UPDATE accounts SET ${col} = ? WHERE id = ?`).run(v, id);
    if (updates.length) db.prepare(`UPDATE accounts SET updated_at = datetime('now') WHERE id = ?`).run(id);
    if (valuation) setValuation(id, valuation.date, valuation.amount);
  })();
  return getManual(id);
}

export function deleteManual(id) {
  const existing = getManual(id);
  if (!existing) throw notFound();
  db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
  // Leaving an empty "Added by you" institution behind would show up on the
  // Connections list as a bank with nothing in it.
  const left = db.prepare(`
    SELECT COUNT(*) AS n FROM accounts a JOIN items i ON i.id = a.item_id WHERE i.is_manual = 1`).get().n;
  if (!left) db.prepare('DELETE FROM items WHERE is_manual = 1').run();
  return { ok: true };
}
