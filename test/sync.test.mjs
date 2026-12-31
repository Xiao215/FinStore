// Syncing against a fake Plaid: a link made while a sync is running gets its own
// pass, a dead connection re-linked keeps its history without doubling it, a
// disconnected one stops syncing, and a refused database switch leaves the
// server on the old file. Demo database in a temp directory; no network.
//
//   npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-sync-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.FINSTORE_HOSTED = '1'; // no desktop notifications from a test run
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const { seedDemo } = await import('../server/demo.js');
const dbMod = await import('../server/db.js');
const db = dbMod.default;
const { useClientForTests } = await import('../server/plaid.js');
const { syncAll } = await import('../server/sync.js');
const { relinkItem, disconnectItem, relinkPending } = await import('../server/relink.js');
const { freshness } = await import('../server/freshness.js');
const { today } = await import('../server/analytics.js');
const { importCsv } = await import('../server/importcsv.js');
seedDemo();
db.prepare(`UPDATE items SET last_sync = datetime('now')`).run();

// ---------- a fake Plaid, keyed by access token ----------
const feeds = new Map(); // token -> { accounts, transactions, gate?: Promise }
const fake = {
  async accountsGet({ access_token }) {
    const f = feeds.get(access_token);
    if (!f) throw Object.assign(new Error('gone'), { isAxiosError: true, response: { status: 400, data: { error_code: 'ITEM_NOT_FOUND' } } });
    if (f.gate) await f.gate;
    return { data: { accounts: f.accounts } };
  },
  // A feed either has all its transactions at once, or `rounds`: what each
  // successive sync delivers, the way Plaid sends a new item's history.
  async transactionsSync({ access_token }) {
    const f = feeds.get(access_token);
    // `pages`: one /transactions/sync page per call, `more` chaining the
    // pages of one sync — the way Plaid splits a big update.
    if (f.pages?.length) {
      const p = f.pages.shift();
      return { data: { added: p.added || [], modified: p.modified || [], removed: (p.removed || []).map((id) => ({ transaction_id: id })),
        next_cursor: 'p', has_more: !!p.more } };
    }
    if (f.rounds) {
      const round = f.rounds.shift() || { added: [], status: 'HISTORICAL_UPDATE_COMPLETE' };
      return { data: { added: round.added, modified: [], removed: [], next_cursor: 'c', has_more: false, transactions_update_status: round.status } };
    }
    return { data: { added: f.transactions || [], modified: [], removed: [], next_cursor: 'c1', has_more: false } };
  },
  async investmentsHoldingsGet({ access_token } = {}) {
    const f = feeds.get(access_token);
    if (f?.holdings) return { data: { holdings: f.holdings, securities: f.securities || [] } };
    throw Object.assign(new Error('no investments'), { isAxiosError: true, response: { status: 400, data: { error_code: 'PRODUCTS_NOT_SUPPORTED' } } });
  },
  async investmentsTransactionsGet({ access_token }) {
    const f = feeds.get(access_token);
    if (!f?.inv) return this.investmentsHoldingsGet();
    if (f.invNotReady > 0) {
      f.invNotReady--;
      throw Object.assign(new Error('not ready'), { isAxiosError: true, response: { status: 400, data: { error_code: 'PRODUCT_NOT_READY' } } });
    }
    return { data: { investment_transactions: f.inv, securities: [], total_investment_transactions: f.inv.length } };
  },
  async institutionsGetById() { return { data: { institution: {} } }; },
};
useClientForTests(fake);

const acct = (id, mask, currency = 'USD', type = 'depository') => ({
  account_id: id, name: `Acct ${mask}`, official_name: null, mask, type, subtype: type === 'depository' ? 'checking' : null,
  balances: { current: 100, available: 100, limit: null, iso_currency_code: currency },
});
const tx = (id, account_id, date, amount = 10) => ({ transaction_id: id, account_id, date, name: `Shop on ${date}`, amount, iso_currency_code: 'USD', pending: false });
const addItem = (plaidId, token, name) => Number(db.prepare(`INSERT INTO items (plaid_item_id, access_token, institution_name, institution_id) VALUES (?, ?, ?, NULL)`)
  .run(plaidId, token, name).lastInsertRowid);
const syncedOk = (r, id) => r.results.find((x) => x.itemId === id)?.ok === true;

test('a bank linked while a sync is running is synced, not left for tomorrow', async () => {
  let release;
  feeds.set('tok-a', { accounts: [acct('a-1', '1001')], transactions: [], gate: new Promise((r) => { release = r; }) });
  const a = addItem('item-a', 'tok-a', 'Bank A');
  const running = syncAll({ auto: true });

  feeds.set('tok-b', { accounts: [acct('b-1', '2002')], transactions: [tx('b-t1', 'b-1', '2026-11-01')] });
  const b = addItem('item-b', 'tok-b', 'Bank B');
  // Neither a fresh request nor a plain one may ride on the pass that started before B existed.
  const fresh = syncAll({ only: [b], fresh: true });
  const plain = syncAll({ only: [b] });
  release();
  const [r1, r2, r3] = await Promise.all([running, fresh, plain]);
  assert.ok(syncedOk(r1, a));
  assert.ok(syncedOk(r2, b), 'the new link got its own pass');
  assert.ok(syncedOk(r3, b));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM accounts WHERE item_id = ?').get(b).n, 1);
  assert.ok(db.prepare('SELECT last_sync FROM items WHERE id = ?').get(b).last_sync);
});

test('re-linking a dead connection keeps its accounts and history, and never doubles what Plaid re-sends', async () => {
  const months = ['2026-05-10', '2026-06-10', '2026-07-10', '2026-08-10', '2026-09-10', '2026-10-10', '2026-11-10'];
  feeds.set('tok-c', { accounts: [acct('c-1', '3003')], transactions: [
    ...months.map((d, i) => tx(`old-${i}`, 'c-1', d)),
    tx('old-coffee-1', 'c-1', '2026-08-03', 4.5), tx('old-coffee-2', 'c-1', '2026-08-03', 4.5), // two identical purchases
    { ...tx('old-pending', 'c-1', '2026-11-12'), pending: true },
  ] });
  const c = addItem('item-c', 'tok-c', 'Bank C');
  await syncAll({ only: [c], fresh: true });
  const accountId = db.prepare('SELECT id FROM accounts WHERE item_id = ?').get(c).id;
  db.prepare(`INSERT OR REPLACE INTO balance_snapshots (account_id, date, balance) VALUES (?, '2026-01-31', 55)`).run(accountId);
  db.prepare(`INSERT INTO category_rules (pattern, category, match_type) VALUES ('old-3', 'TRAVEL', 'transaction')`).run();

  // The bank deletes the connection; the next sync says so.
  feeds.delete('tok-c');
  const dead = await syncAll({ only: [c] });
  assert.equal(dead.results[0].status, 'error', 'a deleted connection is not a sign-in problem');

  // A fresh link of the same login. Plaid sends nothing on the first sync,
  // the latest month on the next, and the rest of the history after that —
  // all under new ids — and only one of the two identical coffees falls inside it.
  feeds.set('tok-c2', {
    accounts: [acct('c2-1', '3003'), acct('c2-2', '3004')],
    rounds: [
      { added: [], status: 'NOT_STARTED' },
      { added: [tx('new-6', 'c2-1', months[6])], status: 'INITIAL_UPDATE_COMPLETE' },
      { added: [...months.slice(1, 6).map((d, i) => tx(`new-${i + 1}`, 'c2-1', d)), tx('new-coffee', 'c2-1', '2026-08-03', 4.5)], status: 'HISTORICAL_UPDATE_COMPLETE' },
    ],
  });
  const r = relinkItem(c, { plaidItemId: 'item-c2', accessToken: 'tok-c2', accounts: feeds.get('tok-c2').accounts });
  assert.deepEqual(r.accountIds, [accountId], 'matched on type and last four');
  const count = () => db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE account_id = ?').get(accountId).n;
  assert.equal(count(), 9, 'the dead connection\'s pending row is gone at once');

  for (let i = 0; i < 3; i++) assert.ok(syncedOk(await syncAll({ only: [c], fresh: true }), c));
  assert.equal(relinkPending(c), false, 'done once Plaid says the history is complete');

  const ids = db.prepare('SELECT id FROM transactions WHERE account_id = ? ORDER BY date, id').all(accountId).map((t) => t.id);
  assert.deepEqual(ids, ['old-0', 'new-1', 'new-2', 'new-coffee', 'old-coffee-2', 'new-3', 'new-4', 'new-5', 'new-6']);
  assert.equal(db.prepare(`SELECT pattern FROM category_rules WHERE category = 'TRAVEL' AND match_type = 'transaction'`).get().pattern, 'new-3',
    'a one-transaction rule follows its purchase to the new copy');
  assert.equal(db.prepare(`SELECT balance FROM balance_snapshots WHERE account_id = ? AND date = '2026-01-31'`).get(accountId).balance, 55);
  const item = db.prepare('SELECT status, access_token, plaid_item_id FROM items WHERE id = ?').get(c);
  assert.deepEqual(item, { status: 'ok', access_token: 'tok-c2', plaid_item_id: 'item-c2' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM accounts WHERE item_id = ?').get(c).n, 2, 'the new account joins the same item');
});

const inv = (id, account_id, date, amount) => ({
  investment_transaction_id: id, account_id, security_id: null, date, type: 'cash', subtype: 'contribution',
  quantity: 0, price: 1, amount, fees: 0, name: 'Contribution', iso_currency_code: 'USD',
});

test('a re-linked brokerage waits for its investment history before it stops pairing', async () => {
  const dates = ['2026-05-01', '2026-06-01', '2026-07-01', '2026-08-01', '2026-09-01', '2026-10-01', '2026-11-01'];
  feeds.set('tok-d', { accounts: [acct('d-1', '4004', 'USD', 'investment')], transactions: [], inv: dates.map((d, i) => inv(`old-inv-${i}`, 'd-1', d, -500)) });
  const d = addItem('item-d', 'tok-d', 'Broker D');
  await syncAll({ only: [d], fresh: true });
  const accountId = db.prepare('SELECT id FROM accounts WHERE item_id = ?').get(d).id;
  db.prepare(`INSERT INTO investment_transactions (id, account_id, date, type, amount, currency) VALUES ('vgimp-2025-01-01-0', ?, '2025-01-01', 'cash', -100, 'USD')`).run(accountId);
  const invCount = () => db.prepare('SELECT COUNT(*) AS n FROM investment_transactions WHERE account_id = ?').get(accountId).n;
  assert.equal(invCount(), 8);

  feeds.delete('tok-d');
  await syncAll({ only: [d] });
  // The new connection: no cash history at all (so transactions are "complete"
  // at once), investments not ready on the first sync, then the whole history.
  feeds.set('tok-d2', {
    accounts: [acct('d2-1', '4004', 'USD', 'investment')],
    rounds: [{ added: [], status: 'HISTORICAL_UPDATE_COMPLETE' }],
    invNotReady: 1,
    inv: dates.map((dt, i) => inv(`new-inv-${i}`, 'd2-1', dt, -500)),
  });
  relinkItem(d, { plaidItemId: 'item-d2', accessToken: 'tok-d2', accounts: feeds.get('tok-d2').accounts });
  await syncAll({ only: [d], fresh: true });
  assert.equal(relinkPending(d), true, 'still waiting on the investment history');
  await syncAll({ only: [d], fresh: true });
  assert.equal(relinkPending(d), false);
  assert.equal(invCount(), 8, 'seven contributions once, plus the imported row untouched');
  assert.ok(db.prepare(`SELECT 1 FROM investment_transactions WHERE id = 'vgimp-2025-01-01-0'`).get());
});

test('a purchase Plaid has since renamed is still recognised when it is the only one that day for that amount', async () => {
  feeds.set('tok-e', { accounts: [acct('e-1', '5005')], transactions: [
    { ...tx('old-amzn', 'e-1', '2026-09-03', 23.17), name: 'AMZN Mktp US*2K3' },
    { ...tx('old-a', 'e-1', '2026-09-04', 9.99), name: 'Coffee A' },
    { ...tx('old-b', 'e-1', '2026-09-04', 9.99), name: 'Coffee B' },
  ] });
  const e = addItem('item-e', 'tok-e', 'Bank E');
  await syncAll({ only: [e], fresh: true });
  feeds.delete('tok-e');
  await syncAll({ only: [e] });
  feeds.set('tok-e2', { accounts: [acct('e2-1', '5005')], rounds: [{ added: [
    { ...tx('new-amzn', 'e2-1', '2026-09-03', 23.17), name: 'Amazon' },
    // Two same-day, same-amount rows renamed: ambiguous, so neither is guessed at.
    { ...tx('new-a', 'e2-1', '2026-09-04', 9.99), name: 'Cafe A' },
    { ...tx('new-b', 'e2-1', '2026-09-04', 9.99), name: 'Cafe B' },
  ], status: 'HISTORICAL_UPDATE_COMPLETE' }] });
  relinkItem(e, { plaidItemId: 'item-e2', accessToken: 'tok-e2', accounts: feeds.get('tok-e2').accounts });
  await syncAll({ only: [e], fresh: true });
  const accountId = db.prepare('SELECT id FROM accounts WHERE item_id = ?').get(e).id;
  const ids = db.prepare('SELECT id FROM transactions WHERE account_id = ? ORDER BY id').all(accountId).map((r) => r.id);
  assert.deepEqual(ids, ['new-a', 'new-amzn', 'new-b', 'old-a', 'old-b']);
});

test('a bank whose first sync failed does not make the rest of its currency stale', () => {
  const n = addItem('item-new', 'tok-new', 'Just Linked');
  db.prepare(`INSERT INTO accounts (item_id, plaid_account_id, name, type, currency) VALUES (?, 'new-1', 'Chequing', 'depository', 'USD')`).run(n);
  try {
    assert.equal(freshness({ asOf: today() }).byCurrency.USD.stale, false);
  } finally {
    db.prepare('DELETE FROM items WHERE id = ?').run(n);
  }
});

test('a disconnected bank stops syncing and stops counting, but keeps its history', async () => {
  const c = db.prepare(`SELECT id FROM items WHERE plaid_item_id = 'item-c2'`).get().id;
  const before = db.prepare('SELECT COUNT(*) AS n FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE a.item_id = ?').get(c).n;
  assert.equal(disconnectItem(c), 'tok-c2', 'the token comes back so Plaid can be told');
  const item = db.prepare('SELECT status, access_token FROM items WHERE id = ?').get(c);
  assert.deepEqual(item, { status: 'disconnected', access_token: null });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM accounts WHERE item_id = ? AND closed_at IS NULL').get(c).n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM transactions t JOIN accounts a ON a.id = t.account_id WHERE a.item_id = ?').get(c).n, before);
  const r = await syncAll();
  assert.ok(!r.results.some((x) => x.itemId === c), 'not synced any more');
  assert.ok(!freshness().problems.some((p) => p.itemId === c), 'and not reported as broken');
});

test('staleness is per currency and only over the accounts money is spent from', () => {
  const asOf = today();
  const cad = addItem('item-cad', 'tok-cad', 'CAD Bank');
  db.prepare(`INSERT INTO accounts (item_id, plaid_account_id, name, type, currency) VALUES (?, 'cad-1', 'Chequing', 'depository', 'CAD')`).run(cad);
  const brk = addItem('item-brk', 'tok-brk', 'Broker');
  db.prepare(`INSERT INTO accounts (item_id, plaid_account_id, name, type, currency) VALUES (?, 'brk-1', 'Brokerage', 'investment', 'USD')`).run(brk);
  db.prepare(`UPDATE items SET last_sync = datetime('now', '-9 days'), status = 'reauth' WHERE id IN (?, ?)`).run(cad, brk);
  try {
    const f = freshness({ asOf });
    assert.equal(f.byCurrency.CAD.stale, true);
    assert.equal(f.byCurrency.USD.stale, false, 'a lagging brokerage does not hold back the US month');
    assert.ok(f.problems.some((p) => p.itemId === brk), 'but it is still listed');
    assert.equal(f.stale, true, 'the headline says something is behind');
  } finally {
    db.prepare('DELETE FROM items WHERE id IN (?, ?)').run(cad, brk);
  }
});

test('a database that refuses to open leaves the server on the one it had', () => {
  const sandbox = new Database(path.join(dir, 'finstore-sandbox.db'));
  sandbox.pragma('user_version = 999');
  sandbox.close();
  assert.throws(() => dbMod.switchDb('sandbox'), /newer FinStore/);
  assert.equal(dbMod.activeDbMode(), 'demo');
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM items').get().n > 0, 'still answering');
});

// ---------- Phase 1.7: one row per purchase, and nothing invented ----------

const rowOf = (id) => db.prepare('SELECT * FROM transactions WHERE id = ?').get(id);
const accountOf = (itemId) => db.prepare('SELECT id FROM accounts WHERE item_id = ? ORDER BY id').get(itemId).id;

test('a feed row arriving after a CSV row for the same purchase replaces it, and keeps what was decided about it', async () => {
  feeds.set('tok-f', { accounts: [acct('f-1', '6006', 'CAD')], pages: [
    { added: [{ ...tx('f-rent', 'f-1', '2026-03-10', 1500), name: 'Rent', iso_currency_code: 'CAD' }] },
  ] });
  const f = addItem('item-f', 'tok-f', 'Bank F');
  await syncAll({ only: [f], fresh: true });
  const accountId = accountOf(f);

  // A statement imported before the feed reached back that far.
  const r = importCsv({ accountId, flipSign: true, text: `Date,Description,Amount
2026-02-27,STARBUCKS #881,-5.25
2026-03-04,STARBUCKS #881,-5.25
2026-03-04,STARBUCKS #881,-5.25
2026-03-05,INDIE BOOKSHOP,-30.00
` });
  assert.equal(r.inserted, 4, 'nothing in the feed yet for those days');
  const [decided, other] = db.prepare(`SELECT id FROM transactions WHERE account_id = ? AND date = '2026-03-04' ORDER BY rowid`).all(accountId);
  db.prepare(`UPDATE transactions SET note = 'coffee with a client', excluded = 1, kind = 'reimbursement', kind_source = 'user'
    WHERE id = ?`).run(decided.id);
  db.prepare(`INSERT INTO category_rules (match_type, pattern, category) VALUES ('transaction', ?, 'TRAVEL')`).run(decided.id);
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, pending, reversal_of)
    VALUES ('f-refund', ?, '2026-03-20', 'Starbucks', 'Starbucks', -5.25, 'CAD', 'FOOD_AND_DRINK', 0, ?)`).run(accountId, other.id);
  // (Matched to the other coffee: a refund of one that is left out, or isn't
  // spending, cancels nothing and is unmatched — rules.js matchReversals.)

  // The feed's history arrives: both coffees, and (a sync later) the first
  // day it holds, whose coffee is two days after the imported one of 27 Feb.
  feeds.get('tok-f').pages.push(
    { added: [{ ...tx('f-sb1', 'f-1', '2026-03-04', 5.25), name: 'Starbucks', iso_currency_code: 'CAD' }, { ...tx('f-sb2', 'f-1', '2026-03-04', 5.25), name: 'Starbucks', iso_currency_code: 'CAD' }] },
    { added: [{ ...tx('f-sb0', 'f-1', '2026-03-01', 5.25), name: 'Starbucks', iso_currency_code: 'CAD' }] },
  );
  await syncAll({ only: [f], fresh: true });
  await syncAll({ only: [f], fresh: true });

  const rows = db.prepare('SELECT id, date, import_id FROM transactions WHERE account_id = ? ORDER BY date, id').all(accountId);
  assert.equal(rows.filter((t) => t.date === '2026-03-04').map((t) => t.id).join(), 'f-sb1,f-sb2', 'two coffees, once each, from the feed');
  assert.ok(rows.some((t) => t.date === '2026-02-27' && t.import_id), 'the coffee before the feed starts is a different coffee and stays');
  assert.ok(rows.some((t) => t.date === '2026-03-05' && t.import_id), 'a row the feed never sent stays');
  assert.ok(!rowOf(decided.id), 'the imported copy is gone');

  const heir = db.prepare(`SELECT * FROM transactions WHERE account_id = ? AND note IS NOT NULL`).all(accountId);
  assert.equal(heir.length, 1);
  const [t] = heir;
  assert.deepEqual([t.note, t.excluded, t.kind, t.kind_source], ['coffee with a client', 1, 'reimbursement', 'user']);
  const rulesFor = (id) => db.prepare(`SELECT COUNT(*) AS n FROM category_rules WHERE match_type = 'transaction' AND pattern = ?`).get(id).n;
  assert.deepEqual([rulesFor(t.id), rulesFor(decided.id)], [1, 0], 'the one-transaction rule follows the purchase');
  assert.equal(t.category, 'TRAVEL', 'and is applied to the feed row');
  const otherHeir = rows.find((x) => x.date === '2026-03-04' && x.id !== t.id);
  assert.ok(!rowOf(other.id), 'the other imported copy is gone too');
  assert.equal(rowOf('f-refund').reversal_of, otherHeir.id, 'a refund matched to an imported row points at its feed row');
});

test('a posted row inherits what was decided about its pending row, whichever page the removal comes in', async () => {
  feeds.set('tok-g', { accounts: [acct('g-1', '7007')], pages: [
    { added: [{ ...tx('p-1', 'g-1', '2026-04-02', 20), name: 'Corner Store', pending: true },
      { ...tx('p-2', 'g-1', '2026-04-05', 8), name: 'Bakery', pending: true }] },
  ] });
  const g = addItem('item-g', 'tok-g', 'Bank G');
  await syncAll({ only: [g], fresh: true });
  const accountId = accountOf(g);
  // p-1's category comes from a one-transaction rule; p-2's was set on the row.
  for (const id of ['p-1', 'p-2']) {
    db.prepare(`UPDATE transactions SET note = ?, excluded = 1, kind = 'reimbursement', kind_source = 'user' WHERE id = ?`).run(`note on ${id}`, id);
  }
  db.prepare(`INSERT INTO category_rules (match_type, pattern, category) VALUES ('transaction', 'p-1', 'TRAVEL')`).run();
  db.prepare(`UPDATE transactions SET category = 'MEDICAL', category_source = 'user', category_original = 'GENERAL_MERCHANDISE' WHERE id = 'p-2'`).run();
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, amount, currency, pending, split_of)
    VALUES ('p-1-part', ?, '2026-04-02', 'Corner Store (half)', 10, 'USD', 0, 'p-1')`).run(accountId);

  // p-1: removed on the first page, posted on the second. p-2: the other way round.
  feeds.get('tok-g').pages.push(
    { removed: ['p-1'], added: [{ ...tx('t-2', 'g-1', '2026-04-05', 8), name: 'Bakery', pending_transaction_id: 'p-2' }], more: true },
    { added: [{ ...tx('t-1', 'g-1', '2026-04-03', 20), name: 'Corner Store', pending_transaction_id: 'p-1' }], removed: ['p-2'] },
  );
  await syncAll({ only: [g], fresh: true });

  assert.ok(!rowOf('p-1') && !rowOf('p-2'), 'the pending rows are gone');
  for (const [posted, pending, category, source] of [['t-1', 'p-1', 'TRAVEL', 'rule'], ['t-2', 'p-2', 'MEDICAL', 'user']]) {
    const t = rowOf(posted);
    assert.deepEqual([t.note, t.excluded, t.kind, t.kind_source, t.category, t.category_source],
      [`note on ${pending}`, 1, 'reimbursement', 'user', category, source], `${posted} keeps ${pending}'s decisions`);
  }
  const rulesFor = (id) => db.prepare(`SELECT COUNT(*) AS n FROM category_rules WHERE match_type = 'transaction' AND pattern = ?`).get(id).n;
  assert.deepEqual([rulesFor('t-1'), rulesFor('p-1')], [1, 0], 'the one-transaction rule moved to the posted row');
  assert.equal(rowOf('p-1-part').split_of, 't-1', 'a split of the pending row is a split of the posted one');

  // Plaid revises the posted row later: the bank's new category is the
  // original now, and the person's choice stays.
  feeds.get('tok-g').pages.push({ modified: [{ ...tx('t-2', 'g-1', '2026-04-05', 8), name: 'Bakery',
    personal_finance_category: { primary: 'FOOD_AND_DRINK', detailed: 'FOOD_AND_DRINK_BAKERY' } }] });
  await syncAll({ only: [g], fresh: true });
  const t2 = rowOf('t-2');
  assert.deepEqual([t2.category, t2.category_source, t2.category_original], ['MEDICAL', 'user', 'FOOD_AND_DRINK']);
});

test('a balance Plaid doesn\'t know is kept, not written as zero', async () => {
  feeds.set('tok-h', { accounts: [{ ...acct('h-1', '8008'), balances: { current: 250, available: 250, limit: null, iso_currency_code: 'USD' } }], transactions: [] });
  const h = addItem('item-h', 'tok-h', 'Bank H');
  await syncAll({ only: [h], fresh: true });
  const accountId = accountOf(h);
  const snapToday = (id) => db.prepare('SELECT balance FROM balance_snapshots WHERE account_id = ? AND date = ?').get(id, today());
  assert.equal(snapToday(accountId).balance, 250);

  db.prepare('DELETE FROM balance_snapshots WHERE account_id = ? AND date = ?').run(accountId, today());
  feeds.get('tok-h').accounts = [
    { ...acct('h-1', '8008'), balances: { current: null, available: null, limit: null, iso_currency_code: 'USD' } },
    { ...acct('h-2', '8009'), balances: { current: null, available: null, limit: null, iso_currency_code: 'USD' } },
  ];
  await syncAll({ only: [h], fresh: true });
  assert.equal(db.prepare('SELECT balance_current FROM accounts WHERE id = ?').get(accountId).balance_current, 250, 'the last known balance');
  assert.equal(snapToday(accountId), undefined, 'and no snapshot claiming a figure for today');
  const fresh = db.prepare(`SELECT id, balance_current FROM accounts WHERE plaid_account_id = 'h-2'`).get();
  assert.equal(fresh.balance_current, 0, 'a new account with no balance yet starts at the column default');
  assert.equal(snapToday(fresh.id), undefined, 'but nothing in its history says so');
});

test('a holdings refresh that fails halfway keeps the holdings it had', async () => {
  const security = { security_id: 'sec-cash', ticker_symbol: null, name: 'Cash sweep', type: 'cash', close_price: 1, iso_currency_code: 'USD' };
  const holding = (qty) => ({ account_id: 'i-1', security_id: 'sec-cash', quantity: qty, institution_value: qty, cost_basis: qty, iso_currency_code: 'USD' });
  feeds.set('tok-i', { accounts: [acct('i-1', '9009', 'USD', 'investment')], transactions: [], securities: [security], holdings: [holding(1000)] });
  const i = addItem('item-i', 'tok-i', 'Broker I');
  await syncAll({ only: [i], fresh: true });
  const accountId = accountOf(i);
  const held = () => db.prepare('SELECT security_id, quantity FROM holdings WHERE account_id = ?').all(accountId);
  assert.deepEqual(held(), [{ security_id: 'sec-cash', quantity: 1000 }]);

  // The second row can't be stored (no security), after the first was written.
  feeds.get('tok-i').holdings = [holding(1200), { ...holding(5), security_id: null }];
  await syncAll({ only: [i], fresh: true });
  assert.deepEqual(held(), [{ security_id: 'sec-cash', quantity: 1000 }], 'yesterday\'s holdings, not an empty account');

  feeds.get('tok-i').holdings = [holding(1200)];
  await syncAll({ only: [i], fresh: true });
  assert.deepEqual(held(), [{ security_id: 'sec-cash', quantity: 1200 }]);
});
