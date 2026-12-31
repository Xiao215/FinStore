// Phase 4B, Spending: any two periods compared by category on like-for-like
// days, and a year read by month.
//
// A fixed clock (Monday 16 November 2026, Toronto) and invented figures for
// an invented person (Jane Doe, who shops at ACME).
//
//   npm test

import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';

process.env.TZ = 'America/Toronto';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-p4spend-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T17:00:00Z') });

const { default: db } = await import('../server/db.js');
const A = await import('../server/analytics.js');
const K = await import('../server/compare.js');
const S = await import('../server/spending.js');
const C = await import('../server/categories.js');
const ledgerRoutes = (await import('../server/routes/ledger.js')).default;

const TODAY = '2026-11-16';
assert.equal(A.today(), TODAY);

// ---------- the routes, on a local port ----------
const app = express();
app.use(express.json());
app.use(ledgerRoutes);
const server = http.createServer(app);
server.keepAliveTimeout = 0;
server.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}`;
const get = async (p) => {
  const r = await fetch(base + p);
  return { status: r.status, body: await r.json() };
};
test.after(() => server.close());

// ---------- fixtures ----------
const itemId = db.prepare(`INSERT INTO items (plaid_item_id, access_token, institution_name, is_demo, status)
  VALUES ('p4s', 'tok', 'ACME Bank', 0, 'ok')`).run().lastInsertRowid;
const acct = Number(db.prepare(`INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current)
  VALUES (?, 'pa_p4s', 'Jane Doe Chequing', 'depository', 'checking', 'USD', 5000)`).run(itemId).lastInsertRowid);
let n = 0;
const tx = (date, name, amount, category, detail = null, subcategory = null) => db.prepare(`
  INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, category_detail, subcategory, pending)
  VALUES (?, ?, ?, ?, ?, ?, 'USD', ?, ?, ?, 0)`).run(`p4s-${++n}`, acct, date, name, name, amount, category, detail, subcategory);

const GROC = 'FOOD_AND_DRINK_GROCERIES';
const takeout = C.createCategory({ label: 'Takeout', parent: 'FOOD_AND_DRINK' }).key;
// November so far: groceries, a coffee, takeout, and a post-dated charge after today.
tx('2026-11-03', 'ACME Grocer', 100, 'FOOD_AND_DRINK', GROC);
tx('2026-11-10', 'ACME Cafe', 20, 'FOOD_AND_DRINK', 'FOOD_AND_DRINK_COFFEE');
tx('2026-11-12', 'ACME Noodles', 30, 'FOOD_AND_DRINK', null, takeout);
tx('2026-11-20', 'ACME Store', 999, 'GENERAL_MERCHANDISE');
tx('2026-11-01', 'ACME Payroll', -3000, 'INCOME');
// October: groceries in the first half, a big shop after the 16th.
tx('2026-10-05', 'ACME Grocer', 80, 'FOOD_AND_DRINK', GROC);
tx('2026-10-20', 'ACME Store', 300, 'GENERAL_MERCHANDISE');
tx('2026-10-01', 'ACME Payroll', -3000, 'INCOME');
// May to September: groceries on the 5th, rising.
[50, 60, 70, 80, 90].forEach((amt, i) => tx(`2026-0${5 + i}-05`, 'ACME Grocer', amt, 'FOOD_AND_DRINK', GROC));
// A year ago.
tx('2025-11-04', 'ACME Grocer', 40, 'FOOD_AND_DRINK', GROC);

// ======================================================================
// Ranges: like-for-like days
// ======================================================================

test('previous period: a month so far is measured against the same days of the month before', () => {
  assert.deepEqual(K.previousPeriod({ from: '2026-11-01', to: '2026-11-16' }), { from: '2026-10-01', to: '2026-10-16', sameDays: true });
  // Day 30 of March against February stops at February's last day.
  assert.deepEqual(K.previousPeriod({ from: '2026-03-01', to: '2026-03-30' }), { from: '2026-02-01', to: '2026-02-28', sameDays: true });
  // A whole month against a whole month, whatever their lengths.
  assert.deepEqual(K.previousPeriod({ from: '2026-04-01', to: '2026-04-30' }), { from: '2026-03-01', to: '2026-03-31', sameDays: true });
  assert.deepEqual(K.previousPeriod({ from: '2026-03-01', to: '2026-03-31' }), { from: '2026-02-01', to: '2026-02-28', sameDays: true });
});

test('previous period: year to date, whole months, and any other range', () => {
  assert.deepEqual(K.previousPeriod({ from: '2026-01-01', to: '2026-11-16' }), { from: '2025-01-01', to: '2025-11-16', sameDays: true });
  // Year to date on Feb 29 is measured to Feb 28 the year before.
  assert.deepEqual(K.previousPeriod({ from: '2028-01-01', to: '2028-02-29' }), { from: '2027-01-01', to: '2027-02-28', sameDays: true });
  // From January 1st is read as the year so far, even when it ends on a month end.
  assert.deepEqual(K.previousPeriod({ from: '2026-01-01', to: '2026-03-31' }), { from: '2025-01-01', to: '2025-03-31', sameDays: true });
  // Three whole months against the three before.
  assert.deepEqual(K.previousPeriod({ from: '2026-02-01', to: '2026-04-30' }), { from: '2025-11-01', to: '2026-01-31', sameDays: false });
  assert.deepEqual(K.previousPeriod({ from: '2026-05-01', to: '2026-08-31' }), { from: '2026-01-01', to: '2026-04-30', sameDays: false });
  // Ten days against the ten before.
  assert.deepEqual(K.previousPeriod({ from: '2026-11-05', to: '2026-11-14' }), { from: '2026-10-26', to: '2026-11-04', sameDays: false });
});

test('a year before: month ends stay month ends', () => {
  assert.deepEqual(K.yearBefore({ from: '2028-02-01', to: '2028-02-29' }), { from: '2027-02-01', to: '2027-02-28', sameDays: true });
  assert.deepEqual(K.yearBefore({ from: '2026-11-01', to: '2026-11-16' }), { from: '2025-11-01', to: '2025-11-16', sameDays: true });
  assert.equal(K.shiftDate('2026-04-30', -1), '2026-03-31');
  assert.equal(K.shiftDate('2026-03-30', -1), '2026-02-28');
});

test('ranges are checked: real dates, from before to, at most three years', () => {
  const bad = (from, to, re) => assert.throws(() => K.parseRange(from, to), (e) => e.status === 400 && re.test(e.message));
  bad('2026-02-30', '2026-03-01', /real start date/);
  bad('2026-01-01', '2026-13-01', /real end date/);
  bad('2026-1-1', '2026-02-01', /real start date/);
  bad(undefined, '2026-02-01', /real start date/);
  bad(['2026-01-01'], '2026-02-01', /real start date/);
  bad('2026-03-01', '2026-02-01', /starts after it ends/);
  bad('2023-11-16', '2026-11-16', /three years/);
  // Exactly three years (one leap day in it) is fine.
  assert.deepEqual(K.parseRange('2023-11-17', '2026-11-16'), { from: '2023-11-17', to: '2026-11-16' });
  assert.deepEqual(K.parseRange('2026-11-16', '2026-11-16'), { from: '2026-11-16', to: '2026-11-16' });
});

// ======================================================================
// Two periods, by category
// ======================================================================

test('this month against last month: same days, categories and sub-categories, usual and trend', async () => {
  const { status, body: r } = await get('/api/spending/compare?currency=USD&from=2026-11-01&to=2026-11-30');
  assert.equal(status, 200);
  // Nothing has happened after today: the month is read to the 16th.
  assert.equal(r.a.from, '2026-11-01');
  assert.equal(r.a.to, TODAY);
  assert.equal(r.a.asked, '2026-11-30');
  assert.equal(r.a.spend, 150, 'the post-dated charge on the 20th is not "so far"');
  assert.equal(r.a.income, 3000);
  assert.equal(r.a.kept, 2850);
  assert.deepEqual([r.b.from, r.b.to, r.b.sameDays], ['2026-10-01', '2026-10-16', true]);
  assert.equal(r.b.spend, 80, "October's shop on the 20th is outside the same days");

  const food = r.categories.find((c) => c.category === 'FOOD_AND_DRINK');
  assert.equal(food.label, 'Food & drink');
  assert.equal(food.a, 150);
  assert.equal(food.b, 80);
  assert.equal(food.change, 70);
  assert.equal(food.countA, 3);
  assert.ok(!r.categories.some((c) => c.category === 'GENERAL_MERCHANDISE'), 'no shopping in either stretch');

  // Sub-categories: the bank's detail under its primary, and the person's own.
  const subs = Object.fromEntries(food.subs.map((s) => [s.key, s]));
  assert.equal(subs[GROC].a, 100);
  assert.equal(subs[GROC].b, 80);
  assert.equal(subs[GROC].label, 'Groceries');
  assert.equal(subs.FOOD_AND_DRINK_COFFEE.a, 20);
  assert.equal(subs[takeout].a, 30);
  assert.equal(subs[takeout].label, 'Takeout');
  assert.equal(food.subs[0].key, GROC, 'biggest first');

  // Usual: the median of May to October, each 1st to 16th.
  assert.deepEqual(r.usual, { months: 6, total: 75 });
  assert.equal(food.usual, 75);

  // Trend: twelve months ending with November.
  assert.equal(food.trend.length, 12);
  assert.equal(r.trendMonths[0], '2025-12');
  assert.equal(r.trendMonths[11], '2026-11');
  assert.deepEqual(food.trend.slice(-3).map((m) => m.total), [90, 80, 150]);

  assert.equal(r.merchants[0].merchant, 'ACME Grocer');
  assert.equal(r.merchants[0].total, 100);
  assert.equal(r.merchants[0].vs, 80);
  assert.deepEqual(r.daily.a.map((d) => d.date), ['2026-11-03', '2026-11-10', '2026-11-12']);
  assert.deepEqual(r.daily.b, [{ date: '2026-10-05', total: 80 }]);
});

test('against the same days a year earlier, and against a range picked by hand', async () => {
  const y = (await get('/api/spending/compare?currency=USD&from=2026-11-01&to=2026-11-16&vs=year')).body;
  assert.deepEqual([y.b.from, y.b.to], ['2025-11-01', '2025-11-16']);
  assert.equal(y.b.spend, 40);

  const m = (await get('/api/spending/compare?currency=USD&from=2026-10-01&to=2026-10-31&vsFrom=2026-05-01&vsTo=2026-09-30')).body;
  assert.equal(m.a.to, '2026-10-31', 'a past period is read whole');
  assert.equal(m.a.spend, 380);
  assert.equal(m.b.spend, 350);
  assert.equal(m.b.sameDays, false);
  assert.equal(m.b.days, 153);
  assert.equal(m.usual.months, 5, 'a month has a usual: May to September (April and before have no rows)');

  // Year to date has no "usual by this day of the month".
  const ytd = (await get('/api/spending/compare?currency=USD&from=2026-01-01&to=2026-11-16')).body;
  assert.equal(ytd.usual, null);
  assert.deepEqual([ytd.b.from, ytd.b.to], ['2025-01-01', '2025-11-16']);
  assert.equal(ytd.a.spend, 50 + 60 + 70 + 80 + 90 + 80 + 300 + 150);
  assert.equal(ytd.b.spend, 40);
});

test('the comparison refuses ranges it cannot read', async () => {
  const bad = async (qs, re) => {
    const r = await get(`/api/spending/compare?${qs}`);
    assert.equal(r.status, 400, qs);
    assert.match(r.body.error, re, qs);
  };
  await bad('from=2026-02-30&to=2026-03-01', /real start date/);
  await bad('to=2026-03-01', /real start date/);
  await bad('from=2026-03-01&to=2026-02-01', /starts after it ends/);
  await bad('from=2022-01-01&to=2026-11-16', /three years/);
  await bad('from=2026-11-01&to=2026-11-16&vsFrom=2026-10-01', /compare with needs a real end date/);
  await bad('from=2026-11-01&to=2026-11-16&vsFrom=2026-10-01&vsTo=2026-09-01', /compare with starts after it ends/);
  await bad('from=2026-11-01&to=2026-11-16&vs=forever', /Compare with/);
  await bad('from=2026-11-01&to=2026-11-16&currency=usd', /three-letter code/);
  await bad('from=2026-11-01&to=2026-11-16&from=2026-11-02', /real start date/);
});

// ======================================================================
// A year by month
// ======================================================================

test('a year by month: categories across twelve months, months still to come left empty', async () => {
  const { status, body: y } = await get('/api/spending/year?currency=USD&year=2026');
  assert.equal(status, 200);
  assert.equal(y.year, 2026);
  assert.equal(y.months.length, 12);
  assert.equal(y.through, TODAY);
  const food = y.categories.find((c) => c.category === 'FOOD_AND_DRINK');
  assert.deepEqual(food.months, [0, 0, 0, 0, 50, 60, 70, 80, 90, 80, 150, null]);
  assert.equal(food.total, 580);
  const groc = food.subs.find((s) => s.key === GROC);
  assert.deepEqual(groc.months.slice(4, 11), [50, 60, 70, 80, 90, 80, 100]);
  const shop = y.categories.find((c) => c.category === 'GENERAL_MERCHANDISE');
  // The post-dated charge on the 20th hasn't happened yet.
  assert.deepEqual(shop.months.slice(9), [300, 0, null]);
  assert.equal(y.categories[0].category, 'FOOD_AND_DRINK', 'biggest first');
  assert.equal(y.totals.spend[10], 150);
  assert.equal(y.totals.income[9], 3000);
  assert.equal(y.totals.income[11], null);
  assert.equal(y.totals.incomeTotal, 6000);
  assert.deepEqual(y.years, [2026, 2025]);

  const last = (await get('/api/spending/year?currency=USD&year=2025')).body;
  assert.equal(last.through, null, 'a past year is whole');
  assert.equal(last.totals.spend[10], 40);
  assert.equal(last.totals.spend[11], 0, 'a past month with nothing in it is zero, not unknown');
});

test('a year must be a real year up to this one', async () => {
  for (const year of ['abcd', '2027', '1969', '20266', '2026.0', '']) {
    const r = await get(`/api/spending/year?currency=USD&year=${year}`);
    assert.equal(r.status, 400, year);
    assert.match(r.body.error, /four digits/);
  }
  // No year means this one.
  assert.equal((await get('/api/spending/year?currency=USD')).body.year, 2026);
});
