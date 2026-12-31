// Phase 2.5 and 2.6: like-for-like comparisons and the insight diet.
//
// A fixed clock (Sunday 15 March 2026, Toronto) and a fixture of an ordinary
// life with no real figures in it: pay every second Friday, rent on the 1st, a
// card paid by autopay, a streaming subscription, weekly groceries, a utility
// bill, odd debit purchases, and a coffee on most days (two on Mondays). On that, an ordinary week
// must ask nothing of anyone; a real double charge must; and comparisons on the
// 15th must be made against the 1st to the 15th of other months.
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
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-insights2-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

// A fixed clock: nothing below reads the wall clock.
mock.timers.enable({ apis: ['Date'], now: new Date('2026-03-15T16:00:00Z') });

const { default: db } = await import('../server/db.js');
const { applyAllRules } = await import('../server/rules.js');
const A = await import('../server/analytics.js');
const C = await import('../server/compare.js');
const I = await import('../server/insights.js');
const N = await import('../server/notify.js');
const { monthReview } = await import('../server/review.js');
const { default: insightsRouter } = await import('../server/routes/insights.js');

const TODAY = '2026-03-15';
assert.equal(A.today(), TODAY);

// ---------- fixture ----------

const item = db.prepare(`INSERT INTO items (plaid_item_id, access_token, institution_name, is_demo, status, last_sync)
  VALUES ('it1', 'tok', 'Bank', 0, 'ok', '2026-03-15 15:00:00')`).run().lastInsertRowid;
// The feed syncs the day it is read; a later asOf moves it along.
const syncedOn = (date) => db.prepare('UPDATE items SET last_sync = ? WHERE id = ?').run(`${date} 15:00:00`, item);
const acct = (name, type, subtype, balance, limit = null) => db.prepare(`INSERT INTO accounts
  (item_id, plaid_account_id, name, type, subtype, currency, balance_current, credit_limit)
  VALUES (?, ?, ?, ?, ?, 'USD', ?, ?)`).run(item, `pa_${name}`, name, type, subtype, balance, limit).lastInsertRowid;
const CHK = acct('Checking', 'depository', 'checking', 8000);
const CARD = acct('Card', 'credit', 'credit card', 900, 10000);

let n = 0;
const tx = (account, date, name, amount, category, detail = null) => {
  const id = `t${++n}`;
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, category_detail, pending)
    VALUES (?, ?, ?, ?, ?, ?, 'USD', ?, ?, 0)`).run(id, account, date, name, name, amount, category, detail);
  return id;
};
const drop = (...ids) => { for (const id of ids) db.prepare('DELETE FROM transactions WHERE id = ?').run(id); };
// The subscription goes from $15.49 to $17.99 on March 3, for the tests that
// need a price rise; the ordinary week has none.
const priceOn = (amount) => db.prepare(`UPDATE transactions SET amount = ? WHERE merchant = 'STREAMFLIX' AND date = '2026-03-03'`).run(amount);
const raisePrice = (t) => { priceOn(17.99); t.after(() => priceOn(15.49)); };

const START = '2025-09-01';
const days = A.daysBetween(START, TODAY);
for (let i = 0; i <= days; i++) {
  const d = A.addDays(START, i);
  const dom = Number(d.slice(8, 10));
  const dow = new Date(`${d}T12:00:00`).getDay();
  // Pay every second Friday.
  if (dow === 5 && A.daysBetween('2025-09-05', d) % 14 === 0) tx(CHK, d, 'EMPLOYER PAYROLL', -2500, 'INCOME', 'INCOME_WAGES');
  if (dom === 1) tx(CHK, d, 'PROPERTY MGMT RENT', 1800, 'RENT_AND_UTILITIES');
  if (dom === 3) tx(CARD, d, 'STREAMFLIX', 15.49, 'ENTERTAINMENT');
  if (dom === 12) tx(CHK, d, 'CITY HYDRO', 90 + ((i * 7) % 40), 'RENT_AND_UTILITIES');
  if (dom === 20) {
    const amt = 850 + ((i * 13) % 120);
    tx(CHK, d, 'CARD AUTOPAY', amt, 'LOAN_PAYMENTS', 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT');
    tx(CARD, A.addDays(d, 1), 'PAYMENT THANK YOU', -amt, 'LOAN_PAYMENTS', 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT');
  }
  // Groceries on Saturdays, never the same amount twice running.
  if (dow === 6) tx(CARD, d, 'FRESH MARKET', 70 + ((i * 11) % 45) + 0.37, 'FOOD_AND_DRINK');
  // Odd debit purchases every third day, never a schedule: the daily drift
  // the forecast spreads between bills.
  if (i % 3 === 1) tx(CHK, d, 'CORNER PHARMACY', [18.2, 64.5, 139.9, 33.15, 92.4][i % 5], 'GENERAL_MERCHANDISE');
  // A coffee every weekday, and a second one on Mondays: a habit.
  if (dow >= 1 && dow <= 5) tx(CARD, d, 'CORNER CAFE', 4.75, 'FOOD_AND_DRINK');
  if (dow === 1) tx(CARD, d, 'CORNER CAFE', 4.75, 'FOOD_AND_DRINK');
}
applyAllRules();

const needsYou = (opts = {}) => I.generateInsights(opts).insights
  .filter((i) => (i.severity === 'alert' || i.severity === 'watch') && i.kind !== 'connection' && i.kind !== 'stale_data');
const ofKind = (kind, opts = {}) => I.generateInsights(opts).insights.filter((i) => i.kind === kind);
const spendBetween = (from, to) => A.round2(db.prepare(`SELECT SUM(amount) AS s FROM transactions
  WHERE ${A.SPEND_FILTER} AND currency = 'USD' AND date BETWEEN ? AND ?`).get(from, to).s || 0);

// ---------- 2.5 like-for-like ----------

test('the same days of another month: day 15 against the 1st to the 15th, short months capped', () => {
  assert.deepEqual(C.comparableRange('2026-03-15', '2026-02'), { month: '2026-02', from: '2026-02-01', to: '2026-02-15' });
  assert.deepEqual(C.sameDaysWindows('2026-03-15', 3).map((w) => w.to), ['2025-12-15', '2026-01-15', '2026-02-15']);
  // Day 30 of a 31-day month against February stops at February's last day.
  assert.equal(C.comparableDay('2026-03-30', '2026-02'), 28);
  assert.equal(C.comparableDay('2028-03-30', '2028-02'), 29, 'a leap year has a 29th');
  assert.equal(C.comparableDay('2026-03-30', '2026-01'), 30);
  // The last day of a month is a whole month, against whole months.
  assert.equal(C.comparableDay('2026-04-30', '2026-03'), 31);
  assert.equal(C.comparableDay('2026-02-28', '2026-01'), 31);
  assert.deepEqual(C.monthToDate('2026-03-15'), { month: '2026-03', from: '2026-03-01', to: '2026-03-15' });
});

test('the month review compares day 15 with the 1st to the 15th of last month, never with all of it', () => {
  const r = monthReview({ month: '2026-03', currency: 'USD', asOf: TODAY });
  const sameDays = spendBetween('2026-02-01', '2026-02-15');
  const whole = spendBetween('2026-02-01', '2026-02-28');
  assert.ok(whole > sameDays + 100, 'the fixture has a real second half of February to leave out');
  assert.equal(r.prev.spend, sameDays);
  assert.equal(r.prev.through, '2026-02-15');
  assert.equal(r.prev.sameDays, true);
  assert.equal(r.prev.whole.spend, whole);
  assert.equal(r.spendChange, A.round2(((r.spend - sameDays) / sameDays) * 100));

  // A finished month is compared whole with the whole month before it.
  const feb = monthReview({ month: '2026-02', currency: 'USD', asOf: TODAY });
  assert.equal(feb.prev.spend, spendBetween('2026-01-01', '2026-01-31'));
  assert.equal(feb.prev.sameDays, false);
});

test('spending pace is measured against the same days of earlier months, and says so', (t) => {
  // An ordinary half-month says nothing.
  assert.equal(ofKind('spend_pace').length, 0);
  const sofa = tx(CHK, '2026-03-10', 'FURNITURE OUTLET', 2400, 'HOME_IMPROVEMENT');
  t.after(() => drop(sofa));
  const [pace] = ofKind('spend_pace');
  assert.ok(pace, 'a $2,400 sofa on top of an ordinary month is well ahead of pace');
  assert.equal(pace.severity, 'watch');
  const usual = A.median(C.sameDaysWindows(TODAY, 6).map((w) => spendBetween(w.from, w.to)));
  const cur = spendBetween('2026-03-01', TODAY);
  assert.equal(pace.amount, A.round2(cur - usual), 'against the 1st to the 15th of the six months before');
  assert.match(pace.detail, /by the same day of a typical month/);
  // The landing figure adds what the rest of a usual month adds, not this
  // month's pace stretched: the sofa is not bought twice.
  const rest = A.median(C.sameDaysWindows(TODAY, 6).map((w) => spendBetween(w.from, A.monthEnd(w.month)) - spendBetween(w.from, w.to)));
  assert.match(pace.detail, new RegExp(`lands near ${I.money(A.round2(cur + rest), 'USD').replace('$', '\\$')}`));
});

test('a month\'s net-worth change leaves out an account that joined during it', (t) => {
  const snap = db.prepare('INSERT OR REPLACE INTO balance_snapshots (account_id, date, balance) VALUES (?, ?, ?)');
  snap.run(CHK, '2026-02-28', 7000);
  snap.run(CARD, '2026-02-28', 1000);
  snap.run(CHK, '2026-03-15', 8000);
  snap.run(CARD, '2026-03-15', 900);
  // A brokerage linked on the 10th with $20,000 in it, up $500 since.
  const brk = acct('Brokerage', 'investment', 'brokerage', 20500);
  snap.run(brk, '2026-03-10', 20000);
  snap.run(brk, '2026-03-15', 20500);
  t.after(() => {
    db.prepare('DELETE FROM balance_snapshots').run();
    db.prepare('DELETE FROM accounts WHERE id = ?').run(brk);
  });
  const { netWorth } = monthReview({ month: '2026-03', currency: 'USD', asOf: TODAY });
  // $1,000 more in checking, $100 less owed on the card, $500 of market:
  // the $20,000 the brokerage arrived with is when counting began.
  assert.equal(netWorth.change, 1600);
  assert.equal(netWorth.joined, 20000);
  assert.equal(netWorth.to, 27600);
  assert.equal(netWorth.from, 26000, 'the start on today\'s footing');
});

// ---------- 2.6 the insight diet ----------

test('an ordinary week asks nothing: "Needs you" is empty', () => {
  const urgent = needsYou();
  assert.deepEqual(urgent.map((i) => `${i.kind}: ${i.title}`), []);
  // The coffees on Mondays are a habit, not a duplicate.
  assert.equal(ofKind('duplicate_charge').length, 0);
  // And none of the evergreen restatements of a card are findings any more.
  const kinds = new Set(I.generateInsights({}).insights.map((i) => i.kind));
  for (const k of ['subscription_total', 'large_charge', 'savings_rate', 'net_worth', 'pay_cycle', 'refunds', 'cash_drag', 'idle_cash', 'budget_setup']) {
    assert.equal(kinds.has(k), false, k);
  }
});

test('card utilisation is by band, and skips a card that is not in net worth', (t) => {
  const other = acct('Parent card', 'credit', 'credit card', 4750, 5000);
  t.after(() => db.prepare('DELETE FROM accounts WHERE id = ?').run(other));
  db.prepare('UPDATE accounts SET include_in_net_worth = 0 WHERE id = ?').run(other);
  assert.equal(ofKind('credit_utilization').length, 0, 'someone else\'s card is not the person\'s to pay down');
  db.prepare('UPDATE accounts SET include_in_net_worth = 1 WHERE id = ?').run(other);
  const [u] = ofKind('credit_utilization');
  assert.equal(u.id, `util-${other}-90`, 'the band, not the month');
  assert.equal(u.severity, 'watch', 'near the limit, a purchase can be declined');
});

test('a real double charge is flagged; a daily coffee habit is not', (t) => {
  const a = tx(CARD, '2026-03-13', 'HARDWARE DEPOT', 86.4, 'GENERAL_MERCHANDISE');
  const b = tx(CARD, '2026-03-13', 'HARDWARE DEPOT', 86.4, 'GENERAL_MERCHANDISE');
  // Two identical coffees on the same Friday, at a café visited every weekday.
  const c = tx(CARD, '2026-03-13', 'CORNER CAFE', 4.75, 'FOOD_AND_DRINK');
  t.after(() => drop(a, b, c));
  const dups = ofKind('duplicate_charge');
  assert.equal(dups.length, 1, dups.map((d) => d.title).join('; '));
  assert.match(dups[0].title, /^\$86\.40 charged twice by HARDWARE DEPOT$/);
  // About 2.5% of an ordinary month: worth a phone call.
  assert.equal(dups[0].severity, 'alert');
  assert.ok(needsYou().some((i) => i.id === dups[0].id));
});

test('a price rise on a fixed-price stream keeps one id from month to month', (t) => {
  raisePrice(t);
  const [rise] = ofKind('price_increase');
  assert.ok(rise, 'STREAMFLIX went from $15.49 to $17.99 on March 3');
  assert.equal(rise.severity, 'watch');
  assert.doesNotMatch(rise.id, /\d{4}-\d{2}/, 'no date in the id: the date of the latest charge moves every month');

  const april = tx(CARD, '2026-04-03', 'STREAMFLIX', 17.99, 'ENTERTAINMENT');
  const may = tx(CARD, '2026-05-03', 'STREAMFLIX', 17.99, 'ENTERTAINMENT');
  t.after(() => { drop(april, may); syncedOn(TODAY); I.undismissAll(); });
  syncedOn('2026-04-15');
  const [inApril] = ofKind('price_increase', { asOf: '2026-04-15' });
  assert.equal(inApril?.id, rise.id);

  // Dismissed in April, it stays dismissed in May.
  I.dismissInsight(rise.id);
  syncedOn('2026-05-15');
  assert.equal(ofKind('price_increase', { asOf: '2026-05-15' }).length, 0);
  const all = I.generateInsights({ asOf: '2026-05-15', includeDismissed: true }).insights;
  assert.ok(all.some((i) => i.id === rise.id), 'still true in May, still the same id');
});

test('low cash is told once per episode, not every morning the low point moves', async () => {
  db.prepare('DELETE FROM notifications').run();
  // A week's look-ahead between paydays: the low point is the end of the week,
  // so it moves a day every day. Every balance is "low" under the first
  // threshold, and none under the second.
  const low = { lowBalance: { threshold: 1e9, days: 7 } };
  const fine = { lowBalance: { threshold: -1e9, days: 7 } };
  const settings = (patch) => ({ ...N.notificationSettings(), channels: { os: false, browser: false }, ...patch });
  const say = async (asOf, patch) => {
    // Synced that morning: a stale feed is never a low-cash alarm.
    syncedOn(asOf);
    const cs = N.buildCandidates({ asOf, settings: settings(patch) }).filter((c) => c.category === 'low_balance');
    await N.recordAndDeliver(cs, { settings: settings(patch), demo: false });
    return cs;
  };
  const told = () => db.prepare(`SELECT key FROM notifications WHERE category = 'low_balance' ORDER BY id`).all().map((r) => r.key);

  const day1 = await say('2026-03-21', low);
  assert.equal(day1.length, 1);
  const day2 = await say('2026-03-22', low);
  assert.equal(day2.length, 1, 'still low the next morning');
  assert.notEqual(day2[0].title, day1[0].title, 'the low point moved a day (the old key was its date)');
  assert.equal(day2[0].key, day1[0].key, 'the same episode, whatever day the low point lands on');
  assert.deepEqual(told(), ['lowcash:USD:2026-03-21'], 'said once');

  // A check that finds nothing low ends the episode; the next low is news again.
  assert.equal((await say('2026-03-23', fine)).length, 0);
  await say('2026-03-24', low);
  assert.deepEqual(told(), ['lowcash:USD:2026-03-21', 'lowcash:USD:2026-03-24']);
});

test('undo brings back the one finding it was for, not every dismissed one', async (t) => {
  // Two findings to dismiss: a double charge and the price rise.
  const a = tx(CARD, '2026-03-14', 'HARDWARE DEPOT', 52.1, 'GENERAL_MERCHANDISE');
  const b = tx(CARD, '2026-03-14', 'HARDWARE DEPOT', 52.1, 'GENERAL_MERCHANDISE');
  t.after(() => { drop(a, b); I.undismissAll(); });
  raisePrice(t);
  const [dup] = ofKind('duplicate_charge');
  const [rise] = ofKind('price_increase');
  assert.ok(dup && rise);

  I.dismissInsight(dup.id);
  I.dismissInsight(rise.id);
  I.undismissInsight(dup.id);
  const live = new Set(I.generateInsights({}).insights.map((i) => i.id));
  assert.ok(live.has(dup.id), 'the one undone is back');
  assert.ok(!live.has(rise.id), 'the other stays dismissed');

  // A snooze is undone the same way.
  I.snoozeInsight(dup.id, 30);
  assert.ok(!I.generateInsights({}).insights.some((i) => i.id === dup.id));
  I.undismissInsight(dup.id);
  assert.ok(I.generateInsights({}).insights.some((i) => i.id === dup.id));

  // And through the route the toast's Undo calls.
  I.dismissInsight(dup.id);
  const app = express();
  app.use(express.json());
  app.use(insightsRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => server.close());
  const post = (body) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, path: '/api/insights/restore', method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
      let s = '';
      res.on('data', (c) => { s += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(s) }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
  const res = await post({ id: dup.id });
  assert.equal(res.status, 200);
  const ids = new Set(res.body.insights.map((i) => i.id));
  assert.ok(ids.has(dup.id) && !ids.has(rise.id));
  assert.equal((await post({ id: 42 })).status, 400);
});
