// Phase 1 review findings, one test each: a decided leg keeps its pair, pairing
// needs evidence beyond equal amounts, "every time" kind rules keep their
// direction and never key on a bare payment app, a renamed payment to a person
// stays home, split parts are counted once, edits stay fast on a big ledger,
// and an account moved between brokers is not a contribution.
//
//   npm test

import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.TZ = 'America/Toronto';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-ledger-review-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

mock.timers.enable({ apis: ['Date'], now: new Date('2026-06-20T16:00:00Z') });

const { default: db } = await import('../server/db.js');
const { applyAllRules, addRule } = await import('../server/rules.js');
const { classifyTransactions } = await import('../server/classify.js');
const { SPEND_FILTER } = await import('../server/analytics.js');
const L = await import('../server/ledger.js');
const Tools = await import('../server/ai-tools.js');
const { scrubber } = await import('../server/ai-redact.js');
const { generateInsights } = await import('../server/insights.js');
const { investmentType } = await import('../server/importcsv.js');
const { decideFlows } = await import('../server/flows.js');

const item = db.prepare(`INSERT INTO items (plaid_item_id, access_token, institution_name, is_demo) VALUES ('it1', 'tok', 'Bank', 0)`).run().lastInsertRowid;
const acct = (name, type, subtype) => db.prepare(`INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current)
  VALUES (?, ?, ?, ?, ?, 'USD', 0)`).run(item, `pa_${name}`, name, type, subtype).lastInsertRowid;
const CHK = acct('Everyday', 'depository', 'checking');
const SAV = acct('Rainy Day', 'depository', 'savings');
const JOINT = acct('Joint', 'depository', 'checking');
const CARD = acct('Rewards', 'credit', 'credit card');

let n = 0;
const tx = (account, date, name, amount, category = null, detail = null) => {
  const id = `r${++n}`;
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, category_detail, pending)
    VALUES (?, ?, ?, ?, ?, ?, 'USD', ?, ?, 0)`).run(id, account, date, name, name, amount, category, detail);
  return id;
};
const row = (id) => db.prepare('SELECT * FROM transactions WHERE id = ?').get(id);
const reset = () => {
  db.prepare('DELETE FROM category_rules').run();
  db.prepare('DELETE FROM transactions').run();
};

test('a leg the person decided, left out or split still pairs with its other side', () => {
  reset();
  const out = tx(CHK, '2026-06-03', 'Online Transfer to SAV', 500, 'TRANSFER_OUT');
  const inn = tx(SAV, '2026-06-03', 'Transfer from checking', -500);
  applyAllRules();
  assert.equal(row(inn).kind, 'transfer');

  L.updateTransaction(out, { kind: 'transfer', scope: 'one' });
  assert.equal(row(inn).kind, 'transfer', 'not re-read as a refund');
  assert.ok(row(inn).pair_id && row(inn).pair_id === row(out).pair_id);
  assert.equal(row(inn).review_reason, null);

  L.updateTransaction(out, { kind: 'auto' });
  L.updateTransaction(out, { excluded: true });
  assert.equal(row(inn).kind, 'transfer');
  assert.ok(row(inn).pair_id);

  L.updateTransaction(out, { excluded: false });
  L.splitTransaction(out, { parts: [{ amount: 300 }, { amount: 200 }] });
  assert.equal(row(inn).kind, 'transfer');
  assert.equal(row(inn).review_reason, null);
});

test('"looks right" on an unmatched transfer still lets its other side pair when it arrives', () => {
  reset();
  const out = tx(CHK, '2026-06-10', 'Online Transfer to SAV', 250, 'TRANSFER_OUT');
  applyAllRules();
  assert.equal(row(out).review_reason, 'unmatched_transfer');
  L.updateTransaction(out, { kind: 'ok' });
  const inn = tx(SAV, '2026-06-11', 'Deposit from checking', -250);
  applyAllRules();
  assert.equal(row(inn).kind, 'transfer');
  assert.ok(row(inn).pair_id && row(inn).pair_id === row(out).pair_id);
});

test('equal and opposite is not enough: pay, bills and two different people stay apart', () => {
  reset();
  const pay = tx(CHK, '2026-06-01', 'ACME PAYROLL DIRECT DEPOSIT', -2000, 'INCOME', 'INCOME_WAGES');
  const rent = tx(JOINT, '2026-06-02', 'PROPERTY MGMT RENT PAYMENT', 2000, 'RENT_AND_UTILITIES');
  const hydro = tx(CHK, '2026-06-05', 'HYDRO ONE BILL PAYMENT', 120, 'RENT_AND_UTILITIES');
  const roomie = tx(JOINT, '2026-06-06', 'INTERAC E-TRANSFER FROM ROOMMATE', -120, 'TRANSFER_IN');
  const toBob = tx(CHK, '2026-06-08', 'INTERAC E-TRANSFER TO BOB', 50, 'TRANSFER_OUT');
  const fromAlice = tx(JOINT, '2026-06-09', 'INTERAC E-TRANSFER FROM ALICE', -50, 'TRANSFER_IN');
  applyAllRules();
  for (const id of [pay, rent, hydro, roomie, toBob, fromAlice]) assert.equal(row(id).pair_id, null, row(id).name);
  assert.equal(row(pay).kind, 'income');
  assert.equal(row(rent).kind, 'spend');
  assert.equal(row(hydro).kind, 'spend');
  // A card's autopay still pairs: both legs say so.
  const auto = tx(CHK, '2026-06-12', 'REWARDS CARD AUTOPAY', 900, 'LOAN_PAYMENTS', 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT');
  const credit = tx(CARD, '2026-06-12', 'PAYMENT THANK YOU', -900);
  applyAllRules();
  assert.equal(row(auto).kind, 'card_payment');
  assert.equal(row(credit).pair_id, row(auto).pair_id);
});

test('"every time from here" keeps the direction, and never keys on a bare payment app', () => {
  reset();
  const rent = tx(CHK, '2026-06-01', 'INTERAC E-TRANSFER 102938475', 1800, 'TRANSFER_OUT');
  tx(CHK, '2026-06-04', 'INTERAC E-TRANSFER 556677889', 200, 'TRANSFER_OUT');
  tx(CHK, '2026-06-06', 'INTERAC E-TRANSFER 99887766', -60, 'TRANSFER_IN');
  applyAllRules();
  assert.throws(() => L.updateTransaction(rent, { kind: 'spend', scope: 'merchant' }), /names no merchant or person/);
  assert.throws(() => addRule({ match_type: 'merchant', pattern: 'interac', set_kind: 'spend' }), /every payment-app transfer/);
  assert.throws(() => L.renameTransaction(rent, { name: 'Rent', scope: 'merchant' }), /names no merchant or person/);

  const toJane = tx(CHK, '2026-06-10', 'Zelle payment to Jane Doe JPM99', 75, 'TRANSFER_OUT');
  const fromJane = tx(CHK, '2026-06-12', 'Zelle payment from Jane Doe BAC12', -40, 'TRANSFER_IN');
  applyAllRules();
  assert.equal(row(toJane).merchant_key, row(fromJane).merchant_key);
  L.updateTransaction(fromJane, { kind: 'income', scope: 'merchant' });
  const rule = db.prepare('SELECT * FROM category_rules').get();
  assert.equal(rule.direction, 'in');
  assert.equal(row(fromJane).kind, 'income');
  assert.equal(row(toJane).kind, 'spend', 'paying her is still spending');
});

test('a renamed payment to a person never reaches the AI under its new name', () => {
  reset();
  const jane = tx(CHK, '2026-06-10', 'Zelle payment to Jane Doe JPM99', 900, 'TRANSFER_OUT');
  applyAllRules();
  L.renameTransaction(jane, { name: 'Jane Doe (rent)', scope: 'merchant' });
  assert.equal(row(jane).display_name, 'Jane Doe (rent)');
  const tool = (name) => Tools.TOOLS.find((t) => t.name === name);
  const seen = JSON.stringify([
    tool('spending').run({ from: '2026-06-01', to: '2026-06-30', group_by: 'merchant' }),
    tool('list_transactions').run({ from: '2026-06-01', to: '2026-06-30' }),
    tool('find_merchants').run({ query: 'zelle' }),
  ]);
  assert.ok(!/jane/i.test(seen), seen);
  // And the last line of defence catches it in free text (an insight's title).
  const scrub = scrubber();
  assert.ok(!/jane|doe/i.test(scrub('Biggest charge this month: $900 at Jane Doe (rent)')));
  assert.ok(!/jane/i.test(scrub('Biggest charge this month: $900 at Zelle payment to Jane Doe JPM99')));
  assert.equal(scrub('Annual fee'), 'Annual fee', 'whole words only');
});

test('split parts are counted once: rules leave their categories, duplicates and tax ignore the parent', () => {
  reset();
  addRule({ match_type: 'merchant', pattern: 'costco wholesale', category: 'FOOD_AND_DRINK' });
  const costco = tx(CARD, '2026-06-08', 'COSTCO WHOLESALE', 150, 'GENERAL_MERCHANDISE');
  applyAllRules();
  L.splitTransaction(costco, { parts: [{ amount: 100, category: 'FOOD_AND_DRINK' }, { amount: 50, category: 'ENTERTAINMENT' }] });
  const parts = db.prepare('SELECT category FROM transactions WHERE split_of = ? ORDER BY id').all(costco).map((r) => r.category);
  assert.deepEqual(parts, ['FOOD_AND_DRINK', 'ENTERTAINMENT']);
  assert.equal(db.prepare(`SELECT SUM(amount) AS s FROM transactions WHERE ${SPEND_FILTER}`).get().s, 150);

  const even = tx(CARD, '2026-06-09', 'COSTCO WHOLESALE', 100, 'GENERAL_MERCHANDISE');
  applyAllRules();
  L.splitTransaction(even, { parts: [{ amount: 50 }, { amount: 50 }] });
  const dup = generateInsights({}).insights.filter((i) => i.kind === 'duplicate_charge');
  assert.deepEqual(dup, [], 'two halves of one charge are not a double charge');
});

test('pairing stays fast when one amount repeats thousands of times', () => {
  reset();
  const ins = db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, pending)
    VALUES (?, ?, ?, 'TRANSIT FARE', 'TRANSIT FARE', ?, 'USD', 'TRANSPORTATION', 0)`);
  db.transaction(() => {
    for (let i = 0; i < 8000; i++) {
      const d = new Date(Date.UTC(2015, 0, 1) + i * 86400000).toISOString().slice(0, 10);
      ins.run(`f${i}`, i % 2 ? CHK : CARD, d, i % 3 ? 15 : -15);
    }
  })();
  const t0 = performance.now();
  classifyTransactions();
  assert.ok(performance.now() - t0 < 3000, 'classifying 8,000 equal amounts took too long');
  // A note changes no number and doesn't re-run the classifier.
  const t1 = performance.now();
  L.updateTransaction('f1', { note: 'monthly pass instead?' });
  assert.ok(performance.now() - t1 < 200);
  assert.equal(row('f1').note, 'monthly pass instead?');
});

test('an account moved from another broker is shares or cash arriving in kind, not a contribution', () => {
  assert.deepEqual(investmentType({ activity: 'TRFIN' }, -5000), { type: 'transfer', subtype: 'account transfer' });
  assert.deepEqual(investmentType({ activity: 'TRFOUT' }, 5000), { type: 'transfer', subtype: 'account transfer' });
  assert.deepEqual(investmentType({ activity: 'Deposit' }, -500), { type: 'cash', subtype: 'deposit' });
  const flows = decideFlows([{ id: 'w1', account_id: 1, date: '2026-03-01', type: 'transfer', subtype: 'account transfer', amount: -5000, is_cash: 1, currency: 'CAD', account_subtype: 'tfsa', account_name: 'TFSA' }]);
  assert.equal(flows.get('w1'), 'in_kind');
});

test('bad input is refused, not stored or crashed on', () => {
  reset();
  const id = tx(CHK, '2026-06-01', 'SHOP', 10, 'GENERAL_MERCHANDISE');
  applyAllRules();
  assert.throws(() => L.updateTransaction(id, { excluded: 'false' }), /true or false/);
  assert.throws(() => L.updateTransaction(id, { scope: 'everything', kind: 'spend' }), /Scope/);
  assert.throws(() => L.renameTransaction(id, { name: {} }), /A name is text/);
  assert.throws(() => L.splitTransaction(id, { parts: [{ amount: 1e-9 }, { amount: 10 }] }), /0\.01/);
  assert.throws(() => addRule({ match_type: 'merchant', pattern: 'shop', label: {}, category: 'X' }), /Label/);
  assert.throws(() => addRule({ match_type: 'merchant', pattern: 'x'.repeat(201), category: 'X' }), /200/);
  assert.throws(() => addRule({ match_type: 'merchant', pattern: 'shop', account_id: true, category: 'X' }), /No such account/);
  assert.equal(L.reviewQueue({ limit: 1.5 }).rows.length <= 1, true);
});

test('re-review: decided non-transfer legs, old payment-app rules, the scrubber, parts of a split transfer', () => {
  reset();
  // A leg the person calls income doesn't pair; the other side is asked about.
  const out = tx(CHK, '2026-06-01', 'Online Banking transfer to 4519 LANDLORD', 900, 'TRANSFER_OUT');
  const inn = tx(SAV, '2026-06-01', 'Online Banking transfer from MOM', -900, 'TRANSFER_IN');
  applyAllRules();
  assert.ok(row(out).pair_id);
  L.updateTransaction(inn, { kind: 'income' });
  assert.equal(row(out).pair_id, null);
  assert.equal(row(out).review_reason, 'unmatched_transfer');
  assert.equal(row(inn).pair_id, null);

  // One e-transfer leg marked as a transfer is enough for its other side.
  const eOut = tx(CHK, '2026-06-05', 'INTERAC E-TRANSFER TO MY OTHER BANK', 300, 'TRANSFER_OUT');
  const eIn = tx(JOINT, '2026-06-05', 'INTERAC E-TRANSFER AUTODEPOSIT', -300, 'TRANSFER_IN');
  applyAllRules();
  assert.equal(row(eIn).kind, 'reimbursement');
  L.updateTransaction(eOut, { kind: 'transfer' });
  assert.equal(row(eIn).kind, 'transfer');
  assert.equal(row(eIn).review_reason, null);

  // Parts of a split transfer leg are the transfer, and aren't asked about.
  const sOut = tx(CHK, '2026-06-08', 'Online Transfer to SAV', 400, 'TRANSFER_OUT');
  tx(SAV, '2026-06-08', 'Online Transfer from CHK', -400, 'TRANSFER_IN');
  applyAllRules();
  L.splitTransaction(sOut, { parts: [{ amount: 250 }, { amount: 150 }] });
  for (const p of db.prepare('SELECT * FROM transactions WHERE split_of = ?').all(sOut)) {
    assert.equal(p.kind, 'transfer');
    assert.equal(p.review_reason, null);
  }

  // A failed "every time" leaves nothing half-written.
  const bare = tx(CHK, '2026-06-09', 'INTERAC E-TRANSFER 123456789', 70, 'TRANSFER_OUT');
  applyAllRules();
  assert.throws(() => L.updateTransaction(bare, { note: 'hi', kind: 'spend', scope: 'merchant' }));
  assert.equal(row(bare).note, null);

  // The scrubber leaves merchants and ordinary words alone.
  tx(CARD, '2026-06-10', 'PAYPAL *NETFLIX', 16, 'ENTERTAINMENT');
  tx(CHK, '2026-06-11', 'INTERAC E-TRANSFER SENT HOME', 40, 'TRANSFER_OUT');
  tx(CHK, '2026-06-12', 'E-TRANSFER TO JANE DOE', 55, 'TRANSFER_OUT');
  applyAllRules();
  const scrub = scrubber();
  assert.equal(scrub('Your Netflix price rose'), 'Your Netflix price rose');
  assert.equal(scrub('Home improvement'), 'Home improvement');
  assert.ok(!/jane/i.test(scrub('Biggest charge: $55 at Jane Doe')));
});

test('re-review: a rule made under the old payment-app key keeps its direction', () => {
  reset();
  const toJane = tx(CHK, '2026-06-01', 'Zelle payment to Jane Doe JPM1', 1200, 'TRANSFER_OUT');
  const fromJane = tx(CHK, '2026-06-03', 'Zelle payment from Jane Doe BAC2', -60, 'TRANSFER_IN');
  const toNumber = tx(CHK, '2026-06-04', 'Zelle payment to 2125550101', 1100, 'TRANSFER_OUT');
  const fromNumber = tx(CHK, '2026-06-05', 'Zelle payment from 2125550101', -40, 'TRANSFER_IN');
  // As stored before this phase: the key kept "to" and dropped nothing else.
  const old = db.prepare(`INSERT INTO category_rules (match_type, pattern, label, category) VALUES ('merchant', ?, ?, 'RENT_AND_UTILITIES')`);
  old.run('zelle to jane doe', 'Zelle payment to Jane Doe JPM1');
  old.run('zelle to', 'Zelle payment to 2125550101');
  applyAllRules();
  const rules = db.prepare('SELECT match_type, pattern, direction FROM category_rules ORDER BY id').all();
  assert.deepEqual(rules, [
    { match_type: 'merchant', pattern: 'zelle jane doe', direction: 'out' },
    { match_type: 'transaction', pattern: toNumber, direction: null },
  ]);
  assert.equal(row(toJane).category, 'RENT_AND_UTILITIES');
  assert.equal(row(toNumber).category, 'RENT_AND_UTILITIES');
  assert.equal(row(fromJane).category, 'TRANSFER_IN');
  assert.equal(row(fromNumber).category, 'TRANSFER_IN');
  assert.throws(() => addRule({ match_type: 'merchant', pattern: 'shop', amount_min: true, category: 'X' }), /number/);
});
