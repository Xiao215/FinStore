// Fixes from a bug bash, each held by the test that found it — the ones that
// need a ledger built row by row rather than the demo data.
//
// Every test builds its own accounts in one shared empty database, in its own
// currency, so no test sees another's rows.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-bugbash-ledger-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const { default: db } = await import('../server/db.js');
const { applyAllRules } = await import('../server/rules.js');
const { typicalMonthlySpend, spendingMonth } = await import('../server/spending.js');
const { budgetStatus } = await import('../server/budgets.js');
const { generateInsights } = await import('../server/insights.js');
const { monthReview } = await import('../server/review.js');
const { createGoal, updateGoal, goalStatus } = await import('../server/goals.js');
const { performance, periodGain, allocation } = await import('../server/performance.js');
const { addDays, today } = await import('../server/analytics.js');

let seq = 0;
function account({ name = 'Chequing', type = 'depository', subtype = 'checking', currency, balance = 5000, include = 1 } = {}) {
  // Synced just now: a stale currency gets a "hasn't synced" finding instead of
  // the others.
  const item = db.prepare(`INSERT INTO items (plaid_item_id, access_token, institution_name, is_demo, status, is_manual, last_sync)
    VALUES (?, 'tok', 'Bank', 0, 'ok', 0, datetime('now'))`).run(`item-${++seq}`).lastInsertRowid;
  return Number(db.prepare(`INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current, include_in_net_worth)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(item, `acct-${seq}`, name, type, subtype, currency, balance, include).lastInsertRowid);
}
function spend(acct, currency, date, amount, category = 'FOOD_AND_DRINK', name = 'Grocer') {
  const id = `t-${++seq}`;
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, merchant_key, amount, currency, category, pending)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`).run(id, acct, date, name, name, name.toLowerCase(), amount, currency, category);
  return id;
}

test('a ledger that starts mid-month does not count that month as a whole one', () => {
  // Starts Sep 29 with two days of spending, then a steady $2,000 a month.
  const cur = 'AUD';
  const a = account({ currency: cur });
  spend(a, cur, '2026-09-29', 250);
  spend(a, cur, '2026-09-30', 250);
  for (const m of ['10', '11']) for (const d of ['05', '15']) spend(a, cur, `2026-${m}-${d}`, 1000);
  spend(a, cur, '2026-12-05', 1000);
  applyAllRules();
  // Two whole months of $2,000; the 2-day September is not a $500 month.
  assert.equal(typicalMonthlySpend('2027-01-10')[cur], 2000);
});

test('the spending-pace insight ignores the ledger\'s part-month', () => {
  // Starts Sep 20; $600 in each of Oct and Nov by the 12th. Nov is not "100%
  // ahead" of a usual pace read off ten days of September.
  const cur = 'NZD';
  const a = account({ currency: cur });
  for (const d of ['2026-09-20', '2026-09-27', '2026-10-05', '2026-10-12', '2026-10-20', '2026-10-27', '2026-11-05', '2026-11-12']) {
    spend(a, cur, d, 300);
  }
  applyAllRules();
  const pace = generateInsights({ asOf: '2026-11-16' }).insights.filter((i) => i.kind === 'spend_pace' && i.currency === cur);
  assert.deepEqual(pace, []);
});

test('the last day of a short month projects nothing still to come', () => {
  // Every month: $100 on the 10th and $50 on the 30th. On Feb 28 the month is
  // over; the 29th-31st of longer months are not still ahead of it.
  const cur = 'CHF';
  const a = account({ currency: cur });
  for (const m of ['2026-09', '2026-10', '2026-11', '2026-12', '2027-01']) {
    spend(a, cur, `${m}-01`, 1);
    spend(a, cur, `${m}-10`, 100);
    spend(a, cur, `${m}-30`, 50);
  }
  spend(a, cur, '2027-02-10', 100);
  applyAllRules();
  const s = budgetStatus({ month: '2027-02', currency: cur, asOf: '2027-02-28' });
  const food = s.categories.find((c) => c.category === 'FOOD_AND_DRINK');
  assert.equal(food.spent, 100);
  assert.equal(food.projected, 100);
});

test('rows dated after today are not this month\'s spending yet', () => {
  const cur = 'SEK';
  const a = account({ currency: cur });
  const t = today();
  spend(a, cur, t, 40);
  const later = addDays(t, 1);
  // Only meaningful while tomorrow is still this month.
  if (later.slice(0, 7) !== t.slice(0, 7)) return;
  spend(a, cur, later, 900);
  applyAllRules();
  const month = spendingMonth(t.slice(0, 7));
  assert.equal(month.totals.find((r) => r.currency === cur).spend, 40);
  assert.equal(monthReview({ month: t.slice(0, 7), currency: cur }).spend, 40);
});

test('goals refuse bad input instead of storing it', () => {
  const bad = [
    { name: 'x', kind: 'constructor', target: 100 },
    { name: 'x', kind: '__proto__', target: 100 },
    { name: 123, kind: 'cash', target: 100 },
    { name: 'x', kind: 'cash', target: 100, currency: 'lol' },
    { name: 'x', kind: 'cash', target: 100, target_date: 'whenever' },
    { name: 'x', kind: 'cash', target: 100, target_date: '2027-02-30' },
    { name: 'x', kind: 'account', target: 100, account_id: 999999 },
  ];
  for (const b of bad) assert.throws(() => createGoal(b), { status: 400 }, JSON.stringify(b));
  const g = createGoal({ name: 'Fund', kind: 'cash', target: 1000, currency: 'USD' });
  for (const patch of [{ baseline: 'abc' }, { archived: 'yes' }, { target_date: 'soon' }, { name: '' }]) {
    assert.throws(() => updateGoal(g.id, patch), { status: 400 }, JSON.stringify(patch));
  }
  assert.equal(updateGoal(g.id, { archived: true }).archived, 1);
});

test('a goal on a credit card pays down, in the card\'s currency', () => {
  const card = account({ name: 'Visa', type: 'credit', subtype: 'credit card', currency: 'CAD', balance: 2000 });
  const g = createGoal({ name: 'Clear the Visa', kind: 'account', account_id: card, target: 0, currency: 'USD' });
  assert.equal(g.currency, 'CAD');
  assert.equal(g.baseline, 2000);
  db.prepare('UPDATE accounts SET balance_current = 500 WHERE id = ?').run(card);
  const s = goalStatus(g);
  assert.equal(s.direction, 'down');
  assert.equal(s.reached, false);
  assert.equal(s.pct, 75);
  assert.equal(s.remaining, 500);
});

test('a payoff goal set at today\'s balance starts at 0%, not done', () => {
  const card = account({ name: 'MC', type: 'credit', subtype: 'credit card', currency: 'CAD', balance: 800 });
  const g = createGoal({ name: 'Hold the MC', kind: 'account', account_id: card, target: 800 });
  const s = goalStatus(g);
  assert.equal(s.reached, true); // at the target already: 800 <= 800
  db.prepare('UPDATE accounts SET balance_current = 900 WHERE id = ?').run(card);
  const s2 = goalStatus({ ...g, baseline: 900, target: 900 });
  assert.equal(s2.reached, true);
  const s3 = goalStatus({ ...g, baseline: 900, target: 900, kind: 'account' });
  assert.equal(s3.pct, 100);
  db.prepare('UPDATE accounts SET balance_current = 950 WHERE id = ?').run(card);
  assert.equal(goalStatus({ ...g, baseline: 900, target: 900 }).pct, 0);
});

test('closing an investment account is not a market loss', () => {
  // A: 10,000 → 11,000, then closed (a 0 with source 'closed'). B: 5,000 → 5,400.
  // Nothing deposited. The year gained 1,400, not lost 9,600.
  const cur = 'JPY';
  const end = today();
  const a = account({ name: 'Old brokerage', type: 'investment', subtype: 'brokerage', currency: cur, balance: 0 });
  const b = account({ name: 'New brokerage', type: 'investment', subtype: 'brokerage', currency: cur, balance: 5400 });
  const snap = db.prepare('INSERT INTO balance_snapshots (account_id, date, balance, source) VALUES (?, ?, ?, ?)');
  snap.run(a, addDays(end, -400), 10000, 'observed');
  snap.run(a, addDays(end, -200), 11000, 'observed');
  snap.run(a, addDays(end, -150), 0, 'closed');
  db.prepare('UPDATE accounts SET closed_at = ? WHERE id = ?').run(addDays(end, -150), a);
  snap.run(b, addDays(end, -400), 5000, 'observed');
  snap.run(b, end, 5400, 'observed');
  const p = performance({ currency: cur });
  const year = p.windows['1y'];
  assert.equal(periodGain({ currency: cur, period: '1y' }).gain, 1400);
  assert.ok(year.growth > 0, `growth ${year.growth}`);
  assert.equal(year.growth, 1400);
});

test('an account left out of net worth is not part of the allocation', () => {
  const cur = 'HKD';
  const mine = account({ name: 'Mine', type: 'investment', subtype: 'brokerage', currency: cur, balance: 10000 });
  const theirs = account({ name: 'Parent IRA', type: 'investment', subtype: 'ira', currency: cur, balance: 90000, include: 0 });
  db.prepare(`INSERT OR IGNORE INTO securities (id, ticker, name, type, close_price, currency) VALUES ('BB-VTI', 'VTI', 'Vanguard Total Stock', 'etf', 100, ?)`).run(cur);
  db.prepare(`INSERT OR IGNORE INTO securities (id, ticker, name, type, close_price, currency) VALUES ('BB-BND', 'BND', 'Vanguard Total Bond', 'etf', 100, ?)`).run(cur);
  const hold = db.prepare('INSERT INTO holdings (account_id, security_id, quantity, value, cost_basis, currency) VALUES (?, ?, ?, ?, ?, ?)');
  hold.run(mine, 'BB-VTI', 100, 10000, 9000, cur);
  hold.run(theirs, 'BB-BND', 900, 90000, 90000, cur);
  const al = allocation({ currency: cur });
  assert.equal(al.total, 10000);
});

test('rows with no category and rows filed as Other are one Other line', () => {
  const cur = 'DKK';
  const a = account({ currency: cur });
  spend(a, cur, '2026-08-03', 30, 'OTHER');
  spend(a, cur, '2026-08-04', 20, null);
  applyAllRules();
  const other = spendingMonth('2026-08', '2026-09-01').byCategory.filter((r) => r.currency === cur && r.category === 'OTHER');
  assert.equal(other.length, 1);
  assert.equal(other[0].total, 50);
});

test('a refund only cancels a charge in the same currency', () => {
  const usd = account({ name: 'US card', type: 'credit', subtype: 'credit card', currency: 'USD' });
  const cad = account({ name: 'CA card', type: 'credit', subtype: 'credit card', currency: 'CAD' });
  spend(usd, 'USD', '2026-07-10', 649.99, 'GENERAL_MERCHANDISE', 'Best Buy');
  // Filed by the bank as money in, as refunds often are: what the matcher looks for.
  const refund = spend(cad, 'CAD', '2026-07-14', -649.99, 'TRANSFER_IN', 'Best Buy');
  applyAllRules();
  const r = db.prepare('SELECT reversal_of, category_source FROM transactions WHERE id = ?').get(refund);
  assert.equal(r.reversal_of, null);
  assert.notEqual(r.category_source, 'reversal');
});

test('bank fees the bank already gave back are not a fee finding', () => {
  const cur = 'NOK';
  const a = account({ currency: cur });
  spend(a, cur, '2026-11-02', 15, 'BANK_FEES', 'Overdraft fee');
  spend(a, cur, '2026-11-05', 15, 'BANK_FEES', 'Overdraft fee');
  spend(a, cur, '2026-11-08', -30, 'BANK_FEES', 'Fee reversal');
  applyAllRules();
  const fees = generateInsights({ asOf: '2026-11-16' }).insights.filter((i) => i.kind === 'fees' && i.currency === cur);
  assert.deepEqual(fees, []);
});
