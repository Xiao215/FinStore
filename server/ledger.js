import crypto from 'crypto';
import db from './db.js';
import { badRequest, notFound } from './errors.js';
import { KINDS, REVIEW_REASONS, KIND_LABELS } from './classify.js';
import { addRule, applyAllRules, ruleTargetFor } from './rules.js';
import { round2, today } from './analytics.js';
import { resolveCategory } from './categories.js';

// The person's own edits to the ledger: what a row is (its kind), a note,
// leaving it out, a new name, splitting it, adding one by hand — and the review
// queue, the short list of rows the classifier wasn't sure of.
//
// Every edit ends in applyAllRules(), which re-runs rules and the classifier:
// changing one leg of a transfer, or splitting a row, changes what its
// neighbours are too.

const getTx = (id) => {
  const t = db.prepare('SELECT * FROM transactions WHERE id = ?').get(id);
  if (!t) throw notFound('No such transaction.');
  return t;
};

const NOTE_MAX = 500;
const AMOUNT_MAX = 1e9;
const CATEGORY_MAX = 64;

const flag = (v, name) => {
  if (v === true || v === 1) return 1;
  if (v === false || v === 0) return 0;
  throw badRequest(`${name} is true or false.`);
};
// A number, or text that is only a number. Number([5]) is 5 and Number(true)
// is 1, so neither an array nor a boolean may pass for one.
const numberOf = (v) => (typeof v === 'number' ? v
  : typeof v === 'string' && /^\s*-?(\d+(\.\d*)?|\.\d+)\s*$/.test(v) ? Number(v) : NaN);
const isRealDate = (d) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d || ''))) return false;
  const t = new Date(`${d}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d; // rejects 2026-02-31
};
const category = (v, name) => {
  if (v == null || v === '') return null;
  if (typeof v !== 'string' || v.length > CATEGORY_MAX) throw badRequest(`${name} has a bad category.`);
  return v;
};

// kind: one of KINDS (decided by the person), 'auto' (hand it back to the
// classifier), or 'ok' (keep what the classifier said, and stop asking).
// scope 'merchant' makes the kind a rule for every row from this merchant.
export function updateTransaction(id, { kind, scope = 'one', note, excluded } = {}) {
  const t = getTx(id);
  if (note !== undefined && note !== null && (typeof note !== 'string' || note.length > NOTE_MAX)) {
    throw badRequest(`A note is text of at most ${NOTE_MAX} characters.`);
  }
  const exclude = excluded === undefined ? undefined : flag(excluded, 'Leaving it out');
  if (exclude !== undefined && (t.split_of || splitParts(id).length)) throw badRequest('A split row is counted through its parts; remove the split first.');
  if (kind !== undefined && kind !== 'ok' && kind !== 'auto' && kind !== null && !KINDS.includes(kind)) throw badRequest(`Unknown kind "${kind}".`);
  if (!['one', 'merchant'].includes(scope)) throw badRequest('Scope is "one" or "merchant".');
  const byMerchant = kind !== undefined && KINDS.includes(kind) && scope === 'merchant';
  const target = byMerchant ? ruleTargetFor(id) : null;
  if (byMerchant && !target.merchantKey) throw badRequest('This description names no merchant or person to match on — change just this transaction instead.');

  // Everything checked; now all of it or none of it.
  return db.transaction(() => {
    if (note !== undefined) db.prepare('UPDATE transactions SET note = ? WHERE id = ?').run(note?.trim() || null, id);
    if (exclude !== undefined) db.prepare('UPDATE transactions SET excluded = ? WHERE id = ?').run(exclude, id);
    if (kind !== undefined) {
      if (kind === 'ok') {
        // Keep what the classifier said and stop asking. A rule's kind already
        // isn't asked about, and stays the rule's (deleting the rule undoes it).
        db.prepare(`UPDATE transactions SET kind_source = 'user', review_reason = NULL WHERE id = ? AND kind IS NOT NULL AND kind_source = 'auto'`).run(id);
      } else if (kind === 'auto' || kind === null) {
        db.prepare(`UPDATE transactions SET kind = NULL, kind_source = NULL WHERE id = ? AND kind_source = 'user'`).run(id);
      } else if (byMerchant) {
        // A one-row decision on this row would outrank the new rule.
        db.prepare(`UPDATE transactions SET kind = NULL, kind_source = NULL WHERE id = ? AND kind_source = 'user'`).run(id);
        // Only money moving the same way: rent paid to someone and their paying
        // you back share a merchant, and are not the same kind of thing.
        addRule({ match_type: 'merchant', pattern: target.merchantKey, label: target.label, set_kind: kind, direction: target.direction });
        // Merchant rules pass over a split's parts (rules.js ruleMatches), so
        // the part that was clicked takes the kind as a decision of its own.
        if (t.split_of) db.prepare(`UPDATE transactions SET kind = ?, kind_source = 'user', review_reason = NULL WHERE id = ?`).run(kind, id);
        return getTx(id); // addRule re-ran everything
      } else {
        db.prepare(`UPDATE transactions SET kind = ?, kind_source = 'user', review_reason = NULL WHERE id = ?`).run(kind, id);
      }
    }
    // A note changes no number; anything else can change a neighbour (a pair, a refund match).
    if (kind !== undefined || exclude !== undefined) applyAllRules();
    return getTx(id);
  })();
}

// A new name for a merchant (scope 'merchant', the usual case) or one row.
// Names are rule-owned, so a rename survives every re-sync.
export function renameTransaction(id, { name, scope = 'merchant' } = {}) {
  const target = ruleTargetFor(id);
  if (!['one', 'merchant'].includes(scope)) throw badRequest('Scope is "one" or "merchant".');
  if (scope === 'merchant' && !target.merchantKey) throw badRequest('This description names no merchant or person to match on — rename just this transaction instead.');
  if (name != null && typeof name !== 'string') throw badRequest('A name is text.');
  const clean = typeof name === 'string' ? name.trim() : '';
  const rule = scope === 'merchant'
    ? { match_type: 'merchant', pattern: target.merchantKey, label: target.label }
    : { match_type: 'transaction', pattern: target.transactionId, label: target.label };
  if (!clean) {
    // Clearing a name removes it from the rule; a rule left with nothing to do goes.
    const r = db.prepare(`SELECT * FROM category_rules WHERE match_type = ? AND pattern = ? AND amount_min IS NULL AND amount_max IS NULL
      AND account_id IS NULL AND direction IS NULL`).get(rule.match_type, rule.pattern);
    if (r) {
      if (r.category || r.set_kind) db.prepare('UPDATE category_rules SET set_name = NULL WHERE id = ?').run(r.id);
      else db.prepare('DELETE FROM category_rules WHERE id = ?').run(r.id);
      applyAllRules();
    }
    return getTx(id);
  }
  addRule({ ...rule, set_name: clean });
  // Merchant rules pass over a split's parts, so the part that was renamed
  // takes the name as a one-row rule too.
  if (scope === 'merchant' && db.prepare('SELECT split_of FROM transactions WHERE id = ?').get(id)?.split_of) {
    addRule({ match_type: 'transaction', pattern: id, label: target.label, set_name: clean });
  }
  return getTx(id);
}

// ---------- splits ----------
// One charge, several things: a Costco run that was groceries and a TV. The
// parts become rows of their own (split_of = the original), each with its own
// category; the original stays, excluded, so the bank's row is never edited
// and removing the split puts it back. If the bank later changes the
// original's amount, the review queue says the parts no longer add up.
const splitParts = (id) => db.prepare('SELECT * FROM transactions WHERE split_of = ? ORDER BY id').all(id);

export function splitTransaction(id, { parts } = {}) {
  const t = getTx(id);
  if (t.split_of) throw badRequest('This is already part of a split.');
  if (t.pending) throw badRequest('Wait until the charge has posted: a pending amount can still change.');
  if (t.excluded && !splitParts(id).length) throw badRequest('This row is left out of totals; count it again before splitting it.');
  if (!Array.isArray(parts) || parts.length < 2 || parts.length > 10) throw badRequest('A split has two to ten parts.');
  const sign = Math.sign(t.amount) || 1;
  const clean = parts.map((p, i) => {
    const amount = round2(numberOf(p?.amount));
    if (!Number.isFinite(amount) || amount < 0.01) throw badRequest(`Part ${i + 1} needs an amount of at least 0.01.`);
    // A sub-category files the part under its parent, with the sub alongside.
    const picked = resolveCategory(category(p.category, `Part ${i + 1}`));
    return { amount: round2(amount * sign), category: picked.category || t.category, subcategory: picked.subcategory };
  });
  const total = round2(clean.reduce((s, p) => s + p.amount, 0));
  if (Math.abs(total - t.amount) > 0.005) throw badRequest(`The parts add up to ${Math.abs(total).toFixed(2)}, not ${Math.abs(t.amount).toFixed(2)}.`);
  db.transaction(() => {
    dropPartRules(id);
    db.prepare('DELETE FROM transactions WHERE split_of = ?').run(id);
    const ins = db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, subcategory, category_detail, pending, split_of, note)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?)`);
    clean.forEach((p, i) => ins.run(`${id}~${i + 1}`, t.account_id, t.date, t.name, t.merchant, p.amount, t.currency, p.category, p.subcategory, id, null));
    db.prepare('UPDATE transactions SET excluded = 1 WHERE id = ?').run(id);
  })();
  applyAllRules();
  return { transaction: getTx(id), parts: splitParts(id) };
}

// Part ids are reused ("<id>~1"), so a one-row rule on an old part would
// land on whichever part takes its id next and override the category just
// picked for it. The parts go, and so do their rules.
function dropPartRules(parentId) {
  db.prepare(`DELETE FROM category_rules WHERE match_type = 'transaction'
    AND pattern IN (SELECT id FROM transactions WHERE split_of = ?)`).run(parentId);
}

export function unsplitTransaction(id) {
  getTx(id);
  db.transaction(() => {
    dropPartRules(id);
    const n = db.prepare('DELETE FROM transactions WHERE split_of = ?').run(id).changes;
    if (n) db.prepare('UPDATE transactions SET excluded = 0 WHERE id = ?').run(id);
  })();
  applyAllRules();
  return getTx(id);
}

// ---------- added by hand ----------
// Cash, and accounts FinStore can't reach, only: a row added to a bank-fed
// account would be counted twice the day the bank sends its own.
export function addManualTransaction({ account_id, date, name, amount, category: category_ = null, direction = 'out', note = null } = {}) {
  const acct = db.prepare(`SELECT a.id, a.currency FROM accounts a JOIN items i ON i.id = a.item_id
    WHERE a.id = ? AND i.is_manual = 1 AND a.type IN ('depository', 'credit')`).get(numberOf(account_id));
  if (!acct) throw badRequest('Transactions can be added by hand only to cash, bank or card accounts you added yourself (Accounts → Add an account).');
  if (!isRealDate(date)) throw badRequest('A date is a real day, written YYYY-MM-DD.');
  if (date > today()) throw badRequest('That date is in the future.');
  const label = typeof name === 'string' ? name.trim() : '';
  if (!label || label.length > 120) throw badRequest('Say what it was (up to 120 characters).');
  const size = round2(numberOf(amount));
  if (!Number.isFinite(size) || size < 0.01 || size > AMOUNT_MAX) throw badRequest('The amount is a number from 0.01 up.');
  const cat = resolveCategory(category(category_, 'This transaction'));
  if (!['in', 'out'].includes(direction)) throw badRequest('Direction is "in" or "out".');
  if (note != null && (typeof note !== 'string' || note.length > NOTE_MAX)) throw badRequest(`A note is text of at most ${NOTE_MAX} characters.`);
  const id = `manual-${crypto.randomUUID()}`;
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, subcategory, pending, note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`)
    .run(id, acct.id, date, label, label, direction === 'out' ? size : -size, acct.currency, cat.category, cat.subcategory, note?.trim() || null);
  applyAllRules();
  return getTx(id);
}

export function deleteManualTransaction(id) {
  if (!String(id).startsWith('manual-')) throw badRequest('Only transactions added by hand can be deleted; leave a bank row out instead.');
  const t = getTx(id);
  if (t.split_of) throw badRequest('This is part of a split; remove the split instead.');
  db.transaction(() => {
    db.prepare(`DELETE FROM category_rules WHERE match_type = 'transaction' AND pattern = ?`).run(id);
    db.prepare('DELETE FROM transactions WHERE id = ?').run(id);
    applyAllRules();
  })();
  return { ok: true };
}

// ---------- review queue ----------
const REVIEW_DAYS = 90;
export function reviewQueue({ limit = 100 } = {}) {
  const n = Math.min(Math.max(1, Math.floor(Number(limit)) || 100), 500);
  const since = db.prepare(`SELECT date(?, '-${REVIEW_DAYS} days') AS d`).get(today()).d;
  const rows = db.prepare(`
    SELECT t.*, COALESCE(t.display_name, t.merchant, t.name) AS label, a.name AS account_name,
           COALESCE(a.alias, a.name) AS account_label, i.institution_name,
           EXISTS (SELECT 1 FROM transactions c WHERE c.split_of = t.id) AS has_parts
    FROM transactions t JOIN accounts a ON a.id = t.account_id JOIN items i ON i.id = a.item_id
    WHERE t.review_reason IS NOT NULL AND t.date >= ? AND t.pending = 0
      AND (t.excluded = 0 OR t.review_reason = 'split_mismatch')
    ORDER BY t.date DESC, t.id DESC LIMIT ?`).all(since, n);
  const counts = db.prepare(`SELECT review_reason AS reason, COUNT(*) AS n FROM transactions
    WHERE review_reason IS NOT NULL AND date >= ? AND pending = 0
      AND (excluded = 0 OR review_reason = 'split_mismatch') GROUP BY review_reason`).all(since);
  return {
    rows,
    total: counts.reduce((s, c) => s + c.n, 0),
    counts: Object.fromEntries(counts.map((c) => [c.reason, c.n])),
    reasons: REVIEW_REASONS,
    kinds: KIND_LABELS,
  };
}

// ---------- accounts ----------
export const ROLES = ['spending', 'savings', 'investment', 'retirement', 'credit', 'loan', 'asset'];
export function updateAccountMeta(id, { alias, role, include_in_net_worth } = {}) {
  const a = db.prepare('SELECT id FROM accounts WHERE id = ?').get(id);
  if (!a) throw notFound('No such account.');
  // Strictly true or false: "0", "false" or 1 from a stray client would flip
  // net worth on a guess.
  if (include_in_net_worth !== undefined && typeof include_in_net_worth !== 'boolean') {
    throw badRequest('include_in_net_worth must be true or false.');
  }
  if (alias !== undefined && alias !== null && (typeof alias !== 'string' || alias.length > 60)) {
    throw badRequest('A nickname is at most 60 characters.');
  }
  if (role !== undefined && role !== 'auto' && role !== null && !ROLES.includes(role)) {
    throw badRequest(`Unknown role "${role}".`);
  }
  db.transaction(() => {
    if (alias !== undefined) {
      db.prepare('UPDATE accounts SET alias = ? WHERE id = ?').run(alias?.trim() || null, id);
    }
    if (role !== undefined) {
      if (role === 'auto' || role === null) db.prepare(`UPDATE accounts SET role_source = 'auto' WHERE id = ?`).run(id);
      else db.prepare(`UPDATE accounts SET role = ?, role_source = 'user' WHERE id = ?`).run(role, id);
      applyAllRules(); // a role decides how transfers to and from the account pair
    }
    if (include_in_net_worth !== undefined) {
      db.prepare('UPDATE accounts SET include_in_net_worth = ? WHERE id = ?').run(include_in_net_worth ? 1 : 0, id);
    }
  })();
  return db.prepare('SELECT id, name, alias, role, role_source, include_in_net_worth FROM accounts WHERE id = ?').get(id);
}
