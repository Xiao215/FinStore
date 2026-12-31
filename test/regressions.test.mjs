// Regression tests for defects found in a cleanup pass — each case is one bug
// that shipped, written so that it fails on the old code and states the rule
// the fix restores.
//
// Same setup as the other suites: a freshly seeded demo database in a temp
// directory, no network, no Plaid keys, and the real ledger in data/ never
// opened. Anything a test adds it takes back out.
//
//   npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-regress-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';

const { seedDemo } = await import('../server/demo.js');
const A = await import('../server/analytics.js');
const R = await import('../server/recurring.js');
const F = await import('../server/forecast.js');
const M = await import('../server/manual.js');
const G = await import('../server/goals.js');
const db = (await import('../server/db.js')).default;

seedDemo();

process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const accountId = (name) => db.prepare('SELECT id FROM accounts WHERE name = ?').get(name).id;

test('a bill due on the forecast\'s first day is in the forecast', () => {
  // Stand on the day rent is next due. upcoming() puts it on that day; the
  // projection used to start applying events from day one and drop it.
  const rent = R.detectStreams({ scope: 'cash' }).find((s) => /rent/i.test(s.merchant) && s.currency === 'USD');
  assert.ok(rent?.nextDate, 'the demo pays rent monthly from chequing');
  const asOf = rent.nextDate;
  assert.ok(R.upcoming({ asOf }).some((e) => e.date === asOf && e.merchant === rent.merchant));

  const f = F.cashForecast({ currency: 'USD', days: 30, asOf });
  const due = f.events.find((e) => e.date === asOf && e.merchant === rent.merchant);
  assert.ok(due, 'rent due today has to be in the projection');
  // Other events due the same morning (a payday) may come first; what matters
  // is that rent is taken from the balance as it stands on day one, before any
  // drift is applied.
  const i = f.events.indexOf(due);
  assert.ok(f.events.slice(0, i).every((e) => e.date === asOf), 'only same-day events precede it');
  const before = i ? f.events[i - 1].balanceAfter : f.startBalance;
  assert.equal(due.balanceAfter, A.round2(before - rent.amount), 'and it lands before any drift does');
  assert.ok(f.low.balance <= due.balanceAfter, 'the low point cannot be higher than the balance after rent');
});

test('a stream judged as of a past date cannot see the charges after it', () => {
  // Netflix rose from 15.49 to 17.99 three months ago. Four months back that
  // hadn't happened, and the detector used to read every row up to the real
  // today regardless — reporting a price change from the future and negative
  // days since the last charge.
  const asOf = A.addDays(A.today(), -125);
  const streams = R.detectStreams({ scope: 'spend', asOf });
  assert.ok(streams.length, 'the demo has plenty of streams by then');
  for (const s of streams) {
    assert.ok(s.lastDate <= asOf, `${s.merchant} last charged ${s.lastDate}, after ${asOf}`);
    assert.ok(s.daysSinceLast >= 0);
  }
  const netflix = streams.find((s) => /netflix/i.test(s.merchant));
  assert.ok(netflix);
  assert.equal(netflix.priceChange, null, 'the price rise is still in the future');
  assert.equal(netflix.lastAmount, 15.49);
});

test('a valuation can only be written onto a hand-added account, on a day that has happened', () => {
  const chk = accountId('Chase Total Checking');
  const before = db.prepare('SELECT balance_current AS b FROM accounts WHERE id = ?').get(chk).b;
  const snaps = db.prepare('SELECT COUNT(*) AS n FROM balance_snapshots WHERE account_id = ?').get(chk).n;
  // The route used to call setValuation with whatever id the URL carried: a
  // linked chequing account got a "manual" row and its balance overwritten.
  assert.throws(() => M.addValuation(chk, A.today(), 1), (e) => e.status === 404);
  assert.equal(db.prepare('SELECT balance_current AS b FROM accounts WHERE id = ?').get(chk).b, before);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM balance_snapshots WHERE account_id = ?').get(chk).n, snaps);
  assert.throws(() => M.removeValuation(chk, A.today()), (e) => e.status === 404);

  const car = M.createManual({ name: 'Test car', kind: 'vehicle', currency: 'USD', value: 12000, asOf: A.addDays(A.today(), -30) });
  try {
    // Creating and editing refused future dates; adding a dated valuation did not.
    assert.throws(() => M.addValuation(car.id, A.addDays(A.today(), 1), 11000), (e) => e.status === 400);
    assert.throws(() => M.addValuation(car.id, '2026-02-31', 11000), (e) => e.status === 400, 'not a day');
    assert.throws(() => M.addValuation(car.id, A.today(), 'abc'), (e) => e.status === 400);
    assert.equal(M.addValuation(car.id, A.today(), -11000).value, 11000, 'stored as a positive amount');

    // A bad value must not leave the rename that came with it half-applied.
    assert.throws(() => M.updateManual(car.id, { name: 'Renamed', value: 'abc' }), (e) => e.status === 400);
    assert.throws(() => M.updateManual(car.id, { name: 'Renamed', apr: 'lots' }), (e) => e.status === 400);
    assert.equal(M.getManual(car.id).name, 'Test car');
    assert.throws(() => M.updateManual(999999, { name: 'x' }), (e) => e.status === 404);
  } finally {
    M.deleteManual(car.id);
  }
});

test('each currency gets its own top merchants', async () => {
  const S = await import('../server/spending.js');
  // Sixteen USD merchants that each outspend every CAD one. A single LIMIT 15
  // across both currencies used to give them every place, and CAD's list on
  // the Spending page came back empty.
  const month = A.shiftMonth(A.monthOf(A.today()), -1);
  const card = accountId('Chase Sapphire Preferred');
  const ins = db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, pending)
    VALUES (?, ?, ?, ?, ?, 5000, 'USD', 'GENERAL_MERCHANDISE', 0)`);
  for (let i = 0; i < 16; i++) ins.run(`t_big_${i}`, card, `${month}-01`, `Big Store ${i}`, `Big Store ${i}`);
  try {
    const m = S.spendingMonth(month);
    assert.ok(m.byCategory.some((c) => c.currency === 'CAD'), 'CAD spent something that month');
    assert.ok(m.byMerchant.some((r) => r.currency === 'CAD'), 'and its merchants are listed');
    assert.equal(m.byMerchant.filter((r) => r.currency === 'USD').length, 15);
  } finally {
    db.prepare(`DELETE FROM transactions WHERE id LIKE 't_big_%'`).run();
  }
});

test('a pending paycheque is not income yet, the same as a pending charge is not spending', async () => {
  const Rev = await import('../server/review.js');
  const S = await import('../server/spending.js');
  const month = A.shiftMonth(A.monthOf(A.today()), -1);
  const before = Rev.monthReview({ currency: 'USD', month });
  const chk = accountId('Chase Total Checking');
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, category_detail, pending)
    VALUES ('t_pending_pay', ?, ?, 'ACME Labs Payroll', 'ACME Labs Payroll', -2350, 'USD', 'INCOME', 'INCOME_WAGES', 1)`).run(chk, `${month}-28`);
  try {
    const r = Rev.monthReview({ currency: 'USD', month });
    // It used to count in the total but not in the named sources, so the
    // review reported a mystery 2,350 of "other income".
    assert.equal(r.income, before.income);
    assert.equal(r.otherIncome, before.otherIncome);
    assert.equal(S.spendingMonth(month).totals.find((t) => t.currency === 'USD').income, before.income);
  } finally {
    db.prepare(`DELETE FROM transactions WHERE id = 't_pending_pay'`).run();
  }
});

test('two cards with the same name are two utilisation findings', async () => {
  const I = await import('../server/insights.js');
  const item = db.prepare('SELECT item_id FROM accounts WHERE id = ?').get(accountId('Chase Sapphire Preferred')).item_id;
  const add = db.prepare(`INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current, credit_limit)
    VALUES (?, ?, 'Visa', 'credit', 'credit card', 'USD', ?, 1000)`);
  const a = add.run(item, 'test_visa_a', 600).lastInsertRowid;
  const b = add.run(item, 'test_visa_b', 700).lastInsertRowid;
  try {
    // The id was built from the name, so the second card collided with the
    // first and the dedupe in generateInsights dropped it.
    const util = I.generateInsights().insights.filter((x) => x.kind === 'credit_utilization' && x.title.startsWith('Visa'));
    assert.equal(util.length, 2);
  } finally {
    db.prepare('DELETE FROM accounts WHERE id IN (?, ?)').run(a, b);
  }
});

test('a refund is paired with the nearest matching charge, not the oldest', async () => {
  const Rules = await import('../server/rules.js');
  const card = accountId('Chase Sapphire Preferred');
  const t0 = A.today();
  const ins = db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, pending)
    VALUES (?, ?, ?, 'Gear Shop', 'Gear Shop', ?, 'USD', ?, 0)`);
  ins.run('t_gear_old', card, A.addDays(t0, -50), 80, 'GENERAL_MERCHANDISE');
  ins.run('t_gear_new', card, A.addDays(t0, -6), 80, 'GENERAL_MERCHANDISE');
  ins.run('t_gear_back', card, A.addDays(t0, -2), -80, 'TRANSFER_IN');
  try {
    Rules.matchReversals();
    const r = db.prepare(`SELECT reversal_of FROM transactions WHERE id = 't_gear_back'`).get();
    assert.equal(r.reversal_of, 't_gear_new', 'four days apart beats forty-eight');
  } finally {
    db.prepare(`DELETE FROM transactions WHERE id LIKE 't_gear_%'`).run();
  }
});

test('the Overview\'s typical month is the median of six, not the upper middle one', async () => {
  const S = await import('../server/spending.js');
  const months = A.lastWholeMonths(6);
  const per = months.map((m) => S.spendingMonth(m).totals.find((t) => t.currency === 'USD')?.spend || 0);
  assert.equal(S.typicalMonthlySpend().USD, A.round2(A.median(per)));
});

test('a schedule that will never run is not reported as overdue', async () => {
  const AS = await import('../server/autosync.js');
  // Demo mode, no keys: tick() never syncs, so "catching up within a minute"
  // was a promise Settings kept making forever.
  const st = AS.autoSyncStatus();
  assert.equal(st.enabled, true);
  assert.equal(st.lastRun, null);
  assert.equal(st.overdue, false);
  assert.equal(await AS.tick(), null);
});

test('a budget that is not a number is refused rather than stored', async () => {
  const B = await import('../server/budgets.js');
  assert.throws(() => B.setBudget('TRAVEL', 'USD', NaN), (e) => e.status === 400);
  assert.equal(B.listBudgets('USD').some((b) => b.category === 'TRAVEL'), false);
});

test('a goal edit is held to the same rules as a new goal', () => {
  const g = G.createGoal({ name: 'Cushion', kind: 'cash', target: 5000, currency: 'USD' });
  try {
    assert.throws(() => G.updateGoal(g.id, { target: -5 }), (e) => e.status === 400);
    assert.throws(() => G.updateGoal(g.id, { target: 'lots' }), (e) => e.status === 400);
    assert.throws(() => G.updateGoal(g.id, { name: '  ' }), (e) => e.status === 400);
    assert.equal(G.updateGoal(g.id, { target: 6000 }).target, 6000);
    assert.throws(() => G.updateGoal(999999, { target: 1 }), (e) => e.status === 404);
  } finally {
    G.deleteGoal(g.id);
  }
});
