import db, { getSetting, setSetting } from './db.js';
import { today } from './analytics.js';
import { notFound } from './errors.js';

// Two ways a connection ends without losing what it already brought in.
//
// Relink: the bank or Plaid deleted the connection (ITEM_NOT_FOUND, a revoked
// consent), or it was disconnected here, so update mode has nothing to repair
// and a fresh Link is the only way back. The fresh link takes over the old item
// instead of sitting beside it: its accounts are matched to the old ones by type
// and last four digits and inherit their ids, so balance history, goals and
// budgets stay attached.
//
// The new connection then re-downloads up to two years of the same purchases
// under new ids, and not all at once: Plaid sends recent days first and the
// rest over the following syncs. So after every sync of a relinked item, each
// newly arrived row is paired with an old row of the same account, day, amount
// and description, one for one, and the old copy goes — anything that pointed
// at it (a one-transaction rule, a matched refund) is moved to the new copy.
// Old days the new connection never re-sends keep their only copy. This
// continues until Plaid reports the history complete (or a month passes).
//
// Disconnect: stop syncing a bank you've left, keep its history. The token is
// handed back to Plaid and dropped here; its accounts close today.

const IMPORTED_ID = /^[a-z]+imp-/; // rows written by external portal import scripts
const PENDING_KEY = (itemId) => `relink:${itemId}`;
const GIVE_UP_DAYS = 31;
const clearPending = (itemId) => db.prepare('DELETE FROM settings WHERE key = ?').run(PENDING_KEY(itemId));

/**
 * Point an existing item at a new Plaid item, and start pairing its
 * re-downloaded history with the old copies (continueRelink, after each sync).
 * @param {number} oldItemId
 * @param {{ plaidItemId: string, accessToken: string, accounts: object[] }} fresh  accountsGet result
 */
export function relinkItem(oldItemId, { plaidItemId, accessToken, accounts }) {
  const old = db.prepare('SELECT * FROM items WHERE id = ? AND is_demo = 0 AND is_manual = 0').get(oldItemId);
  if (!old) throw notFound('No linked institution with that id.');
  const oldAccounts = db.prepare('SELECT id, mask, type, subtype FROM accounts WHERE item_id = ?').all(old.id);

  // Same type, same last four; subtype too when both sides have one. Each old
  // account is claimed once.
  const used = new Set();
  const matches = [];
  for (const a of accounts) {
    const hit = oldAccounts.find((o) => !used.has(o.id) && a.mask && o.mask === a.mask && o.type === a.type
      && (!o.subtype || !a.subtype || o.subtype === a.subtype));
    if (hit) { used.add(hit.id); matches.push({ accountId: hit.id, plaidAccountId: a.account_id }); }
  }
  const accountIds = matches.map((m) => m.accountId);

  db.transaction(() => {
    db.prepare(`UPDATE items SET plaid_item_id = ?, access_token = ?, tx_cursor = NULL, status = 'ok', status_detail = NULL,
      fail_count = 0, next_retry_at = NULL WHERE id = ?`).run(plaidItemId, accessToken, old.id);
    for (const m of matches) db.prepare('UPDATE accounts SET plaid_account_id = ? WHERE id = ?').run(m.plaidAccountId, m.accountId);
    // Pending rows of a dead connection never resolve; the new one sends the
    // posted versions.
    for (const id of accountIds) db.prepare('DELETE FROM transactions WHERE account_id = ? AND pending = 1').run(id);
    // The rows there before the takeover, by id: everything else in these
    // accounts from now on came from the new connection.
    const ids = (table) => accountIds.flatMap((id) => db.prepare(`SELECT id FROM ${table} WHERE account_id = ?`).all(id).map((r) => r.id));
    setSetting(PENDING_KEY(old.id), JSON.stringify({
      since: today(),
      accountIds,
      oldTx: ids('transactions'),
      oldInv: ids('investment_transactions').filter((id) => !IMPORTED_ID.test(id)), // history Plaid never had
      txDone: false,  // Plaid has sent the whole transaction history
      invDone: false, // the investment history has arrived (or the item has none)
      paired: {},     // "<kind>|<account>|<key>" -> new rows already paired with an old one
    }));
  })();
  return { itemId: old.id, oldAccessToken: old.access_token, accountIds };
}

/**
 * One purchase, two rows: the older copy goes and the newer one keeps what the
 * person decided about it. Three places need this — a relinked bank re-sending
 * its history under new ids (below), a pending charge posting under a new id,
 * and a bank-feed row arriving for a purchase a CSV import already brought in
 * (sync.js) — and in each the decision was made on the row that is going away.
 *
 * Carried over: a category someone or something chose (`category_source` set:
 * a rule, a matched refund), with the new row's own bank category kept as the
 * original so deleting the rule still restores what the bank said; a kind set
 * by a person or a rule (an `auto` kind is the classifier's and is worked out
 * again); the note, the exclusion, the refund pairing, a split and a pair. Then
 * everything that pointed at the old id — one-transaction rules, refunds,
 * split children, a paired row — points at the new one.
 *
 * Not carried: the display name, which only rules set and which they set
 * again after every sync and import (rules.js), and anything the classifier
 * works out afresh (an auto kind, the review reason, the merchant key).
 * Returns 1 when the old row was retired, 0 when either row is missing.
 */
export function retireTransaction(oldId, newId) {
  if (!oldId || !newId || oldId === newId) return 0;
  const old = db.prepare('SELECT * FROM transactions WHERE id = ?').get(oldId);
  const fresh = db.prepare('SELECT * FROM transactions WHERE id = ?').get(newId);
  if (!old || !fresh) return 0;
  const set = {};
  if (old.category_source && !fresh.category_source) {
    set.category = old.category;
    set.category_source = old.category_source;
    set.category_original = fresh.category;
    if (old.subcategory != null && fresh.subcategory == null) set.subcategory = old.subcategory;
  }
  if ((old.kind_source === 'user' || old.kind_source === 'rule') && fresh.kind_source !== 'user') {
    set.kind = old.kind;
    set.kind_source = old.kind_source;
  }
  // pair_id isn't carried: the classifier recomputes pairs on every run.
  for (const col of ['subcategory', 'note', 'reversal_of', 'split_of']) {
    if (fresh[col] == null && old[col] != null && !(col in set)) set[col] = old[col];
  }
  if (old.excluded && !fresh.excluded) set.excluded = old.excluded;
  const cols = Object.keys(set);
  if (cols.length) {
    db.prepare(`UPDATE transactions SET ${cols.map((c) => `${c} = @${c}`).join(', ')} WHERE id = @__id`).run({ ...set, __id: newId });
  }
  // A one-transaction rule follows its purchase; if the new copy somehow has
  // its own already, that one wins.
  const hasOwn = db.prepare(`SELECT 1 FROM category_rules WHERE match_type = 'transaction' AND pattern = ?`).get(newId);
  if (hasOwn) db.prepare(`DELETE FROM category_rules WHERE match_type = 'transaction' AND pattern = ?`).run(oldId);
  else db.prepare(`UPDATE category_rules SET pattern = ? WHERE match_type = 'transaction' AND pattern = ?`).run(newId, oldId);
  for (const col of ['reversal_of', 'split_of']) {
    db.prepare(`UPDATE transactions SET ${col} = ? WHERE ${col} = ?`).run(newId, oldId);
  }
  return db.prepare('DELETE FROM transactions WHERE id = ?').run(oldId).changes;
}

const txKey = (r) => `${r.date}|${Number(r.amount).toFixed(2)}|${r.name}`;
const looseTxKey = (r) => `${r.date}|${Number(r.amount).toFixed(2)}`;
const invKey = (r) => `${r.date}|${Number(r.amount).toFixed(2)}|${Number(r.quantity || 0).toFixed(6)}|${r.type}`;

// Pair new rows with old ones by key, one for one, remembering how many new
// rows of each key were already used so an old row is never matched twice.
// With `looseKeyOf`, rows still unpaired after that are paired on the looser
// key too — but only where exactly one old and one new row share it, so a
// description Plaid has since renamed ("AMZN Mktp US*2K3" → "Amazon") still
// finds its twin without guessing between two candidates.
function pairUp(kind, accountId, oldRows, newRows, keyOf, paired, looseKeyOf = null) {
  const group = (rows, key) => {
    const m = new Map();
    for (const r of rows) { const k = key(r); if (!m.has(k)) m.set(k, []); m.get(k).push(r); }
    return m;
  };
  const tagOf = (r) => `${kind}|${accountId}|${keyOf(r)}`;
  const olds = group(oldRows, keyOf);
  const pairs = [];
  const unpairedNew = [];
  const usedOld = new Set();
  for (const [k, list] of group(newRows, keyOf)) {
    const tag = `${kind}|${accountId}|${k}`;
    const done = paired[tag] || 0;
    const available = olds.get(k) || [];
    const n = Math.max(0, Math.min(available.length, list.length - done));
    for (let i = 0; i < n; i++) { pairs.push({ old: available[i], fresh: list[done + i] }); usedOld.add(available[i]); }
    if (n > 0) paired[tag] = done + n;
    unpairedNew.push(...list.slice(done + n));
  }
  if (looseKeyOf) {
    const looseOld = group(oldRows.filter((r) => !usedOld.has(r)), looseKeyOf);
    for (const [k, list] of group(unpairedNew, looseKeyOf)) {
      const candidates = looseOld.get(k) || [];
      if (list.length !== 1 || candidates.length !== 1) continue;
      pairs.push({ old: candidates[0], fresh: list[0] });
      paired[tagOf(list[0])] = (paired[tagOf(list[0])] || 0) + 1;
    }
  }
  return pairs;
}

/**
 * After a successful sync of `itemId`: if it was relinked, retire the old copies
 * of whatever the new connection has re-sent. Returns how many were removed.
 * @param {{ historyStatus?: string|null, investmentsReady?: boolean }} progress  from syncItem
 */
export function continueRelink(itemId, { historyStatus = null, investmentsReady = false } = {}) {
  const raw = getSetting(PENDING_KEY(itemId));
  if (!raw) return 0;
  let state;
  try { state = JSON.parse(raw); } catch { clearPending(itemId); return 0; }
  // Two histories arrive separately: transactions by /transactions/sync's own
  // status, investments once /investments/transactions/get stops answering
  // PRODUCT_NOT_READY. Pairing goes on until both are in.
  state.txDone ||= historyStatus === 'HISTORICAL_UPDATE_COMPLETE';
  state.invDone ||= investmentsReady;
  const oldTx = new Set(state.oldTx);
  const oldInv = new Set(state.oldInv);
  let removed = 0;
  db.transaction(() => {
    for (const accountId of state.accountIds) {
      // Split parts are pieces FinStore made, never rows the bank sent: they
      // take no part in pairing (they follow their parent).
      const txRows = db.prepare('SELECT rowid, id, date, amount, name FROM transactions WHERE account_id = ? AND split_of IS NULL ORDER BY rowid').all(accountId);
      // The rename-tolerant pass judges "the only one that day for that
      // amount" — which is only true of the complete re-download, so it waits.
      const pairs = pairUp('tx', accountId, txRows.filter((r) => oldTx.has(r.id)), txRows.filter((r) => !oldTx.has(r.id)), txKey, state.paired,
        state.txDone ? looseTxKey : null);
      for (const { old, fresh } of pairs) {
        // The new copy keeps what was decided about the old one, and whatever
        // pointed at the old copy now points at the new one.
        removed += retireTransaction(old.id, fresh.id);
        oldTx.delete(old.id);
      }
      const invRows = db.prepare('SELECT rowid, id, date, amount, quantity, type FROM investment_transactions WHERE account_id = ? ORDER BY rowid').all(accountId);
      const invNew = invRows.filter((r) => !oldInv.has(r.id) && !IMPORTED_ID.test(r.id));
      for (const { old } of pairUp('inv', accountId, invRows.filter((r) => oldInv.has(r.id)), invNew, invKey, state.paired)) {
        removed += db.prepare('DELETE FROM investment_transactions WHERE id = ?').run(old.id).changes;
        oldInv.delete(old.id);
      }
    }
    state.oldTx = [...oldTx];
    state.oldInv = [...oldInv];
    const age = (Date.parse(`${today()}T00:00:00Z`) - Date.parse(`${state.since}T00:00:00Z`)) / 86400000;
    if ((state.txDone && state.invDone) || age > GIVE_UP_DAYS) clearPending(itemId);
    else setSetting(PENDING_KEY(itemId), JSON.stringify(state));
  })();
  return removed;
}

export const relinkPending = (itemId) => !!getSetting(PENDING_KEY(itemId));

/** Stop syncing, keep history. Returns the token to hand back to Plaid. */
export function disconnectItem(itemId) {
  const item = db.prepare('SELECT * FROM items WHERE id = ? AND is_demo = 0 AND is_manual = 0').get(itemId);
  if (!item) throw notFound('No linked institution with that id.');
  const day = today();
  db.transaction(() => {
    db.prepare(`UPDATE items SET status = 'disconnected', status_detail = 'Disconnected — history kept.', access_token = NULL,
      tx_cursor = NULL, next_retry_at = NULL WHERE id = ?`).run(item.id);
    const open = db.prepare('SELECT id FROM accounts WHERE item_id = ? AND closed_at IS NULL').all(item.id);
    for (const a of open) {
      db.prepare('UPDATE accounts SET closed_at = ?, balance_current = 0, balance_available = NULL WHERE id = ?').run(day, a.id);
      db.prepare(`INSERT OR REPLACE INTO balance_snapshots (account_id, date, balance, source) VALUES (?, ?, 0, 'closed')`).run(a.id, day);
    }
    clearPending(item.id);
  })();
  return item.access_token;
}
