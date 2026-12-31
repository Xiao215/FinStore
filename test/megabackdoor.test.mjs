// A mega backdoor Roth, as a workplace plan's feed reports it: after-tax money
// in, then a same-day (or next-day) "Source to Source" transfer pair moving it to
// the Roth source. Those dollars count toward the plan's total limit, never the
// deferral limit — and the match, once the plan's sources are entered in
// dollars, comes out too.
//
// Same setup as the other suites: a freshly seeded demo database in a temp
// directory, no network, no Plaid keys. Everything is built on a throwaway
// account so the demo's own 401(k) figures are untouched.
//
//   npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-mbr-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';

const { seedDemo } = await import('../server/demo.js');
const R = await import('../server/retirement.js');
const db = (await import('../server/db.js')).default;

seedDemo();
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const YEAR = R.getConfig().year;
const item = db.prepare('SELECT id FROM items LIMIT 1').get().id;
const acct = Number(db.prepare(`
  INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current)
  VALUES (?, 'mbr-test', 'Test Co 401(k)', 'investment', '401k', 'USD', 80000)`).run(item).lastInsertRowid);
const sec = db.prepare('SELECT id FROM securities LIMIT 1').get().id;
let n = 0;
const row = (date, type, subtype, amount, name) => db.prepare(`
  INSERT INTO investment_transactions (id, account_id, security_id, date, type, subtype, quantity, price, amount, fees, name, currency)
  VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?, 0, ?, 'USD')`).run(`mbr-${n++}`, acct, sec, `${YEAR}-${date}`, type, subtype, amount, name);
const cash = (date, amt) => row(date, 'cash', 'contribution', -amt, 'Plan Contribution');
const buyOnly = (date, amt) => row(date, 'buy', 'contribution', amt, 'Plan Contribution');
const pair = (date, amt) => {
  row(date, 'transfer', 'transfer', -amt, 'Source to Source/Fund to Fund Transfer In');
  row(date, 'transfer', 'transfer', amt, 'Source to Source/Fund to Fund Transfer Out');
};

// Front-loaded deferral + 50% match: $24,500 + $12,250 = $36,750 in three paychecks.
cash('01-02', 12250); cash('01-16', 12250); cash('01-30', 12250);
// Then after-tax only, converted each time — one booked the next day.
cash('04-10', 400); pair('04-10', 400);
cash('07-02', 400); pair('07-03', 400);
// Later paychecks the feed reports only as the fund purchase.
buyOnly('08-14', 400); pair('08-14', 400);
// A purchase on a day that also has its cash row is the same money, not twice.
cash('09-11', 400); buyOnly('09-11', 400); pair('09-11', 400);

const bucket = () => R.contributionStatus({ asOf: `${YEAR}-10-01` }).buckets.find((b) => b.key === 'workplace');
const mine = () => bucket().accounts.find((a) => a.accountId === acct);

const clearSources = () => R.saveWorkplaceSources({ accountId: acct, year: YEAR, sources: { pretax: null, roth: null, after_tax: null, match: null } });
test.after(clearSources);

test('transfer pairs are read as after-tax money converted to Roth', () => {
  const a = mine();
  assert.equal(a.afterTaxConverted, 1600, 'four $400 conversions, including the one booked a day late');
  assert.equal(a.allIn, 36750 + 1600, 'every dollar in still counts toward the total limit');
  assert.equal(a.total, 36750, 'the after-tax dollars are out of the deferral figure');
});

test('a paycheck reported only as the fund purchase is still counted, once', () => {
  // 3 × 12,250 + 4 × 400: the Aug buy-only day counts, the Sep buy beside its
  // cash row does not.
  assert.equal(mine().allIn, 38350);
});

test('with the plan sources entered in dollars, the deferral comes out exactly', () => {
  R.saveWorkplaceSources({ accountId: acct, year: YEAR, sources: { pretax: 24500, match: 12250, after_tax: 1600 } });
  try {
    const a = mine();
    assert.equal(a.employerMatch, 12250);
    assert.equal(a.total, 24500);
    assert.equal(a.allIn, 38350);
    assert.equal(a.employerCaveat, false, 'the caveat is answered once the sources are known');
    assert.equal(a.over, false);
  } finally {
    clearSources();
  }
});

test('without sources, deferral and match in one row are a question, not an over-contribution', () => {
  // 36,750 of deferral and match against a 24,500 limit: the feed cannot say
  // which is which, so it is never called over on its own.
  const a = mine();
  assert.equal(a.over, false);
  assert.equal(a.mayBeOver, true);
  assert.equal(a.employerCaveat, true);
});

test('a conversion is never credited beyond the contribution it belongs to', () => {
  const conv = R.convertedByDate(
    [
      { date: `${YEAR}-05-01`, name: 'Source to Source/Fund to Fund Transfer In', amount: -900 },
      { date: `${YEAR}-05-01`, name: 'Source to Source/Fund to Fund Transfer Out', amount: 900 },
      // A lone leg with no twin is not a conversion.
      { date: `${YEAR}-05-20`, name: 'Source to Source/Fund to Fund Transfer Out', amount: 300 },
      // Too far from any contribution to be credited to one.
      { date: `${YEAR}-06-30`, name: 'Source to Source/Fund to Fund Transfer In', amount: -200 },
      { date: `${YEAR}-06-30`, name: 'Source to Source/Fund to Fund Transfer Out', amount: 200 },
    ],
    [{ date: `${YEAR}-05-01`, amount: 500 }, { date: `${YEAR}-05-20`, amount: 300 }],
  );
  assert.deepEqual([...conv], [[`${YEAR}-05-01`, 500]]);
});

test('going past the plan total limit is the alert, not the deferral line', async () => {
  const { generateInsights } = await import('../server/insights.js');
  R.saveConfig({ limits: { workplace_total: 30000 } });
  try {
    const hit = generateInsights({ asOf: `${YEAR}-10-01` }).insights.find((i) => i.id === `contrib-total-over-${YEAR}`);
    assert.ok(hit, 'over the total limit is raised');
    assert.equal(hit.severity, 'alert');
  } finally {
    R.saveConfig({ limits: { workplace_total: null } });
  }
});

test('a match percentage is refused, and a source must be dollars', () => {
  assert.throws(() => R.saveConfig({ matchPct: 50 }), (e) => e.status === 400);
  assert.throws(() => R.saveWorkplaceSources({ accountId: acct, year: YEAR, sources: { match: -5 } }), (e) => e.status === 400);
  assert.throws(() => R.saveWorkplaceSources({ accountId: acct, year: YEAR, sources: { match: 'lots' } }), (e) => e.status === 400);
  assert.throws(() => R.saveWorkplaceSources({ accountId: acct, year: YEAR, sources: { bonus: 5 } }), (e) => e.status === 400);
});

test('a forfeiture credit is not a contribution, and a cent over is not over', () => {
  row('06-23', 'cash', 'deposit', -1.51, 'Miscellaneous Credit to Forfeiture Account');
  cash('03-26', 0.01);
  assert.equal(mine().allIn, 38350.01, 'the forfeiture is left out; the penny true-up is real money');
  R.saveWorkplaceSources({ accountId: acct, year: YEAR, sources: { pretax: 24500.01, match: 12250, after_tax: 1600 } });
  try {
    assert.equal(mine().over, false, '$24,500.01 against $24,500 is rounding, not an over-contribution');
  } finally {
    clearSources();
  }
});

test('someone using a mega backdoor hears how much room is left', async () => {
  const { generateInsights } = await import('../server/insights.js');
  const hit = generateInsights({ asOf: `${YEAR}-10-01` }).insights.find((i) => i.id === `contrib-mbr-room-${YEAR}`);
  assert.ok(hit, 'after-tax conversions were seen, so the room is worth saying');
  assert.match(hit.title, /mega backdoor room/);
});
