// Phase 2, "a forward view that works on real data": recurring v2, bills the
// person rules on, and safe to spend.
//
// A fixture built from shapes seen in real bank data (no real figures, no real
// names): biweekly payroll with an off-cycle deposit under the same descriptor,
// a second job paid on the 15th and the last day (moved to Friday when that is
// a weekend), rent and utilities sent by e-transfer to one landlord, a card
// autopay whose credit leg the bank calls income, two subscriptions at one
// merchant, an annual insurance charge, a gym that skipped a month, a few
// dollars of interest each month, a monthly transfer to savings, everyday
// noise, and a second currency with bills but no pay.
//
//   npm test

import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.TZ = 'America/Toronto';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-recurring2-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

// A fixed clock: nothing below reads the wall clock. 2026-06-20 is a Saturday.
mock.timers.enable({ apis: ['Date'], now: new Date('2026-06-20T16:00:00Z') });

const { default: db } = await import('../server/db.js');
const { applyAllRules } = await import('../server/rules.js');
const { today, addDays, round2 } = await import('../server/analytics.js');
const R = await import('../server/recurring.js');
const F = await import('../server/forecast.js');
const B = await import('../server/bills.js');

const TODAY = '2026-06-20';
assert.equal(today(), TODAY);

// ---------- fixture ----------
const item = db.prepare(`INSERT INTO items (plaid_item_id, access_token, institution_name, is_demo) VALUES ('it1', 'tok', 'Bank', 0)`).run().lastInsertRowid;
const acct = (name, type, subtype, { currency = 'USD', current = 0, available = null } = {}) => db.prepare(`
  INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current, balance_available)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(item, `pa_${name}`, name, type, subtype, currency, current, available).lastInsertRowid;
const CHK = acct('Checking', 'depository', 'checking', { current: 4300, available: 4200 });
const SAV = acct('Savings', 'depository', 'savings', { current: 20000, available: 20000 });
const CARD = acct('Card', 'credit', 'credit card', { current: 1350.4 });
const CAD_CHK = acct('Chequing CAD', 'depository', 'checking', { currency: 'CAD', current: 1500, available: 1500 });

let n = 0;
const tx = (account, date, name, amount, category, detail = null, currency = 'USD') => {
  if (date > TODAY) return null;
  const id = `t${++n}`;
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, category_detail, pending)
    VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, 0)`).run(id, account, date, name, amount, currency, category, detail);
  return id;
};

// Deterministic noise.
let seed = 7;
const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const pad = (x) => String(x).padStart(2, '0');
const months = [];
for (let i = 35; i >= 0; i--) {
  const d = new Date(Date.UTC(2026, 5 - i, 1));
  months.push(`${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`);
}
const lastDay = (ym) => new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).getUTCDate();
const weekday = (date) => new Date(`${date}T12:00:00Z`).getUTCDay();
const toFriday = (date) => (weekday(date) === 6 ? addDays(date, -1) : weekday(date) === 0 ? addDays(date, -2) : date);
const recent = months.slice(-14); // the last fourteen months carry the everyday streams

// Biweekly payroll, Fridays, the last on 2026-06-12; one off-cycle deposit
// under the same descriptor.
for (let d = '2025-05-30'; d <= TODAY; d = addDays(d, 14)) {
  tx(CHK, d, `ACME CORP PAYROLL PPD ID: X${d.replace(/-/g, '')}`, -2500, 'INCOME', 'INCOME_WAGES');
}
tx(CHK, '2026-03-18', 'ACME CORP PAYROLL PPD ID: B7781', -800, 'INCOME', 'INCOME_WAGES');

// Semi-monthly pay: the 15th and the last day, moved back to Friday.
for (const ym of recent) {
  tx(CHK, toFriday(`${ym}-15`), 'BETA LLC DIRECT DEP', -1100, 'INCOME', 'INCOME_WAGES');
  tx(CHK, toFriday(`${ym}-${lastDay(ym)}`), 'BETA LLC DIRECT DEP', -1100, 'INCOME', 'INCOME_WAGES');
}

for (const ym of recent) {
  // Rent and utilities to the same landlord, by e-transfer.
  tx(CHK, `${ym}-01`, `INTERAC E-TRANSFER TO JANE DOE REF${ym.replace('-', '')}A`, 2000, 'TRANSFER_OUT', 'TRANSFER_OUT_ACCOUNT_TRANSFER');
  tx(CHK, `${ym}-22`, `INTERAC E-TRANSFER TO JANE DOE REF${ym.replace('-', '')}B`, round2(80 + rand() * 40), 'TRANSFER_OUT', 'TRANSFER_OUT_ACCOUNT_TRANSFER');
  // The card autopay, a different amount each month; the card's leg says income.
  const paid = round2(900 + rand() * 800);
  tx(CHK, `${ym}-25`, 'ACMEBANK CARD AUTOPAY PPD ID: 4567AB', paid, 'LOAN_PAYMENTS', 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT');
  tx(CARD, addDays(`${ym}-25`, 1), 'AUTOMATIC PAYMENT - THANK YOU', -paid, 'INCOME', 'INCOME_OTHER_INCOME');
  // To savings, both legs.
  tx(CHK, `${ym}-02`, 'Online Transfer to SAV ...1234', 300, 'TRANSFER_OUT', 'TRANSFER_OUT_SAVINGS');
  tx(SAV, `${ym}-02`, 'Online Transfer from CHK ...9876', -300, 'TRANSFER_IN', 'TRANSFER_IN_ACCOUNT_TRANSFER');
  // A few dollars of interest on the 21st: money in, on a rhythm, not pay.
  tx(CHK, `${ym}-21`, 'INTEREST PAYMENT', -round2(1.5 + rand()), 'INCOME', 'INCOME_INTEREST_EARNED');
  // Two subscriptions at one merchant.
  tx(CARD, `${ym}-03`, 'APPLE.COM/BILL 866-712-7753', 2.99, 'GENERAL_SERVICES');
  tx(CARD, `${ym}-17`, 'APPLE.COM/BILL 866-712-7753', 14.99, 'ENTERTAINMENT');
  // A gym that skipped February.
  if (ym !== '2026-02') tx(CARD, `${ym}-08`, 'FITCO CLUB #221', 45, 'PERSONAL_CARE');
  // Everyday noise.
  for (let i = 0; i < 6; i++) tx(CARD, `${ym}-${pad(1 + Math.floor(rand() * 27))}`, 'GROCER MART #12', round2(20 + rand() * 90), 'FOOD_AND_DRINK');
  for (let i = 0; i < 4; i++) tx(CARD, `${ym}-${pad(1 + Math.floor(rand() * 27))}`, 'CORNER CAFE', round2(4 + rand() * 6), 'FOOD_AND_DRINK');
  // The other currency: a bill, and no pay at all.
  tx(CAD_CHK, `${ym}-10`, 'CITY HYDRO', 60, 'RENT_AND_UTILITIES', null, 'CAD');
}
// An annual charge on the 14th (paid the Monday after when that is a weekend):
// it needs three years to show three times.
for (const d of ['2023-09-14', '2024-09-16', '2025-09-15']) tx(CARD, d, 'NORTHSTAR INSURANCE', 480, 'GENERAL_SERVICES');

applyAllRules();

const find = (streams, re, extra = () => true) => streams.find((s) => re.test(s.merchant) && extra(s));
const cash = () => R.detectStreams({ scope: 'cash' });
const spend = () => R.detectStreams({ scope: 'spend' });

// ---------- 2.1 recurring v2 ----------
test('biweekly payroll is found through an off-cycle deposit, and dated on its own rhythm', () => {
  const pay = find(cash(), /acme/i);
  assert.ok(pay, 'payroll is detected');
  assert.equal(pay.cadence, 'biweekly');
  assert.equal(pay.salary, true);
  assert.equal(pay.extra, 1, 'the off-cycle deposit is an extra event, not a break');
  assert.equal(pay.amount, 2500);
  assert.equal(pay.lastDate, '2026-06-12');
  assert.equal(pay.nextDate, '2026-06-26');
  assert.equal(pay.monthly, round2((2500 * 26) / 12));
});

test('semi-monthly pay is told apart from every two weeks, and anchored on its days', () => {
  const pay = find(cash(), /beta/i);
  assert.ok(pay);
  assert.equal(pay.cadence, 'semimonthly');
  assert.deepEqual(pay.anchorDays, [15, 31]);
  assert.equal(pay.salary, true);
  assert.equal(pay.nextDate, '2026-06-30');
  assert.equal(pay.monthly, 2200);
});

test('rent and utilities to one landlord are two streams, and monthly means monthly', () => {
  const all = cash().filter((s) => s.merchantKey === 'interac jane doe');
  assert.equal(all.length, 2);
  const rent = all.find((s) => s.amount === 2000);
  const util = all.find((s) => s.amount < 200);
  assert.ok(rent && util);
  assert.equal(rent.cadence, 'monthly');
  assert.deepEqual(rent.anchorDays, [1]);
  assert.equal(rent.nextDate, '2026-07-01');
  // A $2,000 rent is $2,000 a month, not 2000 × 30.44 ÷ 31.
  assert.equal(rent.monthly, 2000);
  assert.equal(rent.variable, false);
  assert.ok(util.minAmount >= 80 && util.maxAmount <= 120, 'the utilities band holds only utilities');
  assert.equal(util.nextDate, '2026-06-22');
  // The stream seen most keeps the merchant's own key.
  assert.ok(all.some((s) => s.key === 'out|USD|interac jane doe'));
});

test('a card autopay is a cash stream of kind card_payment, judged on rhythm', () => {
  const ap = find(cash(), /acmebank/i);
  assert.ok(ap);
  assert.equal(ap.kind, 'card_payment');
  assert.equal(ap.cadence, 'monthly');
  assert.equal(ap.variable, true);
  assert.equal(ap.nextDate, '2026-06-25');
  assert.equal(find(spend(), /acmebank/i), undefined, 'and is never spending');
});

test('two subscriptions at one merchant are two streams', () => {
  const apple = spend().filter((s) => s.merchantKey === R.merchantKey('APPLE.COM/BILL 866-712-7753'));
  assert.deepEqual(apple.map((s) => s.amount).sort((a, b) => a - b), [2.99, 14.99]);
  assert.ok(apple.every((s) => s.cadence === 'monthly' && s.status === 'active'));
  assert.equal(new Set(apple.map((s) => s.key)).size, 2);
});

test('an annual charge is found over three years', () => {
  const ins = find(spend(), /northstar/i);
  assert.ok(ins, 'annual charge detected');
  assert.equal(ins.cadence, 'annual');
  assert.equal(ins.status, 'active');
  assert.equal(ins.nextDate, '2026-09-14');
  assert.equal(ins.monthly, 40);
});

test('a skipped month does not disqualify a stream', () => {
  const gym = find(spend(), /fitco/i);
  assert.ok(gym);
  assert.equal(gym.cadence, 'monthly');
  assert.equal(gym.skipped, 1);
  assert.equal(gym.status, 'active');
  assert.equal(gym.nextDate, '2026-07-08');
});

test('savings and interest are not pay; savings is not a cash account', () => {
  const streams = cash();
  const interest = find(streams, /interest/i);
  assert.ok(interest, 'interest is a stream');
  assert.equal(interest.salary, false);
  assert.ok(!streams.some((s) => s.direction === 'in' && s.accountId === SAV), 'nothing landing in savings is income');
  assert.deepEqual(streams.filter((s) => s.salary).map((s) => s.merchant).sort(), [find(streams, /acme/i).merchant, find(streams, /beta/i).merchant].sort());
});

test('late pay is not pulled to today; a late bill is, and the schedule keeps its own dates', () => {
  // Standing on 2026-06-28, the 06-26 pay never arrived in this ledger.
  const up = R.upcoming({ within: 20, asOf: '2026-06-28' });
  const acme = up.filter((e) => /acme/i.test(e.merchant) && e.direction === 'in');
  assert.ok(!acme.some((e) => e.date === '2026-06-28'), 'late pay is not cash today');
  assert.equal(acme[0].date, '2026-07-10', 'the next pay is on the old rhythm, not today + 14');
  // Standing on 2026-07-03 with no July rent paid: rent lands today, then 08-01.
  const up2 = R.upcoming({ within: 40, asOf: '2026-07-03' });
  const rent = up2.filter((e) => e.amount === 2000);
  assert.deepEqual(rent.map((e) => e.date), ['2026-07-03', '2026-08-01']);
  assert.equal(rent[0].late, true);
});

// ---------- 2.3 safe to spend ----------
test('safe to spend: spending accounts only, card balance due, next salary', () => {
  const s = F.safeToSpend({ currency: 'USD' });
  const util = cash().find((x) => x.merchantKey === 'interac jane doe' && x.amount < 200);
  assert.equal(s.cash, 4200, 'available balance of chequing only — not savings');
  assert.equal(s.until, '2026-06-26', 'the next payday, not the interest on the 21st');
  assert.match(s.nextIncome.merchant, /acme/i);
  assert.deepEqual(s.bills.map((b) => b.date), ['2026-06-22']);
  assert.equal(s.billsDue, util.amount);
  assert.equal(s.cards.length, 1);
  assert.equal(s.cards[0].counted, true);
  assert.equal(s.cards[0].dueDate, '2026-06-25');
  assert.equal(s.cardsDue, 1350.4, 'the card balance, not a typical autopay');
  assert.equal(s.buffer, 500);
  assert.equal(s.bufferIsDefault, true);
  assert.equal(s.amount, round2(4200 - util.amount - 1350.4 - 500));
  assert.notEqual(s.amount, 4200 - 500);
});

test('a card paid after payday is not counted against this pay period', () => {
  // Standing on 2026-06-13: the next pay is the second job's on Monday the
  // 15th, and the card's autopay is not until the 25th.
  const s = F.safeToSpend({ currency: 'USD', asOf: '2026-06-13' });
  assert.equal(s.until, '2026-06-15');
  assert.equal(s.cards[0].counted, false);
  assert.equal(s.cards[0].dueDate, '2026-06-25');
  assert.equal(s.cardsDue, 0);
  assert.equal(s.amount, 4200 - 500);
});

test('the cash buffer is one validated setting', () => {
  const before = F.safeToSpend({ currency: 'USD' }).amount;
  assert.deepEqual(F.setCashBuffer(250), { amount: 250, isDefault: false });
  assert.equal(F.safeToSpend({ currency: 'USD' }).amount, round2(before + 250));
  for (const bad of [-1, '100', Infinity, NaN, 1e8, {}, true]) {
    assert.throws(() => F.setCashBuffer(bad), (e) => e.status === 400, `refuses ${String(bad)}`);
  }
  assert.equal(F.cashBuffer().amount, 250, 'a refused value changes nothing');
  assert.deepEqual(F.setCashBuffer(null), { amount: 500, isDefault: true });
});

test('no salary stream: no figure, and a reason', () => {
  const s = F.safeToSpend({ currency: 'CAD' });
  assert.equal(s.available, true);
  assert.equal(s.amount, null);
  assert.equal(s.hidden, true);
  assert.match(s.reason, /pay/i);
  assert.equal(s.confidence, 'none');
});

// ---------- 2.2 bills the person rules on ----------
// What a sync does to rows: new ids for the same charges (pending → posted,
// a feed row replacing an import), then every rule and kind re-derived.
function resync() {
  const rows = db.prepare('SELECT * FROM transactions').all();
  db.transaction(() => {
    db.prepare('DELETE FROM transactions').run();
    const ins = db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, category_detail, pending)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`);
    for (const r of rows) ins.run(`re_${r.id}`, r.account_id, r.date, r.name, r.merchant, r.amount, r.currency, r.category_original || r.category, r.category_detail);
  })();
  applyAllRules();
}

test('"this doesn\'t repeat" drops a stream from streams, upcoming and the forecast, across a re-sync', () => {
  const cheap = spend().find((s) => s.amount === 2.99);
  B.decideStream({ key: cheap.key, scope: 'spend', repeats: false });
  const interest = find(cash(), /interest/i);
  B.decideStream({ key: interest.key, scope: 'cash', repeats: false });
  resync();
  assert.ok(!spend().some((s) => s.amount === 2.99), 'the rejected subscription stays gone');
  assert.ok(spend().some((s) => s.amount === 14.99), 'its sibling at the same merchant stays');
  const flagged = R.detectStreams({ scope: 'spend', includeRejected: true }).find((s) => s.amount === 2.99);
  assert.equal(flagged?.rejected, true, 'still listed for undo when asked');
  assert.ok(!R.upcoming({ within: 45 }).some((e) => /interest/i.test(e.merchant)));
  assert.ok(!F.cashForecast({ currency: 'USD', days: 45 }).events.some((e) => /interest/i.test(e.merchant)));
});

test('"this repeats" keeps a stream the detector would drop, across a re-sync', () => {
  const gym = find(spend(), /fitco/i);
  const bill = B.decideStream({ key: gym.key, scope: 'spend', repeats: true });
  assert.equal(bill.status, 'confirmed');
  // Day passes bought at the same gym between charges: the detector now reads
  // a habit, not a subscription.
  for (const d of ['2026-04-02', '2026-04-20', '2026-05-14', '2026-05-27', '2026-06-02', '2026-06-15']) tx(CARD, d, 'FITCO CLUB #221', 45, 'PERSONAL_CARE');
  resync();
  assert.equal(find(R.detectStreams({ scope: 'spend', withBills: false }), /fitco/i), undefined, 'the detector alone drops it');
  const kept = find(spend(), /fitco/i);
  assert.ok(kept, 'the confirmation keeps it');
  assert.equal(kept.source, 'confirmed');
  assert.equal(kept.cadence, 'monthly');
  assert.equal(kept.status, 'active');
  // Undo hands it back to the detector.
  B.deleteBill(bill.id);
  assert.equal(find(spend(), /fitco/i), undefined);
});

test('a bill added by hand feeds upcoming, the forecast and safe to spend, across a re-sync', () => {
  const before = F.safeToSpend({ currency: 'USD' });
  const bill = B.createManualBill({ name: 'Daycare', amount: 900, cadence: 'monthly', nextDate: '2026-06-24' });
  resync();
  const up = R.upcoming({ within: 45 }).filter((e) => e.merchant === 'Daycare');
  assert.deepEqual(up.map((e) => e.date), ['2026-06-24', '2026-07-24']);
  assert.ok(F.cashForecast({ currency: 'USD', days: 45 }).events.some((e) => e.merchant === 'Daycare'));
  const after = F.safeToSpend({ currency: 'USD' });
  assert.equal(after.billsDue, round2(before.billsDue + 900));
  assert.equal(after.amount, round2(before.amount - 900));
  assert.equal(B.listBills().find((b) => b.id === bill.id).nextDate, '2026-06-24');

  // Edited, then deleted.
  B.updateManualBill(bill.id, { amount: 950 });
  assert.equal(R.upcoming({ within: 10 }).find((e) => e.merchant === 'Daycare').amount, 950);
  B.deleteBill(bill.id);
  assert.ok(!R.upcoming({ within: 45 }).some((e) => e.merchant === 'Daycare'));
});

test('a bill paid from a card is spending, not a cash event', () => {
  const bill = B.createManualBill({ name: 'Streaming box', amount: 30, cadence: 'monthly', nextDate: '2026-06-28', accountId: CARD });
  assert.ok(spend().some((s) => s.merchant === 'Streaming box'));
  assert.ok(!cash().some((s) => s.merchant === 'Streaming box'));
  B.deleteBill(bill.id);
});

test('every input is checked', () => {
  const ok = { name: 'Rent', amount: 100, cadence: 'monthly', nextDate: '2026-07-01' };
  const bad = [
    {}, { ...ok, name: '' }, { ...ok, name: 'x'.repeat(81) }, { ...ok, name: 5 }, { ...ok, name: 'a\u0000b' },
    { ...ok, amount: '100' }, { ...ok, amount: -5 }, { ...ok, amount: 0 }, { ...ok, amount: Infinity }, { ...ok, amount: 1e9 },
    { ...ok, cadence: 'fortnightly' }, { ...ok, nextDate: '2026-02-30' }, { ...ok, nextDate: '07/01/2026' }, { ...ok, nextDate: '2031-01-01' },
    { ...ok, direction: 'sideways' }, { ...ok, currency: 'usd' }, { ...ok, accountId: 999 }, { ...ok, accountId: CAD_CHK },
    { ...ok, endDate: '2026-06-01' }, { ...ok, category: 'rent; drop' }, { ...ok, sneaky: 1 }, [ok], null,
  ];
  for (const body of bad) assert.throws(() => B.createManualBill(body), (e) => e.status === 400, JSON.stringify(body));
  for (const body of [{}, { key: 'x', scope: 'spend' }, { key: 'x', scope: 'other', repeats: true }, { key: 'x', scope: 'spend', repeats: 'yes' },
    { key: 'bill:1', scope: 'spend', repeats: true }, { key: 'x', scope: 'spend', repeats: true, more: 1 }]) {
    assert.throws(() => B.decideStream(body), (e) => e.status === 400, JSON.stringify(body));
  }
  assert.throws(() => B.decideStream({ key: 'out|USD|nobody', scope: 'spend', repeats: true }), (e) => e.status === 404);
  for (const id of ['0', '-1', '1.5', 'abc', '99999999999']) assert.throws(() => B.parseId(id), (e) => e.status === 400);
  assert.throws(() => B.deleteBill(424242), (e) => e.status === 404);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM bills WHERE status = ?').get('manual').n, 0, 'nothing refused was stored');
});

