// Phase 1, "one ledger truth": every row gets a kind, and income, spending and
// what a month kept come from kinds. A fixture built from shapes seen in real
// bank data (no real figures): descriptors with reference ids, a card autopay
// whose credit leg the bank calls income, transfers to savings and a brokerage,
// payments to and from people, an off-cycle pay deposit, a purchase the bank
// calls a loan payment, a mortgage, a refund, a pending row, and a dinner a
// friend paid back the same week (equal and opposite, and NOT a transfer).
//
//   npm test

import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.TZ = 'America/Toronto';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-ledger-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

// A fixed clock: nothing below reads the wall clock.
mock.timers.enable({ apis: ['Date'], now: new Date('2026-06-20T16:00:00Z') });

const { default: db } = await import('../server/db.js');
const { applyAllRules, addRule, deleteRule } = await import('../server/rules.js');
const { SPEND_FILTER, INCOME_FILTER, today } = await import('../server/analytics.js');
const { monthReview } = await import('../server/review.js');
const L = await import('../server/ledger.js');
const { manualItemId } = await import('../server/manual.js');

assert.equal(today(), '2026-06-20');

const item = db.prepare(`INSERT INTO items (plaid_item_id, access_token, institution_name, is_demo) VALUES ('it1', 'tok', 'Bank', 0)`).run().lastInsertRowid;
const acct = (name, type, subtype) => db.prepare(`INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current)
  VALUES (?, ?, ?, ?, ?, 'USD', 0)`).run(item, `pa_${name}`, name, type, subtype).lastInsertRowid;
const CHK = acct('Checking', 'depository', 'checking');
const SAV = acct('Savings', 'depository', 'savings');
const CARD = acct('Card', 'credit', 'credit card');
const BRK = acct('Brokerage', 'investment', 'brokerage');
const MORT = acct('Mortgage', 'loan', 'mortgage');

let n = 0;
const tx = (account, date, name, amount, category, detail = null, pending = 0) => {
  const id = `t${++n}`;
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, category_detail, pending)
    VALUES (?, ?, ?, ?, ?, ?, 'USD', ?, ?, ?)`).run(id, account, date, name, name, amount, category, detail, pending);
  return id;
};

const T = {
  pay1: tx(CHK, '2026-06-01', 'ACME CORP PAYROLL PPD ID: 98765X1', -3000, 'INCOME', 'INCOME_WAGES'),
  pay2: tx(CHK, '2026-06-15', 'ACME CORP PAYROLL PPD ID: 98765X2', -3000, 'INCOME', 'INCOME_WAGES'),
  bonus: tx(CHK, '2026-06-10', 'ACME CORP PAYROLL OFF CYCLE 7781', -500, 'INCOME', 'INCOME_WAGES'),
  autopayOut: tx(CHK, '2026-06-05', 'CHASE CREDIT CRD AUTOPAY PPD ID: 4567AB', 1200, 'LOAN_PAYMENTS', 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT'),
  autopayIn: tx(CARD, '2026-06-06', 'AUTOMATIC PAYMENT - THANK', -1200, 'INCOME', 'INCOME_OTHER_INCOME'),
  savOut: tx(CHK, '2026-06-03', 'Online Transfer to SAV ...1234 transaction#: IB0X55', 500, 'TRANSFER_OUT', 'TRANSFER_OUT_SAVINGS'),
  savIn: tx(SAV, '2026-06-03', 'Online Transfer from CHK ...9876 transaction#: IB0X55', -500, 'TRANSFER_IN', 'TRANSFER_IN_ACCOUNT_TRANSFER'),
  brkOut: tx(CHK, '2026-06-08', 'BROKER EDI PYMNTS 44X91', 1000, 'TRANSFER_OUT', 'TRANSFER_OUT_INVESTMENT_AND_RETIREMENT_FUNDS'),
  brkIn: tx(BRK, '2026-06-09', 'Deposit', -1000, 'TRANSFER_IN', 'TRANSFER_IN_DEPOSIT'),
  brkBackOut: tx(BRK, '2026-06-12', 'Withdrawal', 300, 'TRANSFER_OUT', 'TRANSFER_OUT_WITHDRAWAL'),
  brkBackIn: tx(CHK, '2026-06-13', 'BROKER TRANSFER 55Y02', -300, 'TRANSFER_IN', 'TRANSFER_IN_ACCOUNT_TRANSFER'),
  toJane: tx(CHK, '2026-06-11', 'Zelle payment to Jane Doe JPM99abc1', 45, 'TRANSFER_OUT', 'TRANSFER_OUT_ACCOUNT_TRANSFER'),
  fromJohn: tx(CHK, '2026-06-12', 'Zelle payment from John Roe BAC77xy', -30, 'TRANSFER_IN', 'TRANSFER_IN_ACCOUNT_TRANSFER'),
  rent: tx(CHK, '2026-06-01', 'Zelle payment to Landlord Co JPM11zz', 2000, 'TRANSFER_OUT', 'TRANSFER_OUT_ACCOUNT_TRANSFER'),
  bnpl: tx(CARD, '2026-06-07', 'AFFIRM * PAY 8812', 600, 'LOAN_PAYMENTS', 'LOAN_PAYMENTS_OTHER_PAYMENT'),
  mortOut: tx(CHK, '2026-06-02', 'MORTGAGE PMT 00123', 1800, 'LOAN_PAYMENTS', 'LOAN_PAYMENTS_MORTGAGE_PAYMENT'),
  mortIn: tx(MORT, '2026-06-02', 'PAYMENT RECEIVED', -1800, 'LOAN_PAYMENTS', 'LOAN_PAYMENTS_MORTGAGE_PAYMENT'),
  coffee1: tx(CARD, '2026-06-04', 'STARBUCKS STORE #1234', 6.5, 'FOOD_AND_DRINK'),
  coffee2: tx(CARD, '2026-06-09', 'STARBUCKS STORE #5678', 6.5, 'FOOD_AND_DRINK'),
  amazon: tx(CARD, '2026-06-10', 'AMAZON MKTP US*2K4L', 80, 'GENERAL_MERCHANDISE'),
  amazonBack: tx(CARD, '2026-06-16', 'AMAZON MKTP US*RF55', -20, 'GENERAL_MERCHANDISE'),
  pending: tx(CARD, '2026-06-19', 'TARGET 0042', 50, 'GENERAL_MERCHANDISE', null, 1),
  dinner: tx(CARD, '2026-06-14', 'OSTERIA DINNER', 50, 'FOOD_AND_DRINK'),
  fromAmy: tx(CHK, '2026-06-15', 'Zelle payment from Amy Poe WFC12', -50, 'TRANSFER_IN', 'TRANSFER_IN_ACCOUNT_TRANSFER'),
  tv: tx(CARD, '2026-06-17', 'BEST BUY 00123', 900, 'GENERAL_MERCHANDISE'),
};

applyAllRules();
const row = (id) => db.prepare('SELECT * FROM transactions WHERE id = ?').get(id);
const kind = (id) => row(id).kind;
const sum = (filter) => db.prepare(`SELECT ROUND(SUM(amount), 2) AS s FROM transactions WHERE substr(date, 1, 7) = '2026-06' AND ${filter}`).get().s;

test('income is pay deposits only — the autopay credit the bank calls income is a card payment', () => {
  assert.equal(-sum(INCOME_FILTER), 6500);
  assert.equal(kind(T.autopayIn), 'card_payment');
  assert.equal(row(T.autopayIn).pair_id, row(T.autopayOut).pair_id);
  assert.equal(kind(T.fromJohn), 'reimbursement');
});

test('moving money between own accounts is neither income nor spending', () => {
  for (const id of [T.savOut, T.savIn]) assert.equal(kind(id), 'transfer');
  for (const id of [T.brkOut, T.brkIn, T.brkBackOut, T.brkBackIn]) assert.equal(kind(id), 'investment');
  assert.ok(row(T.savOut).pair_id && row(T.brkOut).pair_id && row(T.brkBackIn).pair_id);
  // The mortgage payment is spending once, from the bank side.
  assert.equal(kind(T.mortOut), 'spend');
  assert.equal(kind(T.mortIn), 'transfer');
});

test('a dinner and the friend who paid it back are not a transfer', () => {
  assert.equal(row(T.dinner).pair_id, null);
  assert.equal(kind(T.dinner), 'spend');
  assert.equal(kind(T.fromAmy), 'reimbursement');
});

test('spending: purchases, the mortgage, payments to people, net of refunds; never pending', () => {
  const expected = 6.5 + 6.5 + 80 - 20 + 600 + 1800 + 45 + 2000 + 50 + 900;
  assert.equal(sum(SPEND_FILTER), expected);
  assert.equal(kind(T.bnpl), 'spend', 'a purchase the bank calls a loan payment');
  assert.equal(kind(T.amazonBack), 'refund');
  const r = monthReview({ month: '2026-06', currency: 'USD', asOf: '2026-06-20' });
  assert.equal(r.income, 6500);
  assert.equal(r.spend, expected);
  assert.equal(r.saved, Math.round((6500 - expected) * 100) / 100);
});

test('every outflow is spending, one side of a pair, or in the review queue', () => {
  const loose = db.prepare(`SELECT id, name, kind FROM transactions WHERE amount > 0 AND pending = 0 AND excluded = 0
    AND kind NOT IN ('spend', 'refund') AND pair_id IS NULL AND review_reason IS NULL`).all();
  assert.deepEqual(loose, []);
  const q = L.reviewQueue();
  const reasons = Object.fromEntries(q.rows.map((r) => [r.id, r.review_reason]));
  assert.equal(reasons[T.toJane], 'payment_to_person');
  assert.equal(reasons[T.rent], 'payment_to_person');
  assert.equal(reasons[T.fromJohn], 'payment_from_person');
  assert.equal(reasons[T.tv], 'new_merchant');
  assert.equal(reasons[T.dinner], undefined);
});

test('people stay apart: one merchant key per person paid', () => {
  assert.notEqual(row(T.toJane).merchant_key, row(T.rent).merchant_key);
});

test('a decision sticks through re-classification, and the queue forgets it', () => {
  L.updateTransaction(T.fromJohn, { kind: 'income' });
  applyAllRules();
  assert.equal(kind(T.fromJohn), 'income');
  assert.equal(row(T.fromJohn).kind_source, 'user');
  assert.ok(!L.reviewQueue().rows.some((r) => r.id === T.fromJohn));
  assert.equal(-sum(INCOME_FILTER), 6530);
  L.updateTransaction(T.fromJohn, { kind: 'auto' });
  assert.equal(kind(T.fromJohn), 'reimbursement');
  // "Looks right" keeps the kind and stops asking.
  L.updateTransaction(T.toJane, { kind: 'ok' });
  assert.equal(kind(T.toJane), 'spend');
  assert.equal(row(T.toJane).review_reason, null);
  assert.throws(() => L.updateTransaction(T.toJane, { kind: 'gift' }), /Unknown kind/);
});

test('a merchant-wide kind is a rule; deleting it puts the classifier back', () => {
  const r = L.updateTransaction(T.rent, { kind: 'transfer', scope: 'merchant' });
  assert.equal(r.kind, 'transfer');
  assert.equal(r.kind_source, 'rule');
  const rule = db.prepare(`SELECT * FROM category_rules WHERE set_kind = 'transfer'`).get();
  deleteRule(rule.id);
  assert.equal(kind(T.rent), 'spend');
  assert.equal(row(T.rent).kind_source, 'auto');
});

test('rules v2: conditions narrow a rule, actions combine, and a rename shows everywhere', () => {
  const key = row(T.coffee1).merchant_key;
  assert.equal(key, row(T.coffee2).merchant_key);
  // Only the small ones: none of these coffees is above $5... so nothing moves.
  addRule({ match_type: 'merchant', pattern: key, amount_max: 5, category: 'ENTERTAINMENT' });
  assert.equal(row(T.coffee1).category, 'FOOD_AND_DRINK');
  addRule({ match_type: 'merchant', pattern: key, amount_min: 5, direction: 'out', category: 'PERSONAL_CARE' });
  assert.equal(row(T.coffee1).category, 'PERSONAL_CARE');
  assert.equal(row(T.coffee1).category_original, 'FOOD_AND_DRINK');
  // Same match and conditions: the second action joins the first rule.
  addRule({ match_type: 'merchant', pattern: key, amount_min: 5, direction: 'out', set_name: 'Coffee' });
  const rules = db.prepare('SELECT * FROM category_rules WHERE pattern = ? AND amount_min = 5').all(key);
  assert.equal(rules.length, 1);
  assert.equal(rules[0].category, 'PERSONAL_CARE');
  assert.equal(row(T.coffee2).display_name, 'Coffee');
  assert.throws(() => addRule({ match_type: 'merchant', pattern: key }), /something to do/);
  assert.throws(() => addRule({ match_type: 'merchant', pattern: key, direction: 'sideways', category: 'X' }), /Direction/);
  assert.throws(() => addRule({ match_type: 'merchant', pattern: key, amount_min: 10, amount_max: 5, category: 'X' }), /lowest amount/);
  for (const r of db.prepare('SELECT id FROM category_rules WHERE pattern = ?').all(key)) deleteRule(r.id);
  assert.equal(row(T.coffee1).category, 'FOOD_AND_DRINK');
  assert.equal(row(T.coffee1).display_name, null);
});

test('renaming a merchant, then clearing the name', () => {
  L.renameTransaction(T.amazon, { name: 'Amazon' });
  assert.equal(row(T.amazon).display_name, 'Amazon');
  L.renameTransaction(T.amazon, { name: '' });
  assert.equal(row(T.amazon).display_name, null);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM category_rules WHERE set_name IS NOT NULL`).get().n, 0);
});

test('a split counts through its parts, flags a changed original, and comes undone', () => {
  const before = sum(SPEND_FILTER);
  assert.throws(() => L.splitTransaction(T.tv, { parts: [{ amount: 500 }, { amount: 300 }] }), /add up to 800\.00, not 900\.00/);
  const { parts } = L.splitTransaction(T.tv, { parts: [{ amount: 700, category: 'GENERAL_MERCHANDISE' }, { amount: 200, category: 'ENTERTAINMENT' }] });
  assert.equal(parts.length, 2);
  assert.equal(row(T.tv).excluded, 1);
  assert.equal(sum(SPEND_FILTER), before, 'same total, now in two categories');
  assert.throws(() => L.updateTransaction(T.tv, { excluded: false }), /split/);
  // The bank changes the amount: the parts no longer add up, and the queue says so.
  db.prepare('UPDATE transactions SET amount = 950 WHERE id = ?').run(T.tv);
  applyAllRules();
  assert.equal(row(T.tv).review_reason, 'split_mismatch');
  L.unsplitTransaction(T.tv);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE split_of = ?').get(T.tv).n, 0);
  assert.equal(row(T.tv).excluded, 0);
  // The bank drops a split original: its parts go with it.
  L.splitTransaction(T.coffee2, { parts: [{ amount: 3 }, { amount: 3.5 }] });
  db.prepare('DELETE FROM transactions WHERE id = ?').run(T.coffee2);
  applyAllRules();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE split_of = ?').get(T.coffee2).n, 0);
});

test('leaving a row out, and a note', () => {
  const before = sum(SPEND_FILTER);
  L.updateTransaction(T.dinner, { excluded: true, note: 'work dinner, expensed' });
  assert.equal(sum(SPEND_FILTER), before - 50);
  assert.equal(row(T.dinner).note, 'work dinner, expensed');
  L.updateTransaction(T.dinner, { excluded: false, note: null });
  assert.equal(sum(SPEND_FILTER), before);
  assert.throws(() => L.updateTransaction(T.dinner, { note: 'x'.repeat(501) }), /at most 500/);
});

test('added by hand: only to accounts the person added, and deletable', () => {
  assert.throws(() => L.addManualTransaction({ account_id: CHK, date: '2026-06-18', name: 'Cash', amount: 20 }), /added yourself/);
  const manualItem = manualItemId();
  const cash = db.prepare(`INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current, manual_kind)
    VALUES (?, 'manual_cash', 'Wallet', 'depository', 'other', 'USD', 100, 'cash')`).run(manualItem).lastInsertRowid;
  assert.throws(() => L.addManualTransaction({ account_id: cash, date: '2026-07-01', name: 'Later', amount: 5 }), /future/);
  assert.throws(() => L.addManualTransaction({ account_id: cash, date: '2026-06-18', name: 'Free', amount: 0 }), /0\.01/);
  const before = sum(SPEND_FILTER);
  const t = L.addManualTransaction({ account_id: cash, date: '2026-06-18', name: 'Farmers market', amount: 24, category: 'FOOD_AND_DRINK' });
  assert.equal(t.kind, 'spend');
  assert.equal(sum(SPEND_FILTER), before + 24);
  assert.throws(() => L.deleteManualTransaction(T.dinner), /by hand/);
  L.deleteManualTransaction(t.id);
  assert.equal(sum(SPEND_FILTER), before);
});

test('an account the person says is savings pairs as savings', () => {
  const a = L.updateAccountMeta(SAV, { alias: 'Rainy day', role: 'investment' });
  assert.equal(a.role_source, 'user');
  assert.equal(kind(T.savOut), 'investment');
  L.updateAccountMeta(SAV, { role: 'auto' });
  assert.equal(kind(T.savOut), 'transfer');
  assert.equal(db.prepare('SELECT alias FROM accounts WHERE id = ?').get(SAV).alias, 'Rainy day');
  assert.throws(() => L.updateAccountMeta(SAV, { role: 'piggy' }), /Unknown role/);
});
