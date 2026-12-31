// Phase 5, part B: the true savings rate and the year in review.
//
//   * payroll deferrals, the employer match and vested stock count as saved,
//     so the rate is above what chequing alone says;
//   * the match is its own line;
//   * a month with nothing recorded has no rate (null, not 0);
//   * money the ledger sent to a brokerage isn't counted twice;
//   * the year in review: totals are the sum of the months, the net-worth
//     split adds up, the year and currency are checked.
//
// A fresh database in a temp directory, a fixed clock (Monday 16 November
// 2026, Toronto), invented figures for an invented person (Jane Doe, who
// works at ACME); no network.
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
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-p5save-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';
delete process.env.FINSTORE_HOSTED;
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T17:00:00Z') });

const { default: db } = await import('../server/db.js');
const A = await import('../server/analytics.js');
const SR = await import('../server/savingsrate.js');
const YR = await import('../server/yearreview.js');
const H = await import('../server/home.js');
const S = await import('../server/spending.js');
const { monthReview } = await import('../server/review.js');
const { moneyFlow } = await import('../server/flow.js');
const routes = (await import('../server/routes/review-year.js')).default;

const TODAY = '2026-11-16';
assert.equal(A.today(), TODAY);

const app = express();
app.use(express.json());
app.use(routes);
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

// ---------- a fixture ----------
// ACME pays Jane Doe 5,000 on the 1st of every month from January 2025. Rent
// is 2,000 on the 2nd; food is 1,000 a month in 2025 and 1,200 in 2026, with a
// 500 trip in June 2026. March 2025 has nothing at all (the bank sent nothing
// that month). Her 401(k) takes deferrals through payroll; ACME stock vests
// into a brokerage in October 2026.
const item = db.prepare(`INSERT INTO items (plaid_item_id, access_token, institution_name, is_demo) VALUES ('acme5', 'tok', 'ACME', 0)`).run().lastInsertRowid;
const acct = (name, type, subtype, balance = 0) => Number(db.prepare(`
  INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current)
  VALUES (?, ?, ?, ?, ?, 'USD', ?)`).run(item, `pa5_${name}`, name, type, subtype, balance).lastInsertRowid);
const CHK = acct('Jane Doe Chequing', 'depository', 'checking');
const K401 = acct('ACME 401(k)', 'investment', '401k');
const BRK = acct('Brokerage', 'investment', 'brokerage');

let n = 0;
const tx = (date, name, amount, category, extra = {}) => db.prepare(`
  INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, category_detail, pending, kind)
  VALUES (?, ?, ?, ?, ?, ?, 'USD', ?, ?, 0, ?)`).run(`p5-${++n}`, extra.account ?? CHK, date, name, name, amount, category,
  extra.detail ?? null, extra.kind ?? null);

const months = [];
for (let m = A.monthOf('2025-01-01'); m <= '2026-11'; m = A.shiftMonth(m, 1)) months.push(m);
for (const m of months) {
  if (m === '2025-03') continue;
  tx(`${m}-01`, 'ACME payroll', -5000, 'INCOME', { detail: 'INCOME_WAGES' });
  tx(`${m}-02`, 'Landlord', 2000, 'RENT_AND_UTILITIES');
  if (m === '2026-11') {
    tx(`${m}-10`, 'Grocer', 600, 'FOOD_AND_DRINK');
  } else {
    tx(`${m}-10`, 'Grocer', m < '2026' ? 1000 : 1200, 'FOOD_AND_DRINK');
  }
}
tx('2026-06-20', 'Airline', 500, 'TRAVEL');

// Balances: chequing keeps what it keeps, the 401(k) gets 2,000 a month from
// payroll (deferrals and match) and 100 from the market. A savings account
// opens in June 2026 with 3,000 (counting began; nothing was earned).
const snap = db.prepare('INSERT OR REPLACE INTO balance_snapshots (account_id, date, balance) VALUES (?, ?, ?)');
let chk = 10000;
let k401 = 50000;
const invtx = db.prepare(`INSERT INTO investment_transactions (id, account_id, security_id, date, type, subtype, quantity, price, amount, name, currency)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'USD')`);
snap.run(CHK, '2024-12-31', chk);
snap.run(K401, '2024-12-31', k401);
for (const m of months) {
  const end = m === '2026-11' ? TODAY : A.monthEnd(m);
  if (m !== '2025-03') chk += m === '2026-11' ? 2400 : 5000 - 2000 - (m < '2026' ? 1000 : 1200) - (m === '2026-06' ? 500 : 0);
  k401 += 2100;
  invtx.run(`k-${m}`, K401, null, `${m}-15`, 'cash', 'contribution', null, null, -2000, 'Payroll contribution', );
  snap.run(CHK, end, chk);
  snap.run(K401, end, k401);
}
const SAV = acct('High Interest Savings', 'depository', 'savings', 3000);
snap.run(SAV, '2026-06-10', 3000);
snap.run(SAV, TODAY, 3000);
db.prepare('UPDATE accounts SET balance_current = ? WHERE id = ?').run(chk, CHK);
db.prepare('UPDATE accounts SET balance_current = ? WHERE id = ?').run(k401, K401);

/* ------------------------- the savings rate ------------------------- */

const OCT = { from: '2026-10-01', to: '2026-10-31' };
const part = (r, key) => r.parts.find((p) => p.key === key);

test('with nothing entered for the plan, the rate is what chequing says, and payroll asks to be entered', () => {
  const r = SR.savingsRate({ currency: 'USD', ...OCT });
  assert.equal(r.available, true);
  assert.equal(r.kept, 1800);
  assert.equal(r.cashOnlyRate, 36);
  // The 401(k)'s feed contributions are counted as "other": nothing sent them
  // from the ledger, so they came from payroll.
  assert.equal(part(r, 'other').amount, 2000);
  assert.equal(part(r, 'payroll').missing, true);
  assert.equal(part(r, 'payroll').known, false);
  assert.match(part(r, 'payroll').basis, /Contribution room/);
});

test('payroll deferrals and the match raise the rate above the chequing-only rate', () => {
  const put = db.prepare('INSERT INTO workplace_sources (account_id, year, source, amount) VALUES (?, ?, ?, ?)');
  for (const y of [2025, 2026]) {
    put.run(K401, y, 'pretax', 12000);
    put.run(K401, y, 'after_tax', 6000);
  }
  put.run(K401, 2026, 'match', 6000);

  const r = SR.savingsRate({ currency: 'USD', ...OCT });
  assert.equal(part(r, 'payroll').amount, 1500, 'a year of 18,000 is 1,500 a month');
  assert.equal(part(r, 'payroll').known, false, 'spread over the months, so an estimate for one month');
  assert.equal(part(r, 'other'), undefined, 'the plan’s feed contributions are not counted again');
  assert.equal(r.saved, 1800 + 1500 + 500);
  assert.equal(r.spending, 3200);
  assert.equal(r.rate, A.round2((3800 / 7000) * 100));
  assert.ok(r.rate > r.cashOnlyRate, `${r.rate} > ${r.cashOnlyRate}`);
  assert.equal(r.definition, SR.DEFINITION);
});

test('the employer match is its own line, and the rate without it is given too', () => {
  const r = SR.savingsRate({ currency: 'USD', ...OCT });
  const m = part(r, 'match');
  assert.equal(m.label, 'Employer match');
  assert.equal(m.amount, 500);
  assert.equal(r.match, 500);
  assert.equal(part(r, 'payroll').amount, 1500, 'deferrals do not include the match');
  assert.equal(r.rateWithoutMatch, A.round2((3300 / 6500) * 100));
  // 2025 has no match entered and the profile has none: no match line.
  const r25 = SR.savingsRate({ currency: 'USD', from: '2025-05-01', to: '2025-05-31' });
  assert.equal(part(r25, 'match'), undefined);
  assert.equal(r25.saved, 2000 + 1500);
});

test('a whole year of entered sources is known, not estimated', () => {
  const r = SR.savingsRate({ currency: 'USD', from: '2025-01-01', to: '2025-12-31' });
  assert.equal(part(r, 'payroll').amount, 18000);
  assert.equal(part(r, 'payroll').known, true);
});

test('a month with nothing recorded has no rate: null, not 0', () => {
  const gap = SR.savingsRate({ currency: 'USD', from: '2025-03-01', to: '2025-03-31' });
  assert.equal(gap.available, false);
  assert.equal(gap.rate, null);
  assert.equal(gap.saved, null, 'payroll entered for the year does not make a rate for a month with no ledger');
  const before = SR.savingsRateFor({ currency: 'USD', period: 'month', month: '2024-06' });
  assert.equal(before.rate, null);
  const other = SR.savingsRate({ currency: 'EUR', ...OCT });
  assert.equal(other.rate, null);
});

test('vested employer stock counts as saved; an account moved in from a broker does not', () => {
  db.prepare(`INSERT INTO securities (id, ticker, name, type, close_price, currency) VALUES ('sec-acme', 'ACME', 'ACME Corp', 'equity', 100, 'USD')`).run();
  db.prepare(`INSERT INTO securities_master (key, ticker, name, asset_class, employer_stock, source) VALUES ('ACME', 'ACME', 'ACME Corp', 'stock', 1, 'user')`).run();
  db.prepare(`INSERT INTO securities (id, ticker, name, type, close_price, currency) VALUES ('sec-fund', 'FUND', 'Some fund', 'etf', 50, 'USD')`).run();
  invtx.run('vest-1', BRK, 'sec-acme', '2026-10-15', 'transfer', 'transfer', 10, 100, 0, 'ACME release');
  invtx.run('acats-1', BRK, 'sec-fund', '2026-10-20', 'transfer', 'account transfer', 100, 50, 0, 'Account transfer in');
  const r = SR.savingsRate({ currency: 'USD', ...OCT });
  const v = part(r, 'vests');
  assert.equal(v.amount, 1000);
  assert.equal(v.known, false, 'read from deliveries, an estimate');
  assert.equal(r.saved, 1800 + 1500 + 500 + 1000);
  assert.equal(A.round2(r.parts.reduce((s, p) => s + p.amount, 0)), r.saved, 'the parts add up to saved');
});

test('part A can plug in vest values with one call', () => {
  SR.setVestSource(({ from, to }) => (from <= '2026-10-15' && '2026-10-15' <= to ? { amount: 1234, known: true } : { amount: 0, known: true }));
  try {
    const v = part(SR.savingsRate({ currency: 'USD', ...OCT }), 'vests');
    assert.equal(v.amount, 1234);
    assert.equal(v.known, true);
    assert.equal(v.source, 'equity');
  } finally {
    SR.setVestSource(null);
  }
});

test('money the ledger sent to a brokerage is kept already, not counted again', () => {
  tx('2026-10-20', 'Transfer to brokerage', 700, 'TRANSFER_OUT', { kind: 'investment' });
  invtx.run('brk-in', BRK, null, '2026-10-21', 'cash', 'contribution', null, null, -700, 'Deposit');
  const r = SR.savingsRate({ currency: 'USD', ...OCT });
  assert.equal(r.kept, 1800, 'a transfer is not spending');
  assert.equal(part(r, 'other'), undefined);
  assert.equal(r.saved, 1800 + 1500 + 500 + 1000);

  // A transfer the classifier couldn't pair (the brokerage's leg is in its
  // activity, not the ledger) still paid for the deposit two days later.
  tx('2026-09-03', 'Online transfer', 400, 'TRANSFER_OUT', { kind: 'transfer' });
  invtx.run('brk-sep', BRK, null, '2026-09-05', 'cash', 'contribution', null, null, -400, 'Deposit');
  // A deposit nothing in the ledger sent (a bonus paid straight in) is saved.
  invtx.run('brk-bonus', BRK, null, '2026-09-25', 'cash', 'contribution', null, null, -250, 'Deposit');
  const sep = SR.savingsRate({ currency: 'USD', from: '2026-09-01', to: '2026-09-30' });
  assert.equal(part(sep, 'other').amount, 250);
  assert.equal(part(sep, 'other').known, false);
});

test('an unpaired transfer the brokerage booked late or in pieces is not counted twice', () => {
  // 1,000 leaves chequing as a plain transfer; the brokerage books it as two
  // 500 deposits, the second eight days later. Nothing matches one-to-one,
  // and the money is already in what chequing kept.
  tx('2026-08-12', 'Online transfer', 1000, 'TRANSFER_OUT', { kind: 'transfer' });
  invtx.run('brk-aug1', BRK, null, '2026-08-14', 'cash', 'contribution', null, null, -500, 'Deposit');
  invtx.run('brk-aug2', BRK, null, '2026-08-20', 'cash', 'contribution', null, null, -500, 'Deposit');
  const aug = SR.savingsRate({ currency: 'USD', from: '2026-08-01', to: '2026-08-31' });
  assert.equal(part(aug, 'other'), undefined);

  // A transfer to an outside bank says nothing about a deposit weeks later:
  // that deposit is still money from outside.
  tx('2026-07-05', 'Online transfer', 1000, 'TRANSFER_OUT', { kind: 'transfer' });
  invtx.run('brk-jul', BRK, null, '2026-07-25', 'cash', 'contribution', null, null, -500, 'Deposit');
  const jul = SR.savingsRate({ currency: 'USD', from: '2026-07-01', to: '2026-07-31' });
  assert.equal(part(jul, 'other').amount, 500);

  // A transfer to an outside bank days before payroll contributions that
  // don't add up to it leaves them saved: one of 500, or two of 500 against
  // a 1,200 transfer.
  tx('2026-04-03', 'Online transfer', 1000, 'TRANSFER_OUT', { kind: 'transfer' });
  invtx.run('brk-apr', BRK, null, '2026-04-08', 'cash', 'contribution', null, null, -500, 'Deposit');
  const apr = SR.savingsRate({ currency: 'USD', from: '2026-04-01', to: '2026-04-30' });
  assert.equal(part(apr, 'other').amount, 500);
  tx('2026-02-02', 'Online transfer', 1200, 'TRANSFER_OUT', { kind: 'transfer' });
  invtx.run('brk-feb1', BRK, null, '2026-02-04', 'cash', 'contribution', null, null, -500, 'Deposit');
  invtx.run('brk-feb2', BRK, null, '2026-02-11', 'cash', 'contribution', null, null, -500, 'Deposit');
  const feb = SR.savingsRate({ currency: 'USD', from: '2026-02-01', to: '2026-02-28' });
  assert.equal(part(feb, 'other').amount, 1000);

  // Nor does a same-amount transfer eight days after the deposit.
  invtx.run('brk-may', BRK, null, '2026-05-10', 'cash', 'contribution', null, null, -500, 'Deposit');
  tx('2026-05-18', 'Online transfer', 500, 'TRANSFER_OUT', { kind: 'transfer' });
  const may = SR.savingsRate({ currency: 'USD', from: '2026-05-01', to: '2026-05-31' });
  assert.equal(part(may, 'other').amount, 500);
});

test('one definition: Home, the month review, the flow and the Spending summary give the same rate', () => {
  const asOf = '2026-10-31';
  const r = SR.savingsRate({ currency: 'USD', ...OCT, asOf });
  assert.equal(monthReview({ currency: 'USD', month: '2026-10', asOf }).savingsRate, r.rate);
  assert.equal(moneyFlow({ currency: 'USD', month: '2026-10', asOf }).notes.savingsRate, r.rate);
  assert.equal(S.comparePeriods({ currency: 'USD', ...OCT, asOf }).a.savingsRate.rate, r.rate);
  const p = H.monthPace({ currency: 'USD', asOf });
  assert.equal(p.savings.month.rate, r.rate);
  assert.equal(p.saved, A.round2(p.income - p.spent), 'the month card’s own figure stays income less spending');
  assert.ok('rate' in p.savings.ytd && 'rate' in p.savings.last12);
});

test('periods: the month so far, the year to date and the last twelve whole months', () => {
  assert.deepEqual(SR.periodRange('month', { asOf: TODAY }), { from: '2026-11-01', to: TODAY, label: '2026-11' });
  assert.deepEqual(SR.periodRange('ytd', { asOf: TODAY }), { from: '2026-01-01', to: TODAY, label: 'ytd' });
  assert.deepEqual(SR.periodRange('12m', { asOf: TODAY }), { from: '2025-11-01', to: '2026-10-31', label: '12m' });
  const ytd = SR.savingsRateFor({ currency: 'USD', period: 'ytd' });
  assert.equal(ytd.to, TODAY);
  assert.equal(part(ytd, 'payroll').known, false);
});

test('GET /api/savings-rate checks its period, month and currency', async () => {
  const ok = await get('/api/savings-rate?period=month&month=2026-10&currency=USD');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.from, '2026-10-01');
  for (const q of ['period=week', 'period=month&month=2026-13', 'period=ytd&month=2026-10', 'period=month&month=2027-01', 'currency=usd']) {
    assert.equal((await get(`/api/savings-rate?${q}`)).status, 400, q);
  }
});

/* ------------------------- the year in review ------------------------- */

const sum = (xs) => A.round2(xs.reduce((s, v) => s + (v || 0), 0));

test('year in review: every total is the sum of its months', () => {
  for (const year of [2025, 2026]) {
    const y = YR.yearReview({ year, currency: 'USD' });
    assert.equal(y.spending.total, sum(y.monthly.spend), `${year} spending`);
    assert.equal(y.income.total, sum(y.monthly.income), `${year} income`);
    for (const c of y.categories) assert.equal(c.total, sum(c.months), `${year} ${c.category}`);
    assert.equal(sum(y.categories.map((c) => c.total)), y.spending.total, `${year}: the categories add up to the year`);
    assert.equal(y.kept, A.round2(y.income.total - y.spending.total));
  }
  const y25 = YR.yearReview({ year: 2025, currency: 'USD' });
  assert.equal(y25.income.total, 55000, 'eleven paycheques: March has nothing');
  assert.equal(y25.monthly.spend[2], 0, 'March is recorded as nothing, inside the ledger');
});

test('year in review: a year in progress is compared with the same days a year earlier', () => {
  const y = YR.yearReview({ year: 2026, currency: 'USD' });
  assert.equal(y.inProgress, true);
  assert.deepEqual([y.comparedWith.from, y.comparedWith.to, y.comparedWith.sameDays], ['2025-01-01', '2025-11-16', true]);
  const food = y.categories.find((c) => c.category === 'FOOD_AND_DRINK');
  assert.equal(food.total, 10 * 1200 + 600);
  assert.equal(food.prior, 10 * 1000, 'January to November 16th 2025, March empty');
  assert.equal(food.priorWhole, 11 * 1000);
  assert.equal(food.change, 2600);
  const travel = y.categories.find((c) => c.category === 'TRAVEL');
  assert.equal(travel.prior, 0);
  assert.equal(travel.changePct, null, 'no percentage from nothing');
  assert.equal(y.movers[0].category, 'FOOD_AND_DRINK', 'the biggest move first');
  assert.ok(y.movers.some((m) => m.category === 'TRAVEL'));
  assert.equal(y.income.total, 11 * 5000);
  assert.equal(y.income.prior, 10 * 5000);
  assert.equal(y.income.byKind[0].label, 'Pay');
  assert.equal(y.savings.available, true);
  assert.equal(y.savings.to, TODAY);

  const y25 = YR.yearReview({ year: 2025, currency: 'USD' });
  assert.equal(y25.comparedWith, null, 'the ledger starts in 2025: nothing to compare with');
  assert.equal(y25.categories[0].change, null);
  assert.deepEqual(y25.movers, []);
  assert.equal(y25.savings.parts.find((p) => p.key === 'payroll').known, true);
});

test('year in review: the net-worth change splits into saved, market and accounts added, and adds up', () => {
  const y = YR.yearReview({ year: 2026, currency: 'USD' }).netWorth;
  assert.equal(y.available, true);
  assert.equal(y.from, '2025-12-31', 'from the close of the year before');
  assert.equal(y.to, TODAY);
  assert.equal(y.partial, false);
  assert.ok(Math.abs(A.round2(y.saved + y.market + y.joined) - y.change) < 0.011, JSON.stringify(y));
  assert.equal(y.added, 3000, 'the savings account opened with 3,000');
  assert.equal(y.market, 11 * 100, 'the 401(k)’s 100 a month beyond what payroll sent');

  const y25 = YR.yearReview({ year: 2025, currency: 'USD' }).netWorth;
  assert.equal(y25.from, '2024-12-31');
  assert.equal(y25.to, '2025-12-31');
  assert.ok(Math.abs(A.round2(y25.saved + y25.market + y25.joined) - y25.change) < 0.011);
  assert.equal(y25.joined, 0);
});

test('GET /api/year-review checks the year (four digits, 1970 to this year) and the currency', async () => {
  const ok = await get('/api/year-review?year=2025&currency=USD');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.year, 2025);
  assert.ok(ok.body.years.includes(2026));
  const none = await get('/api/year-review?year=1970&currency=USD');
  assert.equal(none.status, 200, '1970 is a year, if an empty one');
  assert.equal(none.body.comparedWith, null);
  assert.equal(none.body.savings.rate, null);
  assert.equal((await get('/api/year-review?currency=USD')).body.year, 2026, 'none means this year');
  for (const q of ['year=1969', 'year=2027', 'year=26', 'year=20266', 'year=abcd', 'year=2026.0', 'year=2025&year=2026',
    'year=2026&currency=usd', 'year=2026&currency=US', 'year=2026&currency=USD&currency=CAD']) {
    const r = await get(`/api/year-review?${q}`);
    assert.equal(r.status, 400, q);
    assert.ok(r.body.error, q);
  }
});
