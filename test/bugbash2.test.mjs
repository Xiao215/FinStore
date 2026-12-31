// Fixes from the second bug bash — debt, registered accounts, sync and ledger
// edits, bills and the forecast, and figures told in more than one place —
// each held by the test that found it.
//
// One empty database; every test builds its own accounts in its own currency,
// so none sees another's rows.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-bugbash2-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const { default: db } = await import('../server/db.js');
const { applyAllRules, addRule } = await import('../server/rules.js');
const { simulate, estimateMinimum } = await import('../server/debt.js');
const { taxYearOf, saveConfig, getConfig } = await import('../server/registered.js');
const { iraDeadline, isIsoDate, primaryCurrency } = await import('../server/analytics.js');
const { createCategory } = await import('../server/categories.js');
const { splitTransaction, updateTransaction } = await import('../server/ledger.js');
const { cashForecast } = await import('../server/forecast.js');
const { createManualBill } = await import('../server/bills.js');
const { upcoming } = await import('../server/recurring.js');
const { moneyFlow } = await import('../server/flow.js');
const { goalSuggestions } = await import('../server/goals.js');
const { toolByName } = await import('../server/ai-tools.js');
const { saveAutoSyncConfig } = await import('../server/autosync.js');
const { addDays } = await import('../server/analytics.js');

let seq = 0;
function account({ name = 'Chequing', type = 'depository', subtype = 'checking', currency, balance = 5000, include = 1, available = null } = {}) {
  const item = db.prepare(`INSERT INTO items (plaid_item_id, access_token, institution_name, is_demo, status, is_manual, last_sync)
    VALUES (?, 'tok', 'Bank', 0, 'ok', 0, datetime('now'))`).run(`item-${++seq}`).lastInsertRowid;
  return Number(db.prepare(`INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current, balance_available, include_in_net_worth)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(item, `acct-${seq}`, name, type, subtype, currency, balance, available, include).lastInsertRowid);
}
function row(acct, currency, date, amount, name, category = 'FOOD_AND_DRINK', { id = `t-${++seq}`, detail = null, pending = 0 } = {}) {
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, merchant_key, amount, currency, category, category_detail, pending)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, acct, date, name, name, name.toLowerCase(), amount, currency, category, detail, pending);
  return id;
}
const kindOf = (id) => db.prepare('SELECT kind FROM transactions WHERE id = ?').get(id)?.kind;

// ---------- debt ----------

test('a payoff plan whose total rises for a while still finishes', () => {
  // The loan's payment is under its interest, so the total grows until the
  // card is cleared and its payment rolls onto the loan.
  const plan = simulate([
    { id: 1, name: 'Card', balance: 6000, apr: 29.99, minimum: 250 },
    { id: 2, name: 'Loan', balance: 60000, apr: 6.8, minimum: 200 },
  ]);
  assert.equal(plan.never, false);
  assert.ok(plan.months > 300 && plan.months < 400, `months ${plan.months}`);
  // A plan that really never ends is still called that.
  assert.equal(simulate([{ id: 3, name: 'Card', balance: 5000, apr: 30, minimum: 100 }]).never, true);
});

test('a card minimum typed as 0 is read as "no minimum on file"', () => {
  const m = estimateMinimum({ type: 'credit', minimum_payment: 0, balance: 2000 });
  assert.equal(m.estimated, true);
  assert.equal(m.amount, 40);
  // A loan can genuinely have none (deferred).
  assert.equal(estimateMinimum({ type: 'loan', minimum_payment: 0, balance: 2000 }).amount, 0);
});

// ---------- registered accounts and US limits ----------

test('"for 2025" moves only an RRSP contribution, and only inside the 60-day window', () => {
  assert.equal(taxYearOf({ date: '2026-01-10', name: 'Contribution for 2025 room' }, 'tfsa'), 2026);
  assert.equal(taxYearOf({ date: '2026-01-10', name: 'Contribution for 2025' }, 'fhsa'), 2026);
  assert.equal(taxYearOf({ date: '2026-02-10', name: 'RRSP contribution for 2026' }, 'rrsp'), 2026);
  assert.equal(taxYearOf({ date: '2026-02-10', name: 'RRSP contribution' }, 'rrsp'), 2025);
  assert.equal(taxYearOf({ date: '2026-06-10', name: 'RRSP contribution for 2025' }, 'rrsp'), 2026);
});

test('the registered-accounts year is range-checked and can be unpinned', () => {
  for (const year of [300000, 2026.5, 1999]) assert.throws(() => saveConfig({ year }), { status: 400 }, String(year));
  assert.throws(() => saveConfig({ startingRoom: { tfsa: { amount: 100, asOf: '2025-02-30' } } }), { status: 400 });
  assert.throws(() => saveConfig({ startingRoom: { tfsa: { amount: 100, asOf: '1999-01-01' } } }), { status: 400 });
  assert.throws(() => saveConfig({ startingRoom: { constructor: { amount: 100 } } }), { status: 400 });
  assert.equal(saveConfig({ year: 2024 }).year, 2024);
  const unpinned = saveConfig({ year: null });
  assert.notEqual(unpinned.year, 2024);
  // A year saved before the check can't break every read.
  db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('registered_config', '{"year":300000}')`).run();
  assert.ok(getConfig().year < 2101);
});

test('the IRA/HSA deadline moves off a weekend, and a bad date is false, not a throw', () => {
  assert.equal(iraDeadline(2027), '2028-04-17'); // April 15, 2028 is a Saturday
  assert.equal(iraDeadline(2025), '2026-04-15');
  for (const d of ['2026-13-01', '2026-02-00', '2026-02-30', 'soon', null, 20260101]) assert.equal(isIsoDate(d), false, String(d));
  assert.equal(isIsoDate('2028-02-29'), true);
});

// ---------- sync, rules and ledger edits ----------

test('filing a paycheque under a category of your own keeps it income', () => {
  const cur = 'AUD';
  const a = account({ currency: cur });
  const pay = row(a, cur, '2026-11-02', -2000, 'ACME PAYROLL', 'INCOME', { detail: 'INCOME_WAGES' });
  applyAllRules();
  assert.equal(kindOf(pay), 'income');
  const c = createCategory({ label: 'Day job' });
  addRule({ match_type: 'transaction', pattern: pay, category: c.key });
  assert.equal(kindOf(pay), 'income');
});

test('a refund whose charge the bank removed goes back to what the bank said', () => {
  const cur = 'NZD';
  const a = account({ currency: cur });
  const charge = row(a, cur, '2026-10-02', 80, 'Gadget Shop', 'GENERAL_MERCHANDISE');
  const refund = row(a, cur, '2026-10-06', -80, 'Gadget Shop', 'TRANSFER_IN');
  applyAllRules();
  assert.equal(db.prepare('SELECT reversal_of FROM transactions WHERE id = ?').get(refund).reversal_of, charge);
  db.prepare('DELETE FROM transactions WHERE id = ?').run(charge);
  applyAllRules();
  const r = db.prepare('SELECT reversal_of, category FROM transactions WHERE id = ?').get(refund);
  assert.equal(r.reversal_of, null);
  assert.equal(r.category, 'TRANSFER_IN');
  assert.notEqual(kindOf(refund), 'refund');
});

test('a refund that arrives after its charge was split still cancels it', () => {
  const cur = 'SGD';
  const a = account({ currency: cur });
  const charge = row(a, cur, '2026-10-02', 150, 'Best Buy', 'GENERAL_MERCHANDISE');
  applyAllRules();
  splitTransaction(charge, { parts: [{ amount: 100 }, { amount: 50 }] });
  const refund = row(a, cur, '2026-10-09', -150, 'Best Buy', 'TRANSFER_IN');
  applyAllRules();
  assert.equal(db.prepare('SELECT reversal_of FROM transactions WHERE id = ?').get(refund).reversal_of, charge);
});

test('splitting a row keeps the kind you gave it', () => {
  const cur = 'HKD';
  const a = account({ currency: cur });
  const wire = row(a, cur, '2026-10-02', 1000, 'Wire 4471', 'GENERAL_MERCHANDISE');
  applyAllRules();
  updateTransaction(wire, { kind: 'transfer' });
  splitTransaction(wire, { parts: [{ amount: 600 }, { amount: 400 }] });
  assert.deepEqual([kindOf(`${wire}~1`), kindOf(`${wire}~2`)], ['transfer', 'transfer']);
});

test('split amounts and manual rows refuse arrays and booleans as numbers', () => {
  const cur = 'DKK';
  const a = account({ currency: cur });
  const t = row(a, cur, '2026-10-02', 100, 'Shop');
  applyAllRules();
  assert.throws(() => splitTransaction(t, { parts: [{ amount: [50] }, { amount: 50 }] }), { status: 400 });
  assert.throws(() => splitTransaction(t, { parts: [{ amount: true }, { amount: 99 }] }), { status: 400 });
});

// ---------- bills and the forecast ----------

function paidMonthly(acct, cur, name, amount, days, category = 'RENT_AND_UTILITIES') {
  const months = ['2026-05', '2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11'];
  months.forEach((m, i) => { const d = `${m}-${days[i % days.length]}`; if (d <= '2026-11-16') row(acct, cur, d, amount, name, category); });
}
function payroll(acct, cur) {
  for (let d = '2026-05-01'; d <= '2026-11-16'; d = addDays(d, 14)) row(acct, cur, d, -2000, 'ACME PAYROLL', 'INCOME', { detail: 'INCOME_WAGES' });
}

test('a bill added by hand is not also counted in the everyday drift', () => {
  const cur = 'CHF';
  const a = account({ currency: cur });
  payroll(a, cur);
  // Paid on irregular days, so the detector can't see it on its own.
  paidMonthly(a, cur, 'CITY HYDRO BILL PAYMENT', 150, ['03', '25', '09', '28', '05', '19', '02']);
  applyAllRules();
  const before = cashForecast({ currency: cur, days: 60, asOf: '2026-11-16' });
  assert.equal(before.drift.monthlyOut, 150);
  createManualBill({ name: 'City Hydro', amount: 150, cadence: 'monthly', nextDate: '2026-12-10', currency: cur });
  const after = cashForecast({ currency: cur, days: 60, asOf: '2026-11-16' });
  assert.equal(after.drift.monthlyOut, 0);
});

test('two identical charges on one day are a $130 bill, not $130 of drift on top', () => {
  const cur = 'SEK';
  const a = account({ currency: cur });
  payroll(a, cur);
  for (const m of ['2026-06', '2026-07', '2026-08', '2026-09', '2026-10']) {
    row(a, cur, `${m}-18`, 65, 'BELL CANADA', 'GENERAL_SERVICES');
    row(a, cur, `${m}-18`, 65, 'BELL CANADA', 'GENERAL_SERVICES');
  }
  applyAllRules();
  const f = cashForecast({ currency: cur, days: 45, asOf: '2026-11-16' });
  assert.equal(f.drift.monthlyOut, 0);
  assert.ok(f.events.some((e) => /bell/i.test(e.merchant) && e.amount === 130));
});

test('a twice-a-month bill from the 15th falls on the last day, not the 30th', () => {
  const cur = 'NOK';
  account({ currency: cur });
  createManualBill({ name: 'Pay', amount: 2000, cadence: 'semimonthly', nextDate: '2026-12-15', direction: 'in', currency: cur });
  const dates = upcoming({ within: 60, asOf: '2026-12-01' }).filter((e) => e.currency === cur).map((e) => e.date);
  assert.deepEqual(dates.slice(0, 3), ['2026-12-15', '2026-12-31', '2027-01-15']);
});

test('settings refuse "" as an hour and read "false" as false', () => {
  assert.throws(() => saveAutoSyncConfig({ hour: '' }), { status: 400 });
  assert.equal(saveAutoSyncConfig({ enabled: 'false' }).enabled, false);
  assert.throws(() => saveAutoSyncConfig({ enabled: 'nope' }), { status: 400 });
});

// ---------- the same figure in several places ----------

test('an account left out of net worth does not decide the home currency', () => {
  account({ name: "Parent's brokerage", type: 'investment', subtype: 'brokerage', currency: 'ZAR', balance: 1e9, include: 0 });
  assert.notEqual(primaryCurrency(), 'ZAR');
});

test('the month flow leaves out rows dated after today', () => {
  const cur = 'PLN';
  const a = account({ currency: cur });
  row(a, cur, '2026-11-05', 200, 'Grocer');
  row(a, cur, '2026-11-28', 1500, 'Furniture', 'HOME_IMPROVEMENT');
  applyAllRules();
  const f = moneyFlow({ currency: cur, month: '2026-11', asOf: '2026-11-16' });
  // With no income, the flow's total is what went out.
  assert.equal(f.total, 200);
});

test('Ask FinStore\'s balances add up to net worth, property included', () => {
  const cur = 'MXN';
  account({ currency: cur, balance: 10000 });
  account({ name: 'Condo', type: 'other', subtype: 'property', currency: cur, balance: 400000 });
  const b = toolByName('balances').run({}).currencies.find((c) => c.currency === cur);
  assert.equal(b.other_assets, 400000);
  assert.equal(b.cash + b.investments + b.other_assets - b.debts_owed, b.net_worth);
});

test('the emergency-fund suggestion waits for a whole month of spending', () => {
  const cur = 'CZK';
  const a = account({ currency: cur, balance: 100 });
  for (let d = addDays(new Date().toISOString().slice(0, 10), -20); d <= new Date().toISOString().slice(0, 10); d = addDays(d, 1)) row(a, cur, d, 100, 'Grocer');
  applyAllRules();
  assert.equal(goalSuggestions(cur).filter((g) => g.kind === 'cash').length, 0);
});
