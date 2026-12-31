// Phase 4, part C: Wealth and Plan. The account page's route, the one
// definition of gain over a period, and the coverage threshold that decides
// whether the overlap and fee cards speak at all.
//
// A fixed clock (Monday 16 November 2026, Toronto), a scratch database, and
// invented names only (Jane Doe, ACME). Each test uses a currency of its own so
// no assertion leans on another test's rows.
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
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-p4wealth-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T17:00:00Z') });

const { default: db } = await import('../server/db.js');
const A = await import('../server/analytics.js');
const P = await import('../server/performance.js');
const PF = await import('../server/portfolio.js');
const { manualItemId } = await import('../server/manual.js');
const accountsRoutes = (await import('../server/routes/accounts.js')).default;
const performanceRoutes = (await import('../server/routes/performance.js')).default;
const { sectionsToShow } = await import('../server/routes/tax.js');
const { netWorthChange } = await import('../server/home.js');
const round = (x) => Math.round(x * 100) / 100;

assert.equal(A.today(), '2026-11-16');

// ---------- the routes, on a local port ----------
const app = express();
app.use(express.json());
app.use(accountsRoutes);
app.use(performanceRoutes);
const server = http.createServer(app);
server.keepAliveTimeout = 0;
server.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}`;
const call = async (method, p, body) => {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() };
};
test.after(() => server.close());

// ---------- fixtures ----------
let items = 0;
const item = (name, { demo = 0 } = {}) => db.prepare(`INSERT INTO items (plaid_item_id, access_token, institution_name, is_demo, status)
  VALUES (?, 'tok', ?, ?, 'ok')`).run(`p4w${++items}`, name, demo).lastInsertRowid;
let accounts = 0;
const account = (itemId, name, type, subtype, currency, balance = 0) => Number(db.prepare(`
  INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current)
  VALUES (?, ?, ?, ?, ?, ?, ?)`).run(itemId, `pa_p4w_${++accounts}`, name, type, subtype, currency, balance).lastInsertRowid);
const snap = (acct, date, value) => db.prepare('INSERT OR REPLACE INTO balance_snapshots (account_id, date, balance) VALUES (?, ?, ?)').run(acct, date, value);
let n = 0;
const deposit = (acct, date, amount, currency) => db.prepare(`INSERT INTO investment_transactions (id, account_id, date, type, subtype, amount, currency)
  VALUES (?, ?, ?, 'cash', 'deposit', ?, ?)`).run(`p4w-d${++n}`, acct, date, -amount, currency);
const security = (id, ticker, type, currency) => db.prepare(`INSERT OR REPLACE INTO securities (id, ticker, name, type, close_price, currency)
  VALUES (?, ?, ?, ?, 1, ?)`).run(id, ticker, `${ticker || id} fund`, type, currency);
const holding = (acct, sec, value, currency, cost = null) => db.prepare(`INSERT OR REPLACE INTO holdings (account_id, security_id, quantity, value, cost_basis, currency)
  VALUES (?, ?, ?, ?, ?, ?)`).run(acct, sec, value, value, cost, currency);
const tx = (acct, date, name, amount, currency) => db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, pending)
  VALUES (?, ?, ?, ?, ?, ?, ?, 'GENERAL_MERCHANDISE', 0)`).run(`p4w-t${++n}`, acct, date, name, name, amount, currency);

// ======================================================================
// The account page: GET /api/accounts/:id/detail
// ======================================================================

test('account detail: an id that is not a plain positive whole number is refused, an unknown one is a 404', async () => {
  for (const bad of ['0', 'abc', '12abc', '-3', '1.5', '1e3', '0x10', '99999999999999999999']) {
    const r = await call('GET', `/api/accounts/${encodeURIComponent(bad)}/detail`);
    assert.equal(r.status, 400, `${bad} is refused`);
    assert.match(r.body.error, /positive whole number/);
  }
  const r = await call('GET', '/api/accounts/987654/detail');
  assert.equal(r.status, 404);
  assert.match(r.body.error, /No such account/);
});

test('account detail: an investment account carries its history, holdings, activity and gain, and no transactions', async () => {
  const broker = item('ACME Brokerage');
  const acct = account(broker, 'Jane Doe Brokerage', 'investment', 'brokerage', 'SEK', 1650);
  snap(acct, '2026-09-01', 1000);
  snap(acct, '2026-10-01', 1500);
  snap(acct, '2026-11-16', 1650);
  deposit(acct, '2026-10-01', 500, 'SEK');
  security('p4w-acme', 'ACMEX', 'etf', 'SEK');
  holding(acct, 'p4w-acme', 1650, 'SEK', 1400);

  const r = await call('GET', `/api/accounts/${acct}/detail`);
  assert.equal(r.status, 200);
  const d = r.body;
  assert.equal(d.kind, 'investment');
  assert.equal(d.account.id, acct);
  assert.equal(d.account.label, 'Jane Doe Brokerage');
  assert.equal(d.account.institution, 'ACME Brokerage');
  assert.equal(d.account.includeInNetWorth, true);
  assert.equal(d.account.closedAt, null);
  assert.deepEqual(d.history.map((h) => [h.date, h.value]), [['2026-09-01', 1000], ['2026-10-01', 1500], ['2026-11-16', 1650]]);
  assert.equal(d.holdings.length, 1);
  assert.equal(d.holdings[0].ticker, 'ACMEX');
  assert.equal(d.holdings[0].cost_basis, 1400);
  assert.equal(d.activity.length, 1);
  assert.equal(d.activity[0].flow, 'contribution');
  assert.equal(d.transactions, null, 'an investment account shows holdings, not transactions');
  // The same one gain as the Investments headline: 1,650 − 1,000 arrived − 500 deposited.
  assert.equal(d.gain.available, true);
  assert.equal(d.gain.gain, 150);
  assert.equal(d.gain.netContributions, 1500);
  assert.ok(d.settings.roles.includes('investment'));
  assert.equal(d.settings.canClose, false, 'a linked account is closed by its bank, not by hand');
});

test('account detail: a bank account carries recent transactions, newest first, and no holdings', async () => {
  const bank = item('ACME Bank');
  const chk = account(bank, 'Jane Doe Chequing', 'depository', 'checking', 'SEK', 2400);
  snap(chk, '2026-11-01', 2500);
  snap(chk, '2026-11-16', 2400);
  tx(chk, '2026-11-03', 'ACME GROCER', 60, 'SEK');
  tx(chk, '2026-11-10', 'ACME CAFE', 40, 'SEK');
  db.prepare('UPDATE accounts SET alias = ? WHERE id = ?').run('Everyday', chk);

  const d = (await call('GET', `/api/accounts/${chk}/detail`)).body;
  assert.equal(d.kind, 'cash');
  assert.equal(d.account.label, 'Everyday', 'the nickname is the label');
  assert.equal(d.account.name, 'Jane Doe Chequing');
  assert.equal(d.holdings, null);
  assert.equal(d.gain, null);
  assert.equal(d.transactionCount, 2);
  assert.deepEqual(d.transactions.map((t) => t.label), ['ACME CAFE', 'ACME GROCER']);
  assert.equal(d.history.length, 2);
});

test('closing by hand: only an account no bank reports on, and only once it holds nothing', async () => {
  const bank = item('ACME Credit Union');
  const linked = account(bank, 'Jane Doe Savings', 'depository', 'savings', 'SEK', 0);
  const linkedTry = await call('PATCH', `/api/accounts/${linked}/closed`, { closed: true });
  assert.equal(linkedTry.status, 400);
  assert.match(linkedTry.body.error, /linked to a bank/);

  const mine = account(manualItemId(), 'Jane Doe car loan', 'loan', 'other', 'SEK', 1200);
  assert.equal((await call('PATCH', `/api/accounts/${mine}/closed`, { closed: 'yes' })).status, 400, 'strictly true or false');
  const owing = await call('PATCH', `/api/accounts/${mine}/closed`, { closed: true });
  assert.equal(owing.status, 400);
  assert.match(owing.body.error, /still has a balance/);

  db.prepare('UPDATE accounts SET balance_current = 0 WHERE id = ?').run(mine);
  const closed = await call('PATCH', `/api/accounts/${mine}/closed`, { closed: true });
  assert.equal(closed.status, 200);
  assert.equal(closed.body.account.closedAt, '2026-11-16');
  assert.equal(db.prepare(`SELECT source FROM balance_snapshots WHERE account_id = ? AND date = '2026-11-16'`).get(mine).source, 'closed');

  const reopened = await call('PATCH', `/api/accounts/${mine}/closed`, { closed: false });
  assert.equal(reopened.body.account.closedAt, null);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM balance_snapshots WHERE account_id = ? AND source = 'closed'`).get(mine).n, 0);
});

// ======================================================================
// The headline: gain = value at the end − value at the start − net
// contributions in between, across every counted account.
// ======================================================================

// A brokerage worth 1,000 from January, 500 deposited on March 2 (the
// balance moves to 1,500 the same day), then the market adds 150 by June 1.
const broker = item('ACME Invest');
const brk = account(broker, 'Jane Doe Brokerage', 'investment', 'brokerage', 'CHF', 1650);
snap(brk, '2026-01-10', 1000);
snap(brk, '2026-03-01', 1000);
snap(brk, '2026-03-02', 1500);
snap(brk, '2026-06-01', 1650);
deposit(brk, '2026-03-02', 500, 'CHF');

test('period gain: a contribution is not gain', () => {
  // Through the deposit day only: the balance rose by exactly what went in.
  const g = P.periodGain({ currency: 'CHF', period: '1m', asOf: '2026-03-02' });
  assert.equal(g.available, true);
  assert.equal(g.from, '2026-01-31');
  assert.equal(g.startValue, 1000);
  assert.equal(g.endValue, 1500);
  assert.equal(g.netContributions, 500);
  assert.equal(g.gain, 0, 'money put in is not the market');
});

test('period gain: a market move is gain', () => {
  // From the day after the deposit landed: nothing went in, 150 appeared.
  const g = P.periodGain({ currency: 'CHF', period: '3m', asOf: '2026-06-01' });
  assert.equal(g.from, '2026-03-03', 'ninety days, as Home counts them');
  assert.equal(g.startValue, 1500);
  assert.equal(g.netContributions, 0);
  assert.equal(g.gain, 150);
});

test('period gain covers every counted account, an account arriving mid-period brings its balance as money in, and one left out of net worth is left out', async () => {
  // Linked in April with 2,000 already in it; worth 2,100 by June 1.
  const late = account(broker, 'Jane Doe IRA', 'investment', 'ira', 'CHF', 2100);
  snap(late, '2026-04-15', 2000);
  snap(late, '2026-06-01', 2100);
  // Someone else's account, visible but not counted.
  const theirs = account(broker, 'ACME Trust', 'investment', 'brokerage', 'CHF', 9000);
  snap(theirs, '2026-01-10', 5000);
  snap(theirs, '2026-06-01', 9000);
  db.prepare('UPDATE accounts SET include_in_net_worth = 0 WHERE id = ?').run(theirs);
  try {
    const g = P.periodGain({ currency: 'CHF', period: '1y', asOf: '2026-06-01' });
    assert.deepEqual(g.accounts.map((a) => a.id).sort(), [brk, late].sort(), 'both counted accounts, not the one left out');
    // Brokerage: arrived with 1,000 in January, +500 deposited, ends at 1,650 → 150.
    // IRA: arrived with 2,000 in April, ends at 2,100 → 100.
    assert.equal(g.startValue, 0);
    assert.equal(g.endValue, 3750);
    assert.equal(g.arrived, 3000);
    assert.equal(g.contributed, 500);
    assert.equal(g.netContributions, 3500);
    assert.equal(g.gain, 250, 'value − net contributions, with no arrival counted as gain');
    assert.deepEqual(g.joined.map((j) => [j.name, j.date, j.value]).sort(), [
      ['Jane Doe Brokerage', '2026-01-10', 1000], ['Jane Doe IRA', '2026-04-15', 2000]]);
    assert.equal(P.periodGain({ currency: 'CHF', period: 'all', asOf: '2026-06-01' }).gain, 250, 'since tracking began agrees');

    // The chart under the headline covers the same accounts and ends on it:
    // value less money in is the gain, and the IRA's arrival is money in.
    const c = P.periodGain({ currency: 'CHF', period: '1y', asOf: '2026-06-01', withSeries: true }).series;
    const last = c[c.length - 1];
    assert.equal(last.value, 3750);
    assert.equal(Math.round((last.value - last.invested) * 100) / 100, 250);
    const iraDay = c.find((x) => x.date === '2026-04-15');
    const dayBefore = c.filter((x) => x.date < '2026-04-15').pop();
    assert.equal(Math.round((iraDay.invested - dayBefore.invested) * 100) / 100, 2000, 'the IRA arriving steps money in, not gain');
    assert.equal(P.periodGain({ currency: 'CHF', period: '1y', asOf: '2026-06-01' }).series, undefined, 'only on request');

    // Over HTTP, and a period that isn't one is refused.
    const r = await call('GET', '/api/performance/gain?currency=CHF&period=all');
    assert.equal(r.status, 200);
    assert.equal(r.body.gain, 250);
    assert.equal((await call('GET', '/api/performance/gain?currency=CHF&period=forever')).status, 400);
  } finally {
    db.prepare('DELETE FROM accounts WHERE id IN (?, ?)').run(late, theirs);
  }
});

test('period gain agrees with Home\'s market figure, with an account that joins and one that closes', () => {
  // Investment accounts only, so Home's "market" is all investments.
  const acme = item('ACME Markets');
  // Held all along: 1,000 → 1,200 with 100 deposited on October 20 → 1,300.
  const held = account(acme, 'Jane Doe TFSA', 'investment', 'tfsa', 'DKK', 1300);
  snap(held, '2026-08-01', 1000);
  snap(held, '2026-10-20', 1200);
  snap(held, '2026-11-16', 1300);
  deposit(held, '2026-10-20', 100, 'DKK');
  // Linked on October 25 with 500 in it, worth 520 now.
  const joins = account(acme, 'Jane Doe RRSP', 'investment', 'rrsp', 'DKK', 520);
  snap(joins, '2026-10-25', 500);
  snap(joins, '2026-11-16', 520);
  // Grew 800 → 820, then stopped being reported: it takes its 820 with it.
  const closes = account(acme, 'Jane Doe old brokerage', 'investment', 'brokerage', 'DKK', 0);
  snap(closes, '2026-08-01', 800);
  snap(closes, '2026-11-01', 820);
  db.prepare(`INSERT INTO balance_snapshots (account_id, date, balance, source) VALUES (?, '2026-11-05', 0, 'closed')`).run(closes);
  db.prepare(`UPDATE accounts SET closed_at = '2026-11-05' WHERE id = ?`).run(closes);

  const H = { 30: '1m', 90: '3m', 365: '1y' };
  for (const [days, period] of Object.entries(H)) {
    const home = netWorthChange({ currency: 'DKK', days: Number(days) });
    const g = P.periodGain({ currency: 'DKK', period });
    assert.equal(g.gain, home.market, `${period} gain is Home's ${days}-day market figure`);
  }
  const y = P.periodGain({ currency: 'DKK', period: '1y' });
  // 200 + 20 + 20: the closing is counting stopping, not a loss of 820.
  assert.equal(y.gain, 240);
  assert.equal(y.left, 820);
  assert.equal(y.accounts.find((a) => a.id === closes).gain, 20);
  assert.equal(y.netContributions, round(y.endValue - y.startValue - y.gain));
});

// ======================================================================
// Overlap and fees speak only above DEPTH_COVERAGE_MIN of invested value
// classified.
// ======================================================================

test('the overlap and fee cards show only when enough of the invested value is classified', () => {
  assert.equal(PF.DEPTH_COVERAGE_MIN, 80);
  const it = item('ACME Funds', { demo: 1 });
  const run = (unknownValue) => {
    const acct = account(it, `Jane Doe Funds ${unknownValue}`, 'investment', 'brokerage', 'NZD', 0);
    security('VOO', 'VOO', 'etf', 'NZD');
    security('VTI', 'VTI', 'etf', 'NZD');
    security('p4w-zzqq', 'ZZQQ', 'etf', 'NZD'); // a ticker FinStore doesn't know
    security('p4w-cash', null, 'cash', 'NZD');
    holding(acct, 'VOO', 400, 'NZD');
    holding(acct, 'VTI', 400, 'NZD');
    holding(acct, 'p4w-zzqq', unknownValue, 'NZD');
    holding(acct, 'p4w-cash', 5000, 'NZD'); // cash is not invested value, either way
    try {
      return PF.portfolioAnalysis({ currency: 'NZD' });
    } finally {
      db.prepare('DELETE FROM accounts WHERE id = ?').run(acct);
    }
  };

  const enough = run(100); // 800 of 900 placed: 88.9%
  assert.equal(enough.coverage.classified.enough, true);
  assert.equal(enough.overlap.shown, true);
  assert.equal(enough.fees.shown, true);

  const edge = run(200); // 800 of 1,000: exactly 80%
  assert.equal(edge.coverage.classified.share, 80);
  assert.equal(edge.overlap.shown, true, 'the threshold itself is enough');

  const thin = run(300); // 800 of 1,100: 72.7%
  assert.equal(thin.coverage.classified.enough, false);
  assert.equal(thin.overlap.shown, false);
  assert.equal(thin.fees.shown, false);
  // Concentration still speaks: it names what it can't place instead.
  assert.equal(thin.available, true);
  assert.ok(thin.concentration.positions >= 3);
});

// ======================================================================
// Plan → Tax: a checklist and dates; the rest only when the data has it.
// ======================================================================

test('tax sections: gains, deductions and itemising show only when the data calls for them', () => {
  const empty = {
    income: { groups: [] }, gains: { securities: [] },
    deductions: [{ status: 'reminder' }],
    itemised: { ceiling: 1200, standard: { single: 15000, joint: 30000, head: 22500 } },
  };
  const employee = { filingStatus: 'single', employment: 'employee' };
  assert.deepEqual(sectionsToShow(empty, employee), { income: false, gains: false, deductions: false, itemised: false });
  assert.equal(sectionsToShow(empty, { ...employee, employment: 'self_employed' }).itemised, true);
  const big = { ...empty, itemised: { ...empty.itemised, ceiling: 16000 }, gains: { securities: [{}] }, deductions: [{ status: 'seen' }] };
  assert.deepEqual(sectionsToShow(big, employee), { income: false, gains: true, deductions: true, itemised: true });
  assert.equal(sectionsToShow(big, { ...employee, filingStatus: 'married_joint' }).itemised, false, 'measured against the joint figure');
});
