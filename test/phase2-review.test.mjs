// Regression tests for the Phase 2 review: one or more per finding, named by
// the finding's id (B1, S1..S7, N1..N9, and the two decided suspicions).
//
// A fixed clock (Monday 16 November 2026, Toronto) and invented figures. Each
// scenario keeps to its own currency or its own merchant names, so one
// scenario's streams and balances can't move another's figures.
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
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-p2review-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T17:00:00Z') });

const { default: db, setSetting, getSetting } = await import('../server/db.js');
const A = await import('../server/analytics.js');
const Series = await import('../server/series.js');
const R = await import('../server/recurring.js');
const B = await import('../server/bills.js');
const F = await import('../server/forecast.js');
const I = await import('../server/insights.js');
const G = await import('../server/goals.js');
const { monthReview } = await import('../server/review.js');
const { toolByName } = await import('../server/ai-tools.js');
const { foldHoldings } = await import('../server/sync.js');
const { disconnectItem } = await import('../server/relink.js');
const { classifyLedger } = await import('../server/classify.js');
const { applyAllRules } = await import('../server/rules.js');
const { updateAccountMeta } = await import('../server/ledger.js');
const { registeredStatus } = await import('../server/registered.js');
const { contributionStatus } = await import('../server/retirement.js');
const { parseAmount } = await import('../web/src/api.js');
const overview = (await import('../server/routes/overview.js')).default;
const plan = (await import('../server/routes/plan.js')).default;
const insightsRoutes = (await import('../server/routes/insights.js')).default;

const TODAY = '2026-11-16';
assert.equal(A.today(), TODAY);
setSetting('fx_date', TODAY);
setSetting('fx_usd_cad', 1.37);

// ---------- the routes, on a local port ----------
const app = express();
app.use(express.json());
app.use(overview);
app.use(plan);
app.use(insightsRoutes);
const server = http.createServer(app);
// Long tests run between requests; a keep-alive socket the server times out
// just as fetch reuses it is an ECONNRESET, not a finding.
server.keepAliveTimeout = 0;
server.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}`;
const get = async (p) => { const r = await fetch(base + p); return { status: r.status, body: await r.json() }; };
const post = async (p, body) => {
  const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
test.after(() => server.close());

// ---------- fixture helpers ----------
let items = 0;
const item = (name) => db.prepare(`INSERT INTO items (plaid_item_id, access_token, institution_name, is_demo, status, last_sync)
  VALUES (?, 'tok', ?, 0, 'ok', '${TODAY} 15:00:00')`).run(`it${++items}`, name).lastInsertRowid;
const BANK = item('Bank');
const acct = (name, type, subtype, currency, current = 0, { available = null, itemId = BANK } = {}) => db.prepare(`
  INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current, balance_available)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(itemId, `pa_${name}`, name, type, subtype, currency, current, available).lastInsertRowid;
const snap = (id, date, bal) => db.prepare('INSERT OR REPLACE INTO balance_snapshots (account_id, date, balance) VALUES (?, ?, ?)').run(id, date, bal);
let n = 0;
const tx = (account, date, name, amount, category, { detail = null, currency } = {}) => {
  const id = `t${++n}`;
  const cur = currency || db.prepare('SELECT currency FROM accounts WHERE id = ?').get(account).currency;
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, category_detail, pending)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`).run(id, account, date, name, name, amount, cur, category, detail);
  return id;
};
const drop = (...ids) => { for (const id of ids) db.prepare('DELETE FROM transactions WHERE id = ?').run(id); };
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);
const pad = (x) => String(x).padStart(2, '0');
// 'YYYY-MM' for month i after `y-m` (m 1-based).
const month = (y, m, i) => { const d = new Date(Date.UTC(y, m - 1 + i, 1)); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`; };
const streamsOf = (scope, currency, mkey, opts = {}) => R.detectStreams({ scope, ...opts })
  .filter((s) => s.currency === currency && (!mkey || s.merchantKey === mkey));

// ======================================================================
// B1 — closing an account is not a loss, as adding one is not a gain.
// ======================================================================
// A brokerage growing 10 a day from July; a 20k chequing account at a bank
// that is disconnected today (relink.js writes the closing 0), the same money
// arriving today in a new chequing account at another bank.
const OLD_BANK = item('Old Bank');
const NEW_BANK = item('New Bank');
const BROKER = item('Broker');
const OLD_CHQ = acct('Old Chequing', 'depository', 'checking', 'USD', 20000, { itemId: OLD_BANK });
const BRK = acct('Brokerage', 'investment', 'brokerage', 'USD', 51380, { itemId: BROKER });
for (let i = 0; i <= 138; i++) {
  const d = A.addDays('2026-07-01', i);
  snap(BRK, d, 50000 + 10 * i);
  if (d < TODAY) snap(OLD_CHQ, d, 20000);
}
disconnectItem(OLD_BANK);
const NEW_CHQ = acct('New Chequing', 'depository', 'checking', 'USD', 20000, { itemId: NEW_BANK });
snap(NEW_CHQ, TODAY, 20000);

test('B1: disconnecting writes a closing snapshot the series reads as a departure', () => {
  const closing = db.prepare('SELECT balance, source FROM balance_snapshots WHERE account_id = ? AND date = ?').get(OLD_CHQ, TODAY);
  assert.deepEqual(closing, { balance: 0, source: 'closed' });
  const last = Series.valueSeries('net_worth', 'USD', null, { complete: false }).at(-1);
  assert.equal(last.value, 71380, 'net worth is what is held today: the brokerage and the new account');
  assert.equal(last.left, 20000, 'the closed account took its 20k with it');
  assert.equal(last.joined, 70000, 'arrivals (50k + 20k + 20k) less the departure');
});

test('B1: the 90-day pace after closing one account and adding its replacement is the real pace', () => {
  const trend = A.trendPerDay(Series.valueSeries('net_worth', 'USD', null, { complete: false }), 90);
  near(trend.perDay, 10, 0.01, 'pace');
});

test('B1: projection, goals, the month review and the AI history all see +10 a day', async () => {
  const { body: proj } = await get('/api/networth/projection?currency=USD');
  assert.equal(proj.available, true);
  near(proj.perDay, 10, 0.01, 'projection pace');

  const goal = G.createGoal({ name: 'A round number', kind: 'net_worth', target: 500000, currency: 'USD' });
  const g = G.goalsWithStatus().find((x) => x.id === goal.id);
  near(g.perDay, 10, 0.01, 'goal pace');
  G.deleteGoal(goal.id);

  const { netWorth } = monthReview({ month: '2026-11', currency: 'USD', asOf: TODAY });
  assert.equal(netWorth.change, 160, 'October 31 to November 16, ten a day');
  assert.equal(netWorth.joined, 0, '20k in, 20k out');
  assert.equal(netWorth.to, 71380);

  const h = toolByName('net_worth_history').run({ currency: 'USD', from: '2026-11-01' });
  assert.equal(h.change_excluding_new_accounts, 150);
  assert.equal(h.added_by_new_accounts, 20000);
  assert.equal(h.removed_by_closed_accounts, 20000);
  assert.equal(h.change, 150);
});

test('B1: an account that comes back after closing brings its balance as an arrival', () => {
  // Reopened the next day by a sync that sees it again (an observed snapshot).
  const R1 = acct('Reopened Savings', 'depository', 'savings', 'USD', 0, { itemId: NEW_BANK });
  snap(R1, '2026-11-01', 5000);
  db.prepare(`INSERT OR REPLACE INTO balance_snapshots (account_id, date, balance, source) VALUES (?, '2026-11-05', 0, 'closed')`).run(R1);
  snap(R1, '2026-11-10', 5000);
  try {
    const s = Series.valueSeries('net_worth', 'USD', null, { complete: false });
    const level = (d) => { const p = s.filter((x) => x.date <= d).at(-1); return p.value - p.joined; };
    assert.equal(level('2026-11-07') - level('2026-11-04'), 30, 'closing it moved nothing but the brokerage');
    assert.equal(level('2026-11-10') - level('2026-11-04'), 60, 'nor did reopening it');
  } finally {
    db.prepare('DELETE FROM balance_snapshots WHERE account_id = ?').run(R1);
    db.prepare('DELETE FROM accounts WHERE id = ?').run(R1);
  }
});

// ======================================================================
// N3 — "since" figure is the value at the window start, not months older.
// ======================================================================
test('N3: fromValue is interpolated at the start of the window', () => {
  const t = A.trendPerDay([{ date: '2025-01-01', value: 0 }, { date: '2026-01-01', value: 365 }], 90);
  assert.equal(t.from, '2025-10-03');
  assert.equal(t.fromValue, 275, 'not 0, the observation nine months before the window');
  const exact = A.trendPerDay([{ date: '2026-01-01', value: 5 }, { date: '2026-03-01', value: 5 }], 90);
  assert.equal(exact.fromValue, 5);
});

// ======================================================================
// S1 — a hand-added bill is due on the day it was given.
// ======================================================================
test('S1: monthly, quarterly and yearly bills due on a Monday keep their day', (t) => {
  const ids = [
    B.createManualBill({ name: 'Studio Rent', amount: 1500, cadence: 'monthly', nextDate: '2026-11-30', currency: 'EUR' }).id,
    B.createManualBill({ name: 'Home Cover', amount: 300, cadence: 'quarterly', nextDate: TODAY, currency: 'EUR' }).id,
    B.createManualBill({ name: 'Domain Name', amount: 20, cadence: 'annual', nextDate: '2026-11-23', currency: 'EUR' }).id,
  ];
  t.after(() => { for (const id of ids) B.deleteBill(id); });
  const dates = (name, within) => R.upcoming({ within, asOf: TODAY }).filter((e) => e.merchant === name).map((e) => e.date);
  assert.deepEqual(dates('Studio Rent', 110), ['2026-11-30', '2026-12-30', '2027-01-30', '2027-02-28']);
  assert.deepEqual(dates('Home Cover', 200), ['2026-11-16', '2027-02-16', '2027-05-16']);
  assert.deepEqual(dates('Domain Name', 400), ['2026-11-23', '2027-11-23']);
});

test('S1: a tie between an exact day and a weekend-rolled one goes to the exact day', () => {
  // Monday the 30th: exactly the 30th, or Saturday the 28th rolled to Monday.
  assert.deepEqual(R.scheduleFor('monthly', ['2026-11-30']).days, [30]);
  assert.deepEqual(R.scheduleFor('monthly', ['2026-03-16']).days, [16]);
  // A real roll still reads as one: the 28th paid on Monday the 30th, other
  // months on the 28th.
  assert.deepEqual(R.scheduleFor('monthly', ['2026-08-28', '2026-09-28', '2026-10-28', '2026-11-30']).days, [28]);
});

// ======================================================================
// S2, N1, N6, N7, N8 — safe to spend, in CAD.
// ======================================================================
const CHK = acct('Everyday', 'depository', 'checking', 'CAD', 5000, { available: 5000 });
const CARD = acct('My Card', 'credit', 'credit card', 'CAD', 800);
const PARENT = acct('Parent Card', 'credit', 'credit card', 'CAD', 3000);
for (let d = '2025-11-07'; d <= TODAY; d = A.addDays(d, 14)) tx(CHK, d, 'ACME PAYROLL', -2500, 'INCOME', { detail: 'INCOME_WAGES' });
for (let i = 12; i >= 1; i--) {
  const d = `${month(2026, 11, -i)}-22`;
  const amt = 500 + i * 13;
  tx(CHK, d, 'BIGBANK CREDIT AUTOPAY', amt, 'LOAN_PAYMENTS', { detail: 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' });
  tx(CARD, d, 'AUTOMATIC PAYMENT - THANK YOU', -amt, 'LOAN_PAYMENTS', { detail: 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' });
}
for (let i = 12; i >= 0; i--) tx(CHK, `${month(2026, 11, -i)}-01`, 'LANDLORD RENT', 1500, 'RENT_AND_UTILITIES');
classifyLedger({ now: TODAY });
updateAccountMeta(PARENT, { include_in_net_worth: false });

test('S2: a card left out of net worth is not held back from safe to spend', () => {
  const s = F.safeToSpend({ currency: 'CAD', asOf: TODAY });
  assert.deepEqual(s.cards.map((c) => c.name), ['My Card']);
  assert.equal(s.amount, 4500, '5000 less the 500 buffer; My Card is paid after payday');
});

test('N1: a hand-added bill that doubles a detected one is warned about and counted once', async (t) => {
  const r = await post('/api/bills', { name: 'Rent', amount: 1500, cadence: 'monthly', nextDate: '2026-12-01', currency: 'CAD' });
  assert.equal(r.status, 200);
  t.after(() => B.deleteBill(r.body.bill.id));
  assert.match(r.body.warning, /LANDLORD RENT/i);
  assert.equal(r.body.bill.duplicateOf.key, 'out|CAD|landlord rent');

  const s = F.safeToSpend({ currency: 'CAD', asOf: '2026-11-25' });
  assert.deepEqual(s.bills.map((b) => `${b.date} ${b.merchant} ${b.source}`), ['2026-12-01 Rent manual'], 'once, on the person\'s dates');
  const rent = R.upcoming({ within: 45, asOf: TODAY }).filter((e) => e.currency === 'CAD' && /rent/i.test(e.merchant));
  assert.deepEqual(rent.map((e) => e.date), ['2026-12-01']);
  // The detected stream is still there (its rows are not drift), flagged.
  const detected = streamsOf('cash', 'CAD', 'landlord rent')[0];
  assert.equal(detected.coveredBy, r.body.bill.id);

  // A bill that doubles nothing has no warning.
  const other = await post('/api/bills', { name: 'Daycare', amount: 900, cadence: 'monthly', nextDate: '2026-12-03', currency: 'CAD' });
  t.after(() => B.deleteBill(other.body.bill.id));
  assert.equal(other.body.warning, null);
});

test('N6: /api/forecast gives the same safe to spend as safeToSpend on its own', async () => {
  const { body } = await get('/api/forecast?currency=CAD');
  assert.equal(body.days, 60);
  const alone = F.safeToSpend({ currency: 'CAD' });
  assert.equal(body.safeToSpend.amount, alone.amount);
  assert.deepEqual(body.safeToSpend.cards, alone.cards);
  assert.deepEqual(body.safeToSpend.bills, alone.bills);
});

test('N8: days is validated and clamped; a short horizon is the forecast cut, not a different one', async () => {
  for (const q of ['-5', '0', 'abc', '']) {
    const r = await get(`/api/forecast?currency=CAD&days=${q}`);
    assert.equal(r.status, 200, `days=${q}`);
    assert.equal(r.body.days, 60, `days=${q}`);
  }
  assert.equal((await get('/api/forecast?currency=CAD&days=900')).body.days, 180);
  const { body } = await get('/api/forecast?currency=CAD&days=10');
  const direct = F.cashForecast({ currency: 'CAD', days: 10 });
  assert.equal(body.days, 10);
  for (const k of ['endBalance', 'low', 'incomeNext30', 'billsNext30']) assert.deepEqual(body[k], direct[k], k);
  assert.deepEqual(body.series, direct.series);
  assert.deepEqual(body.events, direct.events);
  assert.ok(body.safeToSpend, 'safe to spend still looks 45 days ahead');
});

test('N7: an amount that rounds to nothing is refused', async () => {
  const r = await post('/api/bills', { name: 'Tiny', amount: 0.001, cadence: 'monthly', nextDate: '2026-12-03', currency: 'CAD' });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /at least 0\.01/);
  assert.throws(() => B.createManualBill({ name: 'Tiny', amount: 0.004, cadence: 'monthly', nextDate: '2026-12-03' }), /at least 0\.01/);
  const ok = B.createManualBill({ name: 'Tiny', amount: 0.01, cadence: 'monthly', nextDate: '2026-12-03', currency: 'CAD' });
  assert.equal(ok.amount, 0.01);
  B.deleteBill(ok.id);
});

// ======================================================================
// S3 — streams are priced at their recent level.
// ======================================================================
const GBP = acct('Current Account', 'depository', 'checking', 'GBP', 4000);
for (let d = '2025-10-03'; d <= TODAY; d = A.addDays(d, 14)) {
  tx(GBP, d, 'WIDGET LTD PAYROLL', d < '2026-06-01' ? -2500 : -3100, 'INCOME', { detail: 'INCOME_WAGES' });
}
for (let i = 0; i < 14; i++) {
  const d = `${month(2025, 10, i)}-12`;
  if (d <= TODAY) tx(GBP, d, 'STREAMBOX', d < '2026-11-01' ? 9.99 : 12.99, 'ENTERTAINMENT');
}
const water = [57, 60, 63, 59, 62, 58, 61, 60, 59, 62, 58, 95];
water.forEach((amt, i) => tx(GBP, `${month(2025, 12, i)}-09`, 'CITY WATER', amt, 'RENT_AND_UTILITIES'));
classifyLedger({ now: TODAY });

test('S3: pay after a raise is forecast at the new level, with no price change months later', () => {
  const [pay] = streamsOf('cash', 'GBP', 'widget ltd payroll');
  assert.equal(pay.amount, 3100);
  assert.equal(pay.salary, true);
  assert.equal(pay.priceChange, null, 'the raise was in June, not "since" the latest deposit');
  const ev = R.upcoming({ within: 20, asOf: TODAY }).find((e) => e.key === pay.key);
  assert.equal(ev.amount, 3100);
});

test('S3: a price rise is used from its first charge, and priceChange agrees with the amount', () => {
  const [sub] = streamsOf('spend', 'GBP', 'streambox');
  assert.equal(sub.amount, 12.99);
  assert.deepEqual(sub.priceChange, { from: 9.99, to: 12.99, pct: 30.03, since: '2026-11-12' });
  assert.equal(sub.monthly, 12.99);
});

test('S3: one odd charge on a wandering bill does not set the level', () => {
  const [w] = streamsOf('spend', 'GBP', 'city water');
  assert.ok(w.amount < 70, `the median of the last three, not the 95 spike: ${w.amount}`);
});

test('S3: one bigger deposit does not raise the pay forecast', (t) => {
  const last = db.prepare(`SELECT id, amount FROM transactions WHERE name = 'WIDGET LTD PAYROLL' ORDER BY date DESC LIMIT 1`).get();
  db.prepare('UPDATE transactions SET amount = -4000 WHERE id = ?').run(last.id);
  t.after(() => db.prepare('UPDATE transactions SET amount = ? WHERE id = ?').run(last.amount, last.id));
  const [pay] = streamsOf('cash', 'GBP', 'widget ltd payroll');
  assert.equal(pay.amount, 3100);
});

test('S3: the insights price-rise finding reads the stream and keeps one id', () => {
  const found = () => I.generateInsights({ includeDismissed: true }).insights.filter((i) => i.kind === 'price_increase' && i.currency === 'GBP');
  const [rise] = found();
  assert.ok(rise, 'STREAMBOX went from 9.99 to 12.99');
  assert.equal(rise.id, 'price-out|GBP|streambox-1299');
  assert.equal(rise.amount, 3);
});

// ======================================================================
// S4, S5 — a ruling follows its stream through a price change and a rename.
// ======================================================================
const AUD = acct('Spending', 'depository', 'checking', 'AUD', 3000);
for (let i = 0; i < 30; i++) {
  const d = `${month(2024, 6, i)}-12`;
  if (d <= TODAY) tx(AUD, d, 'STREAMFLIX.COM', d < '2025-11-01' ? 9.99 : 15.49, 'ENTERTAINMENT');
}
for (let i = 0; i < 12; i++) tx(AUD, `${month(2025, 12, i)}-03`, 'DAILY NEWS', 4, 'ENTERTAINMENT');
classifyLedger({ now: TODAY });

test('S4: a ruling made at the old price still holds after a 55% rise, with no ghost copy', () => {
  const [before] = streamsOf('spend', 'AUD', 'streamflix com', { asOf: '2025-08-20' });
  const bill = B.decideStream({ key: before.key, scope: 'spend', repeats: true }, { asOf: '2025-08-20' });
  assert.equal(bill.amount, 9.99);

  const mid = streamsOf('spend', 'AUD', 'streamflix com', { asOf: '2026-03-01' });
  assert.equal(mid.length, 1);
  assert.equal(mid[0].source, 'confirmed');

  const now = streamsOf('spend', 'AUD', 'streamflix com');
  assert.equal(now.length, 1, now.map((s) => `${s.key} ${s.status} ${s.source}`).join('; '));
  assert.equal(now[0].source, 'confirmed');
  assert.equal(now[0].status, 'active');
  assert.equal(now[0].amount, 15.49);
  // Reading did not touch the ruling; the refresh after a sync does.
  assert.equal(db.prepare('SELECT amount FROM bills WHERE id = ?').get(bill.id).amount, 9.99);
  assert.ok(B.refreshRulings() >= 1);
  assert.equal(db.prepare('SELECT amount FROM bills WHERE id = ?').get(bill.id).amount, 15.49, 'refreshed to what it charges now');

  const keys = R.detectStreams({ scope: 'spend', includeRejected: true }).map((s) => s.key);
  assert.equal(new Set(keys).size, keys.length, 'every key unique');
  // And the ruling can be changed through the key without ambiguity.
  assert.equal(B.decideStream({ key: now[0].key, scope: 'spend', repeats: true }).id, bill.id);
});

test('S5: a rename in the ledger shows on confirmed and rejected streams', (t) => {
  const news = streamsOf('spend', 'AUD', 'daily news')[0];
  const rejected = B.decideStream({ key: news.key, scope: 'spend', repeats: false });
  t.after(() => {
    B.deleteBill(rejected.id);
    db.prepare(`UPDATE transactions SET display_name = NULL WHERE merchant_key IN ('streamflix com', 'daily news')`).run();
  });
  db.prepare(`UPDATE transactions SET display_name = 'Streamflix (family)' WHERE merchant_key = 'streamflix com'`).run();
  db.prepare(`UPDATE transactions SET display_name = 'The Daily' WHERE merchant_key = 'daily news'`).run();
  const all = R.detectStreams({ scope: 'spend', includeRejected: true }).filter((s) => s.currency === 'AUD');
  assert.equal(all.find((s) => s.merchantKey === 'streamflix com').merchant, 'Streamflix (family)');
  const r = all.find((s) => s.merchantKey === 'daily news');
  assert.equal(r.rejected, true);
  assert.equal(r.merchant, 'The Daily');
  // Past asOf: the label still wins (nothing is written, but nothing is frozen).
  assert.equal(streamsOf('spend', 'AUD', 'streamflix com', { asOf: '2026-03-01' })[0].merchant, 'Streamflix (family)');
});

// ======================================================================
// Decided: a rejection is about the charges it was made on.
// ======================================================================
const NZD = acct('Cheque', 'depository', 'checking', 'NZD', 2000);
for (let i = 0; i < 10; i++) tx(NZD, `${month(2024, 1, i)}-05`, 'TOOL SHED', 12.99, 'GENERAL_MERCHANDISE');
for (let i = 0; i < 7; i++) tx(NZD, `${month(2026, 5, i)}-05`, 'TOOL SHED', 14.99, 'GENERAL_MERCHANDISE');
for (let i = 0; i < 10; i++) tx(NZD, `${month(2024, 1, i)}-08`, 'GADGET CLUB', 7.5, 'GENERAL_MERCHANDISE');
for (const m of ['2025-02', '2025-05', '2025-08', '2025-11', '2026-02', '2026-05', '2026-08', '2026-11']) tx(NZD, `${m}-08`, 'GADGET CLUB', 7.5, 'GENERAL_MERCHANDISE');
classifyLedger({ now: TODAY });

test('a rejected $12.99 stream does not hide a later $14.99 one at the same merchant', (t) => {
  const [old] = streamsOf('spend', 'NZD', 'tool shed', { asOf: '2024-10-20' });
  assert.equal(old.amount, 12.99);
  const b = B.decideStream({ key: old.key, scope: 'spend', repeats: false }, { asOf: '2024-10-20' });
  t.after(() => B.deleteBill(b.id));
  const now = streamsOf('spend', 'NZD', 'tool shed', { includeRejected: true });
  assert.equal(now.length, 1);
  assert.equal(now[0].amount, 14.99);
  assert.ok(!now[0].rejected, 'a new subscription, shown');
  // While the rejected charges are still what the stream is, it stays hidden.
  assert.equal(streamsOf('spend', 'NZD', 'tool shed', { asOf: '2024-12-20' }).length, 0);
});

test('a rejected monthly stream does not hide a quarterly one at the same merchant and price', (t) => {
  const [old] = streamsOf('spend', 'NZD', 'gadget club', { asOf: '2024-10-20' });
  assert.equal(old.cadence, 'monthly');
  const b = B.decideStream({ key: old.key, scope: 'spend', repeats: false }, { asOf: '2024-10-20' });
  t.after(() => B.deleteBill(b.id));
  const now = streamsOf('spend', 'NZD', 'gadget club', { includeRejected: true });
  assert.equal(now.length, 1);
  assert.equal(now[0].cadence, 'quarterly');
  assert.ok(!now[0].rejected);
});

// ======================================================================
// N5 — a second stream at one merchant keeps its key through price changes.
// ======================================================================
const CHF = acct('Konto', 'depository', 'checking', 'CHF', 2000);
for (let i = 0; i < 15; i++) {
  const m = month(2025, 9, i);
  tx(CHF, `${m}-05`, 'APPLE.COM/BILL', 2.99, 'ENTERTAINMENT');
  if (`${m}-20` <= TODAY) tx(CHF, `${m}-20`, 'APPLE.COM/BILL', 10.99, 'ENTERTAINMENT');
}
classifyLedger({ now: TODAY });

test('N5: band keys name the rhythm, not the amount', (t) => {
  const keys = () => streamsOf('spend', 'CHF', 'apple com bill').map((s) => s.key).sort();
  const before = keys();
  assert.deepEqual(before, ['out|CHF|apple com bill', 'out|CHF|apple com bill|monthly@20']);
  // The 10.99 plan goes to 13.99 for its last seven charges: the median moves
  // from 11 to 14, which used to move the key and every id built on it.
  const ids = db.prepare(`SELECT id FROM transactions WHERE name = 'APPLE.COM/BILL' AND amount = 10.99 ORDER BY date DESC LIMIT 7`).all().map((r) => r.id);
  db.prepare(`UPDATE transactions SET amount = 13.99 WHERE id IN (${ids.map(() => '?').join(',')})`).run(...ids);
  t.after(() => db.prepare(`UPDATE transactions SET amount = 10.99 WHERE id IN (${ids.map(() => '?').join(',')})`).run(...ids));
  assert.deepEqual(keys(), before);
  assert.equal(streamsOf('spend', 'CHF', 'apple com bill').find((s) => s.band === 1).amount, 13.99);
});

test('S4: a ruling on one plan does not move to the other plan at the merchant when its own stops', (t) => {
  const plan = streamsOf('spend', 'CHF', 'apple com bill').find((s) => s.band === 1);
  const bill = B.decideStream({ key: plan.key, scope: 'spend', repeats: true });
  // The 10.99 plan's charges from January on are left out: too few remain to
  // detect it, while the 2.99 plan carries on beside where it was.
  const later = `SELECT id FROM transactions WHERE name = 'APPLE.COM/BILL' AND amount = 10.99 AND date >= '2026-01-01'`;
  const ids = db.prepare(later).all().map((r) => r.id);
  const set = (v) => db.prepare(`UPDATE transactions SET excluded = ? WHERE id IN (${ids.map(() => '?').join(',')})`).run(v, ...ids);
  set(1);
  t.after(() => { set(0); B.deleteBill(bill.id); });
  // The ruling stays on its own plan (rebuilt from its own charges, now
  // stopped), and the 2.99 plan stays the detector's.
  const now = streamsOf('spend', 'CHF', 'apple com bill');
  assert.deepEqual(now.map((s) => [s.amount, s.source, s.status]).sort(), [[10.99, 'confirmed', 'ended'], [2.99, 'detected', 'active']]);
  assert.equal(db.prepare('SELECT amount FROM bills WHERE id = ?').get(bill.id).amount, 10.99);
});

// ======================================================================
// S6 — holdings lots.
// ======================================================================
test('S6: lots that add up like a total are kept when the balance says they are real', () => {
  const h = (q, extra = {}) => ({ security_id: 'S1', quantity: q, institution_value: q * 100, cost_basis: q * 50, iso_currency_code: 'USD', ...extra });
  assert.deepEqual(foldHoldings([h(50), h(25), h(25)], { balance: 10000 }).map((p) => [p.quantity, p.value]), [[100, 10000]]);
  // The balance agrees with a total row: dropped.
  assert.deepEqual(foldHoldings([h(50), h(25), h(25)], { balance: 5000 }).map((p) => [p.quantity, p.value]), [[50, 5000]]);
  // No balance: a row equal to two or more others is taken as a total.
  assert.deepEqual(foldHoldings([h(50), h(25), h(25)]).map((p) => p.quantity), [50]);
  // Each security is judged on its own: one with a real total, one with real lots.
  const g = (id, q) => ({ ...h(q), security_id: id });
  const mixed = foldHoldings([g('A', 40), g('A', 20), g('A', 20), g('B', 30), g('B', 15), g('B', 15)], { balance: 4000 + 6000 });
  assert.deepEqual(mixed.map((p) => [p.security_id, p.quantity]).sort(), [['A', 40], ['B', 60]]);
});

test('S6: a lot with no vested fields beside vesting grants is owned outright', () => {
  const h = (q, extra = {}) => ({ security_id: 'S1', quantity: q, institution_value: q * 100, cost_basis: q * 50, iso_currency_code: 'USD', ...extra });
  const [p] = foldHoldings([h(30, { vested_quantity: 30, vested_value: 3000 }), h(12)]);
  assert.equal(p.quantity, 42);
  assert.equal(p.value, 4200);
  assert.equal(p.unvested_quantity, 0);
  // An explicit 0 is still unvested.
  const [q] = foldHoldings([h(30, { vested_quantity: 30, vested_value: 3000 }), h(12, { vested_quantity: 0, vested_value: 0 })]);
  assert.equal(q.quantity, 30);
  assert.equal(q.unvested_quantity, 12);
});

// ======================================================================
// S7, N4 — findings in USD (a spending account with no history to move B1).
// ======================================================================
const USD_CHK = acct('Daily Spending', 'depository', 'checking', 'USD', 0);

test('S7: a weekday parking habit does not crowd out a real double charge', (t) => {
  const ids = [];
  for (let i = 1; i <= 120; i++) {
    const d = A.addDays(TODAY, -i);
    const w = new Date(`${d}T12:00:00Z`).getUTCDay();
    if (w > 0 && w < 6) ids.push(tx(USD_CHK, d, 'CITY PARKING LOT', 20, 'TRANSPORTATION'));
  }
  for (let i = 1; i <= 6; i++) ids.push(tx(USD_CHK, A.addDays('2026-11-10', -30 * i), 'STREAMCO', 12.99, 'ENTERTAINMENT'));
  ids.push(tx(USD_CHK, '2026-11-10', 'STREAMCO', 12.99, 'ENTERTAINMENT'), tx(USD_CHK, '2026-11-10', 'STREAMCO', 12.99, 'ENTERTAINMENT'));
  classifyLedger({ now: TODAY });
  t.after(() => drop(...ids));
  const dups = I.generateInsights({ includeDismissed: true }).insights.filter((i) => i.kind === 'duplicate_charge');
  assert.deepEqual(dups.map((d) => d.title), ['$12.99 charged twice by STREAMCO']);
});

test('N4: the fees finding keeps its id while the first fee ages out, and a new episode is new', (t) => {
  const a = tx(USD_CHK, '2026-10-20', 'OVERDRAFT FEE', 35, 'BANK_FEES');
  const b = tx(USD_CHK, '2026-11-05', 'OVERDRAFT FEE', 35, 'BANK_FEES');
  t.after(() => drop(a, b));
  const fees = (asOf) => I.generateInsights({ asOf, includeDismissed: true }).insights.filter((i) => i.kind === 'fees' && i.currency === 'USD');
  const [now] = fees(TODAY);
  assert.equal(now.id, 'fees-USD-2026-10-20');
  assert.equal(now.amount, 70);
  const [later] = fees('2026-11-25');
  assert.equal(later.id, now.id, 'the October fee left the window; the episode did not end');
  assert.equal(later.amount, 35);
  const c = tx(USD_CHK, '2026-12-28', 'OVERDRAFT FEE', 35, 'BANK_FEES');
  t.after(() => drop(c));
  assert.equal(fees('2026-12-30')[0].id, 'fees-USD-2026-12-28', 'after a clear month, news again');
});

// ======================================================================
// N2 — restore needs a real id or none at all.
// ======================================================================
test('N2: restore with an empty, null or non-text id is refused, not "restore everything"', async (t) => {
  t.after(() => I.undismissAll());
  I.dismissInsight('some-finding');
  for (const id of ['', '   ', null, 42]) {
    const r = await post('/api/insights/restore', { id });
    assert.equal(r.status, 400, JSON.stringify(id));
  }
  const dismissed = () => JSON.parse(getSetting('insights_dismissed') || '[]');
  assert.ok(dismissed().includes('some-finding'), 'still dismissed');
  assert.equal((await post('/api/insights/restore', {})).status, 200, 'no id at all restores everything');
  assert.deepEqual(dismissed(), []);
});

// ======================================================================
// Decided: contribution room and performance leave out accounts that are
// not the person's (left out of net worth).
// ======================================================================
test('contribution room does not count an account left out of net worth', (t) => {
  const mine = acct('My TFSA', 'investment', 'tfsa', 'CAD', 1000);
  const theirs = acct('Partner TFSA', 'investment', 'tfsa', 'CAD', 9000);
  const plan401 = acct('Partner 401k', 'investment', '401k', 'USD', 9000);
  t.after(() => { for (const id of [mine, theirs, plan401]) db.prepare('DELETE FROM accounts WHERE id = ?').run(id); });
  updateAccountMeta(theirs, { include_in_net_worth: false });
  updateAccountMeta(plan401, { include_in_net_worth: false });
  const reg = JSON.stringify(registeredStatus({ asOf: TODAY }));
  assert.match(reg, /My TFSA/);
  assert.doesNotMatch(reg, /Partner TFSA/);
  assert.doesNotMatch(JSON.stringify(contributionStatus({ asOf: TODAY })), /Partner 401k/);
});

// ======================================================================
// N9 — web.
// ======================================================================
const web = (f) => fs.readFileSync(new URL(`../web/src/${f}`, import.meta.url), 'utf8');

test('N9: the bill form refuses "12abc" instead of reading 12', () => {
  assert.ok(Number.isNaN(parseAmount('12abc')));
  assert.ok(Number.isNaN(parseAmount('1,2')));
  assert.ok(Number.isNaN(parseAmount('0.001')));
  assert.equal(parseAmount('12'), 12);
  assert.equal(parseAmount('$1,234.56'), 1234.56);
  assert.equal(parseAmount(' 9.99 '), 9.99);
  assert.match(web('bills.jsx'), /parseAmount\(amount\)/);
});

test('N9: rulings, bills and the buffer refresh the whole app; the buffer reload is race-guarded', () => {
  assert.match(web('pages/Month.jsx'), /<Bills [^>]*onDataChanged=\{onDataChanged\}/);
  assert.match(web('pages/Home.jsx'), /<Forecast [^>]*onDataChanged=\{onDataChanged\}/);
  const bills = web('bills.jsx');
  assert.match(bills, /const reload = \(\) => \(onDataChanged \? onDataChanged\(\)/);
  const fc = web('forecast.jsx');
  assert.match(fc, /if \(onDataChanged\) return onDataChanged\(\);/);
  assert.match(fc, /if \(seq\.current === mine\) setFresh\(r\)/);
});

test('N9: the count toggle\'s error is a bad-tone toast; the cash total leaves out transfers and card payments', () => {
  // The toggle lives on the account page since Phase 4 (Wealth → an account → Settings).
  assert.match(web('account.jsx'), /toast\(e\.message \|\| 'Could not change that\.', \{ tone: 'bad' \}\)/);
  const bills = web('bills.jsx');
  assert.match(bills, /const MOVES = new Set\(\['transfer', 'card_payment', 'investment'\]\)/);
  assert.match(bills, /outs\.filter\(\(s\) => !moves\.includes\(s\)\)/);
});

// ======================================================================
// Second review round.
// ======================================================================
// R1 — "this repeats" at a merchant with a second stream.
const SEK = acct('Lönekonto', 'depository', 'checking', 'SEK', 3000);
for (let i = 12; i >= 0; i--) {
  const m = month(2026, 11, -i);
  if (`${m}-03` <= TODAY) tx(SEK, `${m}-03`, 'FITCO CLUB', 45, 'PERSONAL_CARE');
  if (`${m}-20` <= TODAY) tx(SEK, `${m}-20`, 'FITCO CLUB', 10, 'PERSONAL_CARE');
}
classifyLedger({ now: TODAY });

test('R1: a confirmed membership survives day passes beside a second stream at the gym', (t) => {
  const gym = streamsOf('spend', 'SEK', 'fitco club').find((s) => s.amount === 45);
  const bill = B.decideStream({ key: gym.key, scope: 'spend', repeats: true });
  const passes = ['2026-09-08', '2026-09-24', '2026-10-09', '2026-10-15', '2026-10-27', '2026-11-11']
    .map((d) => tx(SEK, d, 'FITCO CLUB', 45, 'PERSONAL_CARE'));
  classifyLedger({ now: TODAY });
  t.after(() => { drop(...passes); B.deleteBill(bill.id); });
  // The detector alone has lost the membership; the locker fee is still there.
  assert.deepEqual(R.detectStreams({ scope: 'spend', withBills: false }).filter((s) => s.currency === 'SEK').map((s) => s.amount), [10]);
  const now = streamsOf('spend', 'SEK', 'fitco club');
  const m = now.find((s) => s.amount === 45);
  assert.ok(m, now.map((s) => `${s.key} ${s.amount}`).join('; '));
  assert.equal(m.source, 'confirmed');
  assert.equal(m.status, 'active');
  assert.deepEqual(m.anchorDays, [3], 'scheduled on the membership\'s day, not the day passes\'');
  assert.equal(new Set(now.map((s) => s.key)).size, now.length, 'keys unique');
  assert.ok(R.upcoming({ within: 30, asOf: TODAY, scope: 'spend' }).some((e) => e.key === m.key && e.date === '2026-12-03'));
});

// R2 — a closing whose money landed in a counted account is not a departure.
const SNAP = (id, i, bal, source = 'observed') => db.prepare(`INSERT OR REPLACE INTO balance_snapshots (account_id, date, balance, source)
  VALUES (?, ?, ?, ?)`).run(id, A.addDays('2026-07-01', i), bal, source);
const levelAt = (series, i) => { const p = series.filter((x) => x.date <= A.addDays('2026-07-01', i)).at(-1); return p.value - p.joined; };

test('R2: a GIC maturing into counted chequing is real movement, not a gain', () => {
  const brk = acct('Broker SGD', 'investment', 'brokerage', 'SGD', 51200);
  const gic = acct('GIC SGD', 'depository', 'cd', 'SGD', 0);
  const chq = acct('Chequing SGD', 'depository', 'checking', 'SGD', 16000);
  for (let i = 0; i <= 120; i++) {
    SNAP(brk, i, 50000 + 10 * i);
    if (i < 110) SNAP(gic, i, 15000);
    SNAP(chq, i, i < 110 ? 1000 : 16000);
  }
  SNAP(gic, 110, 0, 'closed');
  const series = Series.valueSeries('net_worth', 'SGD', null, { complete: false });
  near(A.trendPerDay(series, 90).perDay, 10, 0.01, 'pace');
  assert.equal(series.at(-1).left, 0, 'nothing left what is counted');
  assert.equal(levelAt(series, 112) - levelAt(series, 108), 40);
});

test('R2: a closing paired with a transfer into a counted account is not a departure either', () => {
  const gic = acct('GIC HKD', 'depository', 'cd', 'HKD', 0);
  const chq = acct('Chequing HKD', 'depository', 'checking', 'HKD', 16000);
  for (let i = 0; i <= 120; i++) {
    if (i < 110) SNAP(gic, i, 15000);
    if (i <= 100 || i >= 118) SNAP(chq, i, i < 118 ? 1000 : 16000); // the arrival is seen a week late
  }
  SNAP(gic, 112, 0, 'closed');
  const out = tx(gic, A.addDays('2026-07-01', 111), 'TRANSFER TO CHEQUING', 15000, 'TRANSFER_OUT');
  const into = tx(chq, A.addDays('2026-07-01', 111), 'TRANSFER FROM GIC', -15000, 'TRANSFER_IN');
  db.prepare(`UPDATE transactions SET pair_id = 'p-gic' WHERE id IN (?, ?)`).run(out, into);
  const series = Series.carryForwardSeries([gic, chq], { complete: false });
  assert.equal(series.at(-1).left, 0);
  assert.equal(levelAt(series, 120) - levelAt(series, 100), 0, 'it all stayed inside');
  // The same closing with the transfer going nowhere counted is a departure.
  const alone = Series.carryForwardSeries([gic], { complete: false });
  assert.equal(alone.at(-1).left, 15000);
});

test('R2: a replaced account is still neutral', () => {
  const old = acct('Old MXN', 'depository', 'checking', 'MXN', 0);
  const fresh = acct('New MXN', 'depository', 'checking', 'MXN', 20000);
  for (let i = 0; i < 100; i++) SNAP(old, i, 20000);
  SNAP(old, 100, 0, 'closed');
  for (let i = 100; i <= 120; i++) SNAP(fresh, i, 20000);
  const series = Series.carryForwardSeries([old, fresh], { complete: false });
  assert.equal(series.at(-1).left, 20000);
  assert.equal(levelAt(series, 120) - levelAt(series, 90), 0);
});

// R4 — a paired transfer only counts when it moved the balance, into an
// account counted before the closing.
const pair = (from, to, i, amount, id) => {
  const out = tx(from, A.addDays('2026-07-01', i), 'TRANSFER OUT', amount, 'TRANSFER_OUT');
  const into = tx(to, A.addDays('2026-07-01', i), 'TRANSFER IN', -amount, 'TRANSFER_IN');
  db.prepare('UPDATE transactions SET pair_id = ? WHERE id IN (?, ?)').run(id, out, into);
};

test('R4: a small paired transfer on the closing day does not hide the departure', () => {
  const brk = acct('Broker PLN', 'investment', 'brokerage', 'PLN', 51200);
  const sav = acct('Savings PLN', 'depository', 'savings', 'PLN', 5050);
  const old = acct('Old PLN', 'depository', 'checking', 'PLN', 0);
  const fresh = acct('New PLN', 'depository', 'checking', 'PLN', 19950);
  for (let i = 0; i <= 120; i++) {
    SNAP(brk, i, 50000 + 10 * i);
    SNAP(sav, i, i < 100 ? 5000 : 5050);
    if (i < 100) SNAP(old, i, 20000);
    if (i >= 100) SNAP(fresh, i, 19950);
  }
  SNAP(old, 100, 0, 'closed');
  pair(old, sav, 100, 50, 'p-pln');
  const series = Series.valueSeries('net_worth', 'PLN', null, { complete: false });
  near(A.trendPerDay(series, 90).perDay, 10, 0.01, 'pace');
  assert.equal(series.at(-1).left, 19950, 'the $50 moved to savings stayed inside; the rest left');
});

test('R4: moving everything into a replacement that joins afterwards is still neutral', () => {
  const brk = acct('Broker CZK', 'investment', 'brokerage', 'CZK', 51200);
  const old = acct('Old CZK', 'depository', 'checking', 'CZK', 0);
  const fresh = acct('New CZK', 'depository', 'checking', 'CZK', 20000);
  for (let i = 0; i <= 120; i++) {
    SNAP(brk, i, 50000 + 10 * i);
    if (i < 100) SNAP(old, i, 20000);
    if (i >= 100) SNAP(fresh, i, 20000);
  }
  SNAP(old, 100, 0, 'closed');
  pair(old, fresh, 100, 20000, 'p-czk');
  const series = Series.valueSeries('net_worth', 'CZK', null, { complete: false });
  near(A.trendPerDay(series, 90).perDay, 10, 0.01, 'pace');
  assert.equal(series.at(-1).left, 20000, 'the replacement brought the money, so the closing takes it away');
  assert.equal(levelAt(series, 120) - levelAt(series, 90), 300);
});

test('R4: paired transfers that add up to the balance keep it inside, split or not', () => {
  const sav = acct('Savings HUF', 'depository', 'savings', 'HUF', 20000);
  const chq = acct('Chequing HUF', 'depository', 'checking', 'HUF', 1000);
  const gic = acct('GIC HUF', 'depository', 'cd', 'HUF', 0);
  for (let i = 0; i <= 120; i++) {
    if (i < 100) SNAP(gic, i, 15000);
    SNAP(sav, i, i < 118 ? 10000 : 20000); // arrivals seen late
    SNAP(chq, i, i < 118 ? 1000 : 6000);
  }
  SNAP(gic, 102, 0, 'closed');
  pair(gic, sav, 101, 10000, 'p-huf1');
  pair(gic, chq, 101, 5000, 'p-huf2');
  const series = Series.carryForwardSeries([gic, sav, chq], { complete: false });
  assert.equal(series.at(-1).left, 0);
  assert.equal(levelAt(series, 120) - levelAt(series, 90), 0);
});

// R3 — null vesting fields beside a vested row.
test('R3: a null-vested row beside a vested one is read against the balance, both ways', () => {
  const h = (q, extra = {}) => ({ security_id: 'S1', quantity: q, institution_value: q * 100, cost_basis: null, iso_currency_code: 'USD', ...extra });
  const rows = [h(60, { vested_quantity: 60, vested_value: 6000 }), h(40, { vested_quantity: null, vested_value: null })];
  const pick = (p) => [p.quantity, p.value, p.unvested_quantity];
  // No balance: an unpaid-for row beside an explicitly vested one is the unvested slice.
  assert.deepEqual(foldHoldings(rows).map(pick), [[60, 6000, 40]]);
  // The balance says what is owned: 6000 is the vested row (not 40 units after
  // dropping the 60 as a "total"), 10000 is everything.
  assert.deepEqual(foldHoldings(rows, { balance: 6000 }).map(pick), [[60, 6000, 40]]);
  assert.deepEqual(foldHoldings(rows, { balance: 10000 }).map((p) => p.quantity + (p.unvested_quantity || 0)), [100]);
  // An ESPP purchase (it has a cost basis) beside RSU grants is still owned.
  const espp = [h(30, { vested_quantity: 30, vested_value: 3000, cost_basis: 1500 }), h(12, { cost_basis: 600 })];
  assert.deepEqual(foldHoldings(espp).map(pick), [[42, 4200, 0]]);
  assert.deepEqual(foldHoldings(espp, { balance: 4200 }).map(pick), [[42, 4200, 0]]);
});

// Ruling refresh: on the sync path, never on reads.
const DKK = acct('Konto DKK', 'depository', 'checking', 'DKK', 3000);
const DKK_CARD = acct('Kort DKK', 'credit', 'credit card', 'DKK', 300);
for (let i = 12; i >= 0; i--) {
  const m = month(2026, 11, -i);
  if (`${m}-05` <= TODAY) tx(DKK_CARD, `${m}-05`, 'TUNES STORE', 10.99, 'ENTERTAINMENT');
  if (i < 9 && `${m}-09` <= TODAY) tx(DKK, `${m}-09`, 'TUNES STORE', 2.99, 'ENTERTAINMENT');
}
classifyLedger({ now: TODAY });

test('reading streams writes nothing to rulings; a refresh after a price change does, once', (t) => {
  const s = streamsOf('spend', 'DKK', 'tunes store').find((x) => x.amount === 2.99);
  const bill = B.decideStream({ key: s.key, scope: 'spend', repeats: true });
  t.after(() => B.deleteBill(bill.id));
  const state = () => JSON.stringify(db.prepare('SELECT * FROM bills ORDER BY id').all());
  const before = state();
  for (let i = 0; i < 4; i++) for (const scope of ['cash', 'spend']) R.detectStreams({ scope, includeRejected: true });
  I.generateInsights({ includeDismissed: true });
  F.safeToSpend({ currency: 'DKK' });
  assert.equal(state(), before, 'eight reads in both scopes, and the insights and safe to spend, changed nothing');

  // The 2.99 plan goes to 3.99; the next sync's rules pass refreshes it.
  const last = db.prepare(`SELECT id FROM transactions WHERE name = 'TUNES STORE' AND amount = 2.99 ORDER BY date DESC LIMIT 1`).get().id;
  db.prepare('UPDATE transactions SET amount = 3.99 WHERE id = ?').run(last);
  t.after(() => db.prepare('UPDATE transactions SET amount = 2.99 WHERE id = ?').run(last));
  assert.equal(db.prepare('SELECT amount FROM bills WHERE id = ?').get(bill.id).amount, 2.99);
  const r = applyAllRules();
  assert.ok(r.rulings >= 1);
  assert.equal(db.prepare('SELECT amount FROM bills WHERE id = ?').get(bill.id).amount, 3.99);
  assert.equal(B.refreshRulings(), 0, 'and a second refresh has nothing to write');
});

// Nit: the duplicate scan has no cap.
test('a real double charge is found under more than a thousand habit pairs', (t) => {
  const PLN = acct('Rachunek PLN', 'depository', 'checking', 'PLN', 0);
  const ids = [];
  db.transaction(() => {
    for (let m = 0; m < 3; m++) {
      for (let i = 0; i < 200; i++) {
        const d = A.addDays(TODAY, -i);
        ids.push(tx(PLN, d, `HABIT ${'ABC'[m]} CAFE`, 100 + m, 'FOOD_AND_DRINK'), tx(PLN, d, `HABIT ${'ABC'[m]} CAFE`, 100 + m, 'FOOD_AND_DRINK'));
      }
    }
    ids.push(tx(PLN, '2026-11-10', 'STREAMCO PL', 60.99, 'ENTERTAINMENT'), tx(PLN, '2026-11-10', 'STREAMCO PL', 60.99, 'ENTERTAINMENT'));
  })();
  classifyLedger({ now: TODAY });
  t.after(() => drop(...ids));
  const above = db.prepare(`SELECT COUNT(*) AS n FROM transactions a JOIN transactions b ON a.account_id = b.account_id AND a.id < b.id
    AND a.name = b.name AND a.amount = b.amount AND ABS(julianday(b.date) - julianday(a.date)) <= 3
    WHERE a.account_id = ? AND a.amount > 60.99 AND a.date >= date(?, '-45 days')`).get(PLN, TODAY).n;
  assert.ok(above > 1000, `${above} habit pairs rank above it`);
  const dups = I.generateInsights({ includeDismissed: true }).insights.filter((i) => i.kind === 'duplicate_charge' && i.currency === 'PLN');
  assert.equal(dups.length, 1, dups.map((d) => d.title).join('; '));
  assert.match(dups[0].title, /60\.99 charged twice by STREAMCO PL$/);
});

// Nit: a rejection when the stream re-fits to a neighbouring cadence.
const NOK = acct('Brukskonto', 'depository', 'checking', 'NOK', 3000);
for (let i = 0; i < 13; i++) {
  const m = month(2025, 11, i);
  for (const d of [`${m}-01`, `${m}-16`]) if (d <= TODAY) tx(NOK, d, 'LAWN CARE CO', 40, 'GENERAL_SERVICES');
}
classifyLedger({ now: TODAY });

test('a rejection holds when the stream re-fits to an adjacent cadence, and only then', (t) => {
  const [s] = streamsOf('spend', 'NOK', 'lawn care co');
  assert.equal(s.cadence, 'semimonthly');
  const id = db.prepare(`INSERT INTO bills (status, scope, stream_key, merchant_key, direction, currency, name, amount, cadence)
    VALUES ('rejected', 'spend', ?, 'lawn care co', 'out', 'NOK', 'Lawn Care Co', 40, 'biweekly')`).run(s.key).lastInsertRowid;
  t.after(() => B.deleteBill(Number(id)));
  const read = () => streamsOf('spend', 'NOK', 'lawn care co', { includeRejected: true })[0];
  const cadence = (c) => db.prepare('UPDATE bills SET cadence = ? WHERE id = ?').run(c, id);
  assert.equal(read().rejected, true, 'made on every two weeks, now twice a month: still rejected');
  cadence('monthly');
  assert.equal(read().rejected, true, 'monthly and twice a month are neighbours');
  cadence('weekly');
  assert.ok(!read().rejected, 'weekly is two steps away: a different stream');
  cadence('quarterly');
  assert.ok(!read().rejected);
});

test('the Bills page total counts a bill and the detected stream it covers once', () => {
  assert.match(web('bills.jsx'), /s\.direction === 'out' && !s\.coveredBy/);
});
