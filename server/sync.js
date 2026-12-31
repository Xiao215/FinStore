import db from './db.js';
import { applyAllRules } from './rules.js';
import { getPlaid } from './plaid.js';
import { reconstructInvestmentHistory } from './reconstruct.js';
import { continueRelink, retireTransaction } from './relink.js';
import { replaceImportedTwins } from './importcsv.js';
import { today, addDays } from './analytics.js';
import { notifyAfterSync } from './notify.js';
import { seedSecuritiesMaster } from './securities.js';
import { syncLiabilities } from './liabilities.js';

// Statements are prepared per call, never cached at module scope — switchDb
// (login/logout/env change) replaces the connection under the db proxy, and a
// cached statement would keep writing to the OLD environment's file.
//
// Plaid sends `current: null` when it doesn't know the balance (some
// institutions, some account types, a bad day at the bank). Unknown is not
// zero: a zero would read as the account being emptied, draw a cliff in the
// net-worth chart and anchor the reconstructed history on it. So a null keeps
// the last balance FinStore had, and writes no snapshot for today. The column
// is NOT NULL, so an account Plaid has never given a balance for starts at 0
// with no snapshot behind it — nothing in the history claims that figure.
const upsertAccount = { run: (...a) => db.prepare(`
  INSERT INTO accounts (item_id, plaid_account_id, name, official_name, mask, type, subtype, currency, balance_current, balance_available, credit_limit, updated_at)
  VALUES (@item_id, @plaid_account_id, @name, @official_name, @mask, @type, @subtype, @currency, COALESCE(@balance_current, 0), @balance_available, @credit_limit, datetime('now'))
  ON CONFLICT(plaid_account_id) DO UPDATE SET
    name = excluded.name, official_name = excluded.official_name, mask = excluded.mask,
    type = excluded.type, subtype = excluded.subtype, currency = excluded.currency,
    balance_current = COALESCE(@balance_current, accounts.balance_current), balance_available = excluded.balance_available,
    credit_limit = excluded.credit_limit, updated_at = excluded.updated_at`).run(...a) };

const snap = { run: (...a) => db.prepare('INSERT OR REPLACE INTO balance_snapshots (account_id, date, balance) VALUES (?, ?, ?)').run(...a) };

// A row Plaid re-sends as `modified` brings the bank's category again. Where
// a rule, a person or a matched refund already chose the category, the bank's
// new answer becomes the original (what deleting the rule restores) instead of
// overwriting the choice.
const upsertTx = { run: (...a) => db.prepare(`
  INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, category_detail, pending)
  VALUES (@id, @account_id, @date, @name, @merchant, @amount, @currency, @category, @category_detail, @pending)
  ON CONFLICT(id) DO UPDATE SET
    account_id = excluded.account_id, date = excluded.date, name = excluded.name, merchant = excluded.merchant,
    amount = excluded.amount, currency = excluded.currency,
    category = CASE WHEN transactions.category_source IS NULL THEN excluded.category ELSE transactions.category END,
    category_original = CASE WHEN transactions.category_source IS NULL THEN transactions.category_original ELSE excluded.category END,
    category_detail = excluded.category_detail, pending = excluded.pending`).run(...a) };

const currencyOf = (obj, fallback = 'USD') => obj?.iso_currency_code || obj?.unofficial_currency_code || fallback;

function accountIdMap(itemRowId) {
  const map = new Map();
  for (const a of db.prepare('SELECT id, plaid_account_id, type, currency FROM accounts WHERE item_id = ?').all(itemRowId)) {
    map.set(a.plaid_account_id, a);
  }
  return map;
}

// ---------- holdings: one position per security ----------
// Plaid's holding rows carry `quantity`, `institution_value`, `cost_basis` and,
// for equities at some custodians, `vested_quantity` / `vested_value`. Stock-
// plan custodians return SEVERAL rows for one security — vested, unvested, and
// sometimes a running total that is a superset of the others (including units
// long since sold). Nothing in a row says which kind it is: there is no lot id,
// no "aggregate" flag, and the total's vested fields are not reliably set. So
// the vested/unvested split is read from the vested fields where Plaid gives
// them, and the running total has to be recognised by its arithmetic:
//
//   - A row whose quantity equals the sum of two or more siblings, or holds
//     MORE than all its siblings combined, is either a total (the custodian's
//     three-row shape) or simply a real lot that happens to be that size
//     (lots of 50, 25 and 25). The account's own balance, which the
//     institution computes from what it actually holds, decides: whichever
//     reading lands closer to it wins, security by security.
//   - With no balance to check against, a row equal to or above two or more
//     siblings is taken as a total (the three-row shape seen in practice) and
//     one beside a single row is kept (two lots is ordinary; dropping the
//     larger one would lose most of a position).
//
// Vesting fields left null beside a row that reports vesting are a second
// ambiguity. They can be an ESPP purchase beside RSU grants (owned outright)
// or the unvested slice of a grant whose custodian only fills the vested row.
// With a balance, both readings are compared like the total/lot question.
// Without one, a null row that carries a cost basis is read as a purchase
// (owned), and one without as a grant not yet delivered (unvested): units
// nobody has paid for have no cost basis.
//
// What is stored: `quantity`/`value` are what the person owns now (vested);
// `unvested_quantity`/`unvested_value` are explicit — 0 when the custodian
// reports vesting and nothing is unvested, null when it doesn't report vesting
// at all (unknown, so everything counts as owned).
const EPS = 1e-6;
const unreported = (r) => r.vested_value == null;
const reportsVesting = (rows) => rows.some((r) => (r.vested_value || 0) > 0);
// How to read a null-vested row: 'vested', 'unvested', or 'auto' (by its cost
// basis, as above).
function foldGroup(rows, nullAs = 'auto', fallbackCurrency = 'USD') {
  // Vesting is only trusted when the custodian actually reports it: cash rows
  // carry vested_value == value with vested_quantity 0, so value is the signal.
  // Without any vested row the split is unknowable — everything counts as
  // owned (a brokerage that sends zeros in the vested fields must not read as
  // holding nothing).
  const reports = reportsVesting(rows);
  const nullOwned = (r) => (nullAs === 'auto' ? (r.cost_basis || 0) > 0 : nullAs === 'vested');
  const own = reports ? rows.filter((r) => (unreported(r) ? nullOwned(r) : r.vested_value > 0)) : rows;
  const qtyOf = (r) => (reports && !unreported(r) && (r.vested_quantity || 0) > 0 ? r.vested_quantity : (r.quantity || 0));
  const valOf = (r) => (reports && !unreported(r) ? r.vested_value : (r.institution_value || 0));
  const quantity = own.reduce((s, r) => s + qtyOf(r), 0);
  const value = own.reduce((s, r) => s + valOf(r), 0);
  const allQty = rows.reduce((s, r) => s + (r.quantity || 0), 0);
  const allVal = rows.reduce((s, r) => s + (r.institution_value || 0), 0);
  const costRows = own.filter((r) => r.cost_basis != null);
  const unvQ = Math.max(0, allQty - quantity);
  const unvV = Math.max(0, allVal - value);
  return {
    security_id: rows[0].security_id,
    currency: currencyOf(rows[0], fallbackCurrency),
    quantity, value,
    cost_basis: costRows.length ? costRows.reduce((s, r) => s + r.cost_basis, 0) : null,
    unvested_quantity: reports ? (unvV > 0.005 ? unvQ : 0) : null,
    unvested_value: reports ? (unvV > 0.005 ? unvV : 0) : null,
  };
}

// Every reading of one set of rows: the default ('auto') first, then the two
// fixed readings of null-vested rows where there are any.
function readings(rows, fallbackCurrency = 'USD') {
  const out = [foldGroup(rows, 'auto', fallbackCurrency)];
  if (!reportsVesting(rows) || !rows.some(unreported)) return out;
  const seen = new Set([JSON.stringify(out[0])]);
  for (const nullAs of ['vested', 'unvested']) {
    const f = foldGroup(rows, nullAs, fallbackCurrency);
    const k = JSON.stringify(f);
    if (!seen.has(k)) { seen.add(k); out.push(f); }
  }
  return out;
}

export function foldHoldings(holdings, { balance = null, currency = 'USD' } = {}) {
  const groups = new Map();
  for (const h of holdings) {
    if (!groups.has(h.security_id)) groups.set(h.security_id, []);
    groups.get(h.security_id).push(h);
  }
  // Per security, every way to read it, the default first: with or without a
  // row that may be a total, and each reading of null vesting fields.
  const options = [];
  for (const rows of groups.values()) {
    if (rows.length < 2) { options.push(readings(rows, currency)); continue; }
    const top = rows.reduce((m, r) => ((r.quantity || 0) > (m.quantity || 0) ? r : m));
    const others = rows.filter((r) => r !== top);
    const rest = others.reduce((s, r) => s + (r.quantity || 0), 0);
    const q = top.quantity || 0;
    if (q < rest - EPS * Math.max(1, q) || (others.length === 1 && Math.abs(q - rest) <= EPS * Math.max(1, q))) {
      options.push(readings(rows, currency)); // twin lots, or no superset
    } else {
      // A total (exact or a superset) or a real lot: the balance decides.
      const drop = readings(others, currency);
      const keep = readings(rows, currency);
      options.push(others.length >= 2 ? [...drop, ...keep] : [...keep, ...drop]);
    }
  }
  const byDefault = options.map((o) => o[0]);
  const combos = options.reduce((n, o) => n * o.length, 1);
  if (combos === 1 || balance == null || !Number.isFinite(balance)) return byDefault;

  // Closer to the balance wins, measured against what is owned or against
  // owned plus unvested (custodians differ on which their balance is). Each
  // security is read on its own (every combination, up to 1,024 of them;
  // beyond that each security's alternatives one at a time), and the default
  // stands unless another reading is closer by at least a cent.
  const miss = (positions) => {
    const own = positions.reduce((s, p) => s + p.value, 0);
    const all = own + positions.reduce((s, p) => s + (p.unvested_value || 0), 0);
    return Math.min(Math.abs(balance - own), Math.abs(balance - all));
  };
  const candidates = [];
  if (combos <= 1024) {
    for (let c = 0; c < combos; c++) {
      let k = c;
      candidates.push(options.map((o) => { const x = o[k % o.length]; k = Math.floor(k / o.length); return x; }));
    }
  } else {
    options.forEach((o, i) => o.slice(1).forEach((x) => candidates.push(byDefault.map((d, j) => (j === i ? x : d)))));
  }
  let best = byDefault;
  let bestMiss = miss(byDefault);
  for (const positions of candidates) {
    const m = miss(positions);
    if (bestMiss - m >= 0.01) { best = positions; bestMiss = m; }
  }
  return best;
}

export async function syncItem(item) {
  const plaid = getPlaid();
  const token = item.access_token;

  // 0. Institution logo + brand color (cosmetic, unbilled; retried until Plaid has one)
  if (!item.logo && item.institution_id) {
    try {
      const { data } = await plaid.institutionsGetById({
        institution_id: item.institution_id,
        country_codes: ['US', 'CA'],
        options: { include_optional_metadata: true },
      });
      if (data.institution?.logo || data.institution?.primary_color) {
        db.prepare('UPDATE items SET logo = ?, primary_color = ? WHERE id = ?')
          .run(data.institution.logo || null, data.institution.primary_color || null, item.id);
      }
    } catch { /* cosmetic only — never fail a sync over a logo */ }
  }

  // 1. Accounts + balances (+ today's snapshot).
  // Deliberately /accounts/get, NOT /accounts/balance/get: the latter is the billed
  // Balance product ($0.10/call) that forces a live pull from the bank. accountsGet
  // returns Plaid's cached balances — refreshed on the Transactions update cycle,
  // which is plenty for a once-a-day net-worth snapshot — and costs nothing.
  const { data: acctData } = await plaid.accountsGet({ access_token: token });
  db.transaction(() => {
    for (const a of acctData.accounts) {
      upsertAccount.run({
        item_id: item.id,
        plaid_account_id: a.account_id,
        name: a.name,
        official_name: a.official_name,
        mask: a.mask,
        type: a.type,
        subtype: a.subtype,
        currency: currencyOf(a.balances, 'USD'),
        balance_current: a.balances.current ?? null,
        balance_available: a.balances.available,
        credit_limit: a.balances.limit,
      });
    }
    const idMap = accountIdMap(item.id);
    for (const a of acctData.accounts) {
      if (a.balances.current == null) continue;
      const acct = idMap.get(a.account_id);
      if (acct) snap.run(acct.id, today(), a.balances.current);
    }
    // An account the institution no longer returns is closed (or was moved to a
    // different login). Its history stays; from today it holds nothing, so it
    // stops counting everywhere a balance is read without each reader having to
    // know about closing. One that comes back is reopened by the upsert above,
    // which writes its real balance again.
    const returned = new Set(acctData.accounts.map((a) => a.account_id));
    for (const [plaidId, a] of idMap) {
      if (returned.has(plaidId)) {
        db.prepare('UPDATE accounts SET closed_at = NULL WHERE id = ? AND closed_at IS NOT NULL').run(a.id);
      } else if (acctData.accounts.length) {
        const closed = db.prepare(`UPDATE accounts SET closed_at = ?, balance_current = 0, balance_available = NULL
          WHERE id = ? AND closed_at IS NULL`).run(today(), a.id).changes;
        if (closed) db.prepare(`INSERT OR REPLACE INTO balance_snapshots (account_id, date, balance, source) VALUES (?, ?, 0, 'closed')`).run(a.id, today());
      }
    }
  })();
  const idMap = accountIdMap(item.id);

  // 2. Transactions (cursor-based sync)
  let cursor = item.tx_cursor || undefined;
  let hasMore = true;
  let historyStatus = null; // how much of the item's history Plaid has sent so far
  // A purchase changes id twice in its life here: pending to posted, and (for
  // a bank that was also imported from CSV) imported row to feed row. Either
  // way the old row goes, and whatever the person decided about it — category,
  // kind, note, exclusion, a one-transaction rule — has to move to the new one
  // before it does. Plaid can send a posted row and the removal of its pending
  // row in different pages of one sync, in either order, so removals are held
  // until every page is in and the carry-over runs first.
  const postedFor = new Map(); // pending id -> the posted row that replaces it
  const removed = new Set();
  const arrived = new Set();   // posted feed rows written this sync
  const buffered = [];         // written atomically only once all pages succeed
  while (hasMore) {
    const { data } = await plaid.transactionsSync({ access_token: token, cursor, count: 500 });
    for (const t of [...data.added, ...data.modified]) {
      const acct = idMap.get(t.account_id);
      if (!acct) continue;
      // Sent again after a removal in an earlier page: it's back.
      removed.delete(t.transaction_id);
      if (!t.pending) {
        arrived.add(t.transaction_id);
        if (t.pending_transaction_id) postedFor.set(t.pending_transaction_id, t.transaction_id);
      }
      buffered.push({
        id: t.transaction_id,
        account_id: acct.id,
        date: t.authorized_date || t.date,
        name: t.name,
        merchant: t.merchant_name || t.name,
        amount: t.amount,
        currency: currencyOf(t, acct.currency || 'USD'),
        category: t.personal_finance_category?.primary || null,
        category_detail: t.personal_finance_category?.detailed || null,
        pending: t.pending ? 1 : 0,
      });
    }
    for (const r of data.removed) removed.add(r.transaction_id);
    cursor = data.next_cursor;
    hasMore = data.has_more;
    historyStatus = data.transactions_update_status || historyStatus;
  }
  db.transaction(() => {
    for (const row of buffered) upsertTx.run(row);
    // Pending to posted. The pending row may already be gone (removed in an
    // earlier sync) or not removed yet (Plaid sends that next time); when it
    // is still here it goes now, its decisions on the posted row.
    for (const [pendingId, postedId] of postedFor) retireTransaction(pendingId, postedId);
    const del = db.prepare('DELETE FROM transactions WHERE id = ?');
    for (const id of removed) del.run(id);
    // Imported to feed: a statement imported before the bank was linked (or
    // before the feed reached back that far) holds rows the feed now sends.
    replaceImportedTwins([...arrived]);
    db.prepare('UPDATE items SET tx_cursor = ? WHERE id = ?').run(cursor, item.id);
  })();

  // Check granted products once via free /item/get before touching optional
  // products (investments, liabilities) — calling an un-granted product on
  // Plaid can dynamically activate and bill it.
  const hasInvestments = [...idMap.values()].some((a) => a.type === 'investment');
  let itemMeta = null;
  let investmentsGranted = hasInvestments;
  if (hasInvestments && typeof plaid.itemGet === 'function') {
    try {
      const { data: itemData } = await plaid.itemGet({ access_token: token });
      itemMeta = itemData;
      const it = itemData?.item || {};
      const products = [...(it.products || []), ...(it.billed_products || [])];
      if (products.length) investmentsGranted = products.includes('investments');
    } catch { /* fall through — syncLiabilities handles its own errors */ }
  }

  // 3. Investment holdings (only when the item actually has investment accounts
  //    and the investments product is granted).
  const balanceOf = new Map(acctData.accounts.map((a) => [a.account_id, a.balances?.current ?? null]));
  if (investmentsGranted) {
    try {
      const { data } = await plaid.investmentsHoldingsGet({ access_token: token });
      // Delete-then-insert, as one transaction: anything that throws halfway
      // (a malformed row, a constraint) would otherwise leave the accounts with
      // no holdings at all — a brokerage worth nothing until the next good sync.
      // Rolled back, they keep yesterday's holdings instead.
      db.transaction(() => {
        const upsertSec = db.prepare(`INSERT OR REPLACE INTO securities (id, ticker, name, type, close_price, currency) VALUES (?, ?, ?, ?, ?, ?)`);
        for (const s of data.securities) {
          upsertSec.run(s.security_id, s.ticker_symbol, s.name, s.type, s.close_price, currencyOf(s, 'USD'));
        }
        const invIds = [...idMap.values()].filter((a) => a.type === 'investment').map((a) => a.id);
        if (invIds.length) {
          db.prepare(`DELETE FROM holdings WHERE account_id IN (${invIds.map(() => '?').join(',')})`).run(...invIds);
        }
        const insHold = db.prepare(`INSERT OR REPLACE INTO holdings (account_id, security_id, quantity, value, cost_basis, currency, unvested_quantity, unvested_value) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
        const byAccount = new Map();
        for (const h of data.holdings) {
          const acct = idMap.get(h.account_id);
          if (!acct) continue;
          if (!byAccount.has(acct.id)) byAccount.set(acct.id, { rows: [], balance: balanceOf.get(h.account_id) ?? null, currency: acct.currency || 'USD' });
          byAccount.get(acct.id).rows.push(h);
        }
        for (const [acctId, { rows, balance, currency }] of byAccount) {
          for (const p of foldHoldings(rows, { balance, currency })) {
            insHold.run(acctId, p.security_id, p.quantity, p.value, p.cost_basis, p.currency, p.unvested_quantity, p.unvested_value);
          }
        }
      })();
    } catch (e) {
      const code = e?.response?.data?.error_code;
      if (!code || !['PRODUCTS_NOT_SUPPORTED', 'PRODUCT_NOT_READY', 'NO_INVESTMENT_ACCOUNTS', 'INVALID_PRODUCT'].includes(code)) throw e;
    }
  }

  // 4. Investment transactions — the raw material for reconstructing pre-FinStore
  // history. Only fetched for items that hold investment accounts with the
  // investments product granted.
  // Whether this item's investment history has arrived (or never will): a new
  // link answers PRODUCT_NOT_READY for a while. relink.js waits on it.
  let investmentsReady = !investmentsGranted;
  if (investmentsGranted) {
    try {
      const end = today();
      const start = addDays(end, -730);
      const upsertInvTx = db.prepare(`
        INSERT INTO investment_transactions
          (id, account_id, security_id, date, type, subtype, quantity, price, amount, fees, name, currency)
        VALUES (@id, @account_id, @security_id, @date, @type, @subtype, @quantity, @price, @amount, @fees, @name, @currency)
        ON CONFLICT(id) DO UPDATE SET
          quantity = excluded.quantity, price = excluded.price, amount = excluded.amount,
          fees = excluded.fees, date = excluded.date, name = excluded.name`);
      const upsertSec = db.prepare(
        `INSERT OR REPLACE INTO securities (id, ticker, name, type, close_price, currency) VALUES (?, ?, ?, ?, ?, ?)`
      );
      let offset = 0, total = 1;
      const bufferedSec = [];
      const bufferedInvTx = [];
      while (offset < total) {
        const { data } = await plaid.investmentsTransactionsGet({
          access_token: token, start_date: start, end_date: end,
          options: { count: 500, offset },
        });
        total = data.total_investment_transactions;
        for (const s of data.securities) bufferedSec.push(s);
        for (const t of data.investment_transactions) {
          const acct = idMap.get(t.account_id);
          if (!acct) continue;
          bufferedInvTx.push({
            id: t.investment_transaction_id,
            account_id: acct.id,
            security_id: t.security_id,
            date: t.date,
            type: t.type,
            subtype: t.subtype,
            quantity: t.quantity,
            price: t.price,
            amount: t.amount,
            fees: t.fees,
            name: t.name,
            currency: currencyOf(t, acct.currency || 'USD'),
          });
        }
        if (!data.investment_transactions.length) break;
        offset += data.investment_transactions.length;
      }
      db.transaction(() => {
        for (const s of bufferedSec) {
          upsertSec.run(s.security_id, s.ticker_symbol, s.name, s.type, s.close_price, currencyOf(s, 'USD'));
        }
        for (const row of bufferedInvTx) upsertInvTx.run(row);
      })();
      investmentsReady = true;
    } catch (e) {
      const code = e?.response?.data?.error_code;
      if (!code || !['PRODUCTS_NOT_SUPPORTED', 'PRODUCT_NOT_READY', 'NO_INVESTMENT_ACCOUNTS', 'INVALID_PRODUCT'].includes(code)) throw e;
      investmentsReady = code !== 'PRODUCT_NOT_READY';
    }
  }

  // 5. Liabilities: rates, minimums and due dates for cards and loans, from
  // items that were granted the product. Never fails the sync; a bank that
  // doesn't offer it is recorded as such (liabilities.js).
  await syncLiabilities(plaid, item, idMap, itemMeta);

  db.prepare(`UPDATE items SET last_sync = datetime('now') WHERE id = ?`).run(item.id);
  return { historyStatus, investmentsReady };
}

// ---------- what a failure means ----------
// A sync can fail because the bank wants the person to sign in again (nothing
// to do but ask them), because something between here and the bank is down
// (try again later, say nothing alarming), or for a reason neither covers. The
// old status was the raw error glued to "error: ", so a DNS hiccup on a laptop
// waking up read exactly like a revoked login, and both stayed until the next
// day's run.
const REAUTH_CODES = new Set([
  'ITEM_LOGIN_REQUIRED', 'PENDING_EXPIRATION', 'PENDING_DISCONNECT', 'ITEM_LOCKED', 'INVALID_CREDENTIALS',
  'INSUFFICIENT_CREDENTIALS', 'INVALID_MFA', 'INVALID_UPDATED_USERNAME', 'USER_SETUP_REQUIRED',
  'MFA_NOT_SUPPORTED', 'NO_ACCOUNTS', 'ACCESS_NOT_GRANTED',
]);
const TRANSIENT_CODES = new Set([
  'INTERNAL_SERVER_ERROR', 'PLANNED_MAINTENANCE', 'INSTITUTION_DOWN', 'INSTITUTION_NOT_RESPONDING',
  'INSTITUTION_NOT_AVAILABLE', 'INSTITUTION_NO_LONGER_SUPPORTED_TEMPORARILY', 'RATE_LIMIT_EXCEEDED',
  'TRANSACTIONS_LIMIT', 'ACCOUNTS_LIMIT', 'PRODUCT_NOT_READY', 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION',
]);
const GONE_CODES = new Set(['ITEM_NOT_FOUND', 'USER_PERMISSION_REVOKED', 'INVALID_ACCESS_TOKEN']);
const NETWORK_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNABORTED', 'EPIPE']);

export function classifySyncError(e) {
  const data = e?.response?.data;
  const code = data?.error_code || e?.code || null;
  const httpStatus = e?.response?.status;
  // The connection itself is gone (deleted at the bank or by Plaid). Signing
  // in again can't repair it; Reconnect starts a fresh link that takes the old
  // item over (see relink.js).
  if (code && GONE_CODES.has(code)) {
    return { status: 'error', code, detail: 'This connection was closed at the bank or by Plaid. Reconnect links it again and keeps its history.' };
  }
  if (code && REAUTH_CODES.has(code)) {
    return { status: 'reauth', code, detail: 'The bank needs you to sign in again.' };
  }
  // A request that went out and got no answer (axios marks it). A bare
  // exception from FinStore's own code is NOT that — retrying a bug every 15
  // minutes would only hide it behind "Couldn't reach Plaid".
  const noAnswer = !e?.response && (e?.isAxiosError || e?.request != null);
  if ((code && (TRANSIENT_CODES.has(code) || NETWORK_CODES.has(code))) || httpStatus >= 500 || httpStatus === 429 || noAnswer) {
    const detail = NETWORK_CODES.has(code) || noAnswer
      ? 'Couldn\'t reach Plaid. FinStore will try again.'
      : 'The bank or Plaid is temporarily unavailable. FinStore will try again.';
    return { status: 'retrying', code, detail };
  }
  return { status: 'error', code, detail: data?.display_message || data?.error_message || e?.message || 'Sync failed.' };
}

// Retries back off from 15 minutes, doubling, to at most 4 hours; the next
// daily run tries again regardless.
export const retryDelayMs = (failCount) => Math.min(4 * 3600_000, 15 * 60_000 * 2 ** Math.max(0, failCount - 1));

function recordOutcome(item, outcome, now) {
  if (outcome.ok) {
    db.prepare(`UPDATE items SET status = 'ok', status_detail = NULL, fail_count = 0, next_retry_at = NULL, last_attempt = ? WHERE id = ?`)
      .run(now.toISOString(), item.id);
    return;
  }
  const fails = (item.fail_count || 0) + 1;
  const next = outcome.status === 'retrying' ? new Date(now.getTime() + retryDelayMs(fails)).toISOString() : null;
  db.prepare('UPDATE items SET status = ?, status_detail = ?, fail_count = ?, next_retry_at = ?, last_attempt = ? WHERE id = ?')
    .run(outcome.status, outcome.detail, fails, next, now.toISOString(), item.id);
}

// One sync at a time. A click on Sync while one runs used to start a second
// pass over the same items and cursors, and two investment reconstructions
// deleting and rewriting the same rows. A caller arriving mid-sync waits for
// the run in flight; if that run covered fewer institutions than it asked
// for, a second run follows for the rest.
let inFlight = null; // { promise, ids: Set<number> } — the items that run actually picked

const selectItems = ({ only = null, auto = false } = {}) => {
  let items = db.prepare(`SELECT * FROM items WHERE is_demo = 0 AND is_manual = 0 AND access_token IS NOT NULL AND status != 'disconnected'`).all();
  if (only) items = items.filter((i) => only.includes(i.id));
  if (auto) items = items.filter((i) => i.status !== 'reauth');
  return items;
};

/**
 * @param {object} opts
 * @param {number[]} [opts.only]   item ids to sync (a retry, a new link); default all linked items
 * @param {boolean} [opts.auto]    scheduled: skip items waiting on the person to sign in
 * @param {boolean} [opts.fresh]   never join a run in flight: the item just changed (linked,
 *                                 signed in again) and a run that started earlier read it as it was
 */
export function syncAll(opts = {}) {
  if (inFlight) {
    // Covered only if the running pass picked every item this caller would
    // pick now. "All items" as a promise is not enough: an item linked a
    // second after the pass started isn't in it.
    const covers = !opts.fresh && selectItems(opts).every((i) => inFlight.ids.has(i.id));
    return covers ? inFlight.promise : inFlight.promise.catch(() => {}).then(() => syncAll({ ...opts, fresh: false }));
  }
  const items = selectItems(opts);
  const promise = runSync(items, opts).finally(() => { inFlight = null; });
  inFlight = { promise, ids: new Set(items.map((i) => i.id)) };
  return promise;
}

// Resolves once no sync is running. Callers that rewrite an item (relink.js)
// wait here and then act synchronously, so no pass can be halfway through it.
export async function syncIdle() {
  while (inFlight) await inFlight.promise.catch(() => {});
}

async function runSync(items, { now = () => new Date() } = {}) {
  const results = [];
  for (const item of items) {
    try {
      const progress = await syncItem(item);
      recordOutcome(item, { ok: true }, now());
      // A relinked item's re-sent history replaces the old copies (relink.js),
      // before rules run so a one-transaction rule moved to its new copy applies.
      continueRelink(item.id, progress);
      results.push({ itemId: item.id, institution: item.institution_name, ok: true });
    } catch (e) {
      const outcome = classifySyncError(e);
      recordOutcome(item, outcome, now());
      if (outcome.status === 'error') console.error(`[FinStore] sync ${item.institution_name}:`, e?.response?.data || e?.message);
      results.push({ itemId: item.id, institution: item.institution_name, ok: false, status: outcome.status, error: outcome.detail, code: outcome.code });
    }
  }
  // Nothing new arrived, so there is nothing to rebuild or tell.
  if (!results.some((r) => r.ok)) return { results, reconstructed: 0, recategorised: 0, investmentHistory: null };
  const reconstructed = backfillBalanceHistory();
  // Newly arrived transactions inherit the corrections their older siblings
  // already got — a rule that only applied once would decay with every sync.
  const { updated: recategorised } = applyAllRules();
  let investmentHistory = null;
  try {
    investmentHistory = await reconstructInvestmentHistory();
  } catch (e) {
    investmentHistory = { error: e.message };
  }
  // Securities that arrived in this sync get their master row (securities.js).
  // Readers resolve a missing row the same way, so a failure here costs
  // nothing but the editor's list; it must not fail the sync.
  try {
    seedSecuritiesMaster();
  } catch (e) {
    console.error('[FinStore] seeding the securities master after sync failed:', e.message);
  }
  // Every sync, manual or scheduled, ends here — so this is the one place that
  // decides whether anything new is worth telling. The new rows are written
  // before this line returns; handing them to the OS carries on in the
  // background rather than holding up the response, and nothing in it throws.
  notifyAfterSync();
  return { results, reconstructed, recategorised, investmentHistory };
}

// Items whose last failure was transient and whose wait is over.
export function itemsDueForRetry(now = new Date()) {
  return db.prepare(`SELECT id FROM items WHERE is_demo = 0 AND is_manual = 0 AND status = 'retrying' AND next_retry_at IS NOT NULL AND next_retry_at <= ?`)
    .all(now.toISOString()).map((r) => r.id);
}

// Reconstruct past balances for cash & credit accounts by walking backwards from the
// earliest OBSERVED snapshot, un-applying each day's transactions. Plaid never provides
// historical balances; this derives them from transaction history instead. Reconstructed
// rows never overwrite observed ones (INSERT OR IGNORE, and we only write days strictly
// before the earliest real snapshot). Investments are excluded — reconstructing their
// value would need historical prices we don't have.
// `accountIds` narrows it to the accounts that changed (a CSV import redraws only
// the account it touched).
export function backfillBalanceHistory({ accountIds = null } = {}) {
  const accounts = db.prepare(`SELECT id, type FROM accounts WHERE type IN ('depository', 'credit')`).all()
    .filter((a) => !accountIds || accountIds.includes(a.id));
  const insert = db.prepare(`INSERT OR IGNORE INTO balance_snapshots (account_id, date, balance, source) VALUES (?, ?, ?, 'reconstructed')`);
  const clearReconstructed = db.prepare(`DELETE FROM balance_snapshots WHERE account_id = ? AND source = 'reconstructed'`);
  let written = 0;
  for (const a of accounts) {
    const anchor = db.prepare(`SELECT date, balance FROM balance_snapshots WHERE account_id = ? AND source != 'reconstructed' ORDER BY date LIMIT 1`).get(a.id);
    if (!anchor) continue;
    const days = db.prepare(`
      SELECT date, SUM(amount) AS total FROM transactions
      WHERE account_id = ? AND pending = 0 AND date <= ? AND split_of IS NULL
      GROUP BY date`).all(a.id, anchor.date); // a split's parts are pieces of a row already counted
    if (!days.length) {
      clearReconstructed.run(a.id);
      continue;
    }
    const byDate = new Map(days.map((t) => [t.date, t.total]));
    const earliest = days.reduce((m, t) => (t.date < m ? t.date : m), anchor.date);

    let bal = anchor.balance;
    const walk = db.transaction(() => {
      // Rebuild reconstructed days from scratch so newly arrived historical or
      // pending→posted transactions replace stale estimates cleanly.
      clearReconstructed.run(a.id);
      let dateStr = anchor.date;
      while (dateStr >= earliest) {
        // Un-apply this day's flows to get the previous day's closing balance.
        // Depository: amount > 0 = money out, so earlier balance was higher.
        // Credit: amount > 0 = purchase (more owed), so earlier balance was lower.
        const daySum = byDate.get(dateStr) || 0;
        bal = a.type === 'credit' ? bal - daySum : bal + daySum;
        const prevStr = addDays(dateStr, -1);
        if (prevStr < earliest) break;
        written += insert.run(a.id, prevStr, Math.round(bal * 100) / 100).changes;
        dateStr = prevStr;
      }
    });
    walk();
  }
  return written;
}

// In demo mode there's nothing to pull, but re-snapshot today so charts stay continuous.
// Demo accounts only: keyless mode can also mean "logged out with real data kept",
// and stamping stale real balances as fresh snapshots would corrupt real history.
export function demoSync() {
  for (const a of db.prepare('SELECT a.id, a.balance_current FROM accounts a JOIN items i ON i.id = a.item_id WHERE i.is_demo = 1').all()) {
    snap.run(a.id, today(), a.balance_current);
  }
  db.prepare(`UPDATE items SET last_sync = datetime('now') WHERE is_demo = 1`).run();
}
