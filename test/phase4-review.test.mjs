// Phase 4 review: the figures Home and Wealth share, closing a hand-valued
// account, editing a rule in place, the usual and the year view when the
// ledger starts part-way through, strict currency parameters, and the web's
// toast queue and privacy mode.
//
// A fresh database in a temp directory, a fixed clock (Monday 16 November
// 2026, Toronto), invented figures for an invented person (Jane Doe, who
// banks and invests at ACME); no network. Each scenario has a currency of its
// own so the figures don't mix.
//
//   npm test

import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { execFileSync } from 'node:child_process';

process.env.TZ = 'America/Toronto';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-p4review-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';
delete process.env.FINSTORE_HOSTED;
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T17:00:00Z') });

const { default: db, setSetting } = await import('../server/db.js');
const A = await import('../server/analytics.js');
const Series = await import('../server/series.js');
const P = await import('../server/performance.js');
const H = await import('../server/home.js');
const S = await import('../server/spending.js');
const M = await import('../server/manual.js');
const I = await import('../server/importcsv.js');
const { accountDetail } = await import('../server/routes/accounts.js');
const { withNewToast, onScreen } = await import('../web/src/toastqueue.js');

const TODAY = '2026-11-16';
assert.equal(A.today(), TODAY);

const app = express();
app.use(express.json());
for (const m of ['ledger', 'filters', 'accounts', 'overview', 'performance']) {
  app.use((await import(`../server/routes/${m}.js`)).default);
}
const server = http.createServer(app);
server.keepAliveTimeout = 0;
server.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}`;
const call = async (method, p, body) => {
  const r = await fetch(base + p, {
    method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
};
test.after(() => server.close());

// ---------- fixtures ----------
let items = 0;
let accts = 0;
let n = 0;
const item = (name) => db.prepare(`INSERT INTO items (plaid_item_id, access_token, institution_name, is_demo, status)
  VALUES (?, 'tok', ?, 0, 'ok')`).run(`p4r${++items}`, name).lastInsertRowid;
const account = (it, name, type, subtype, currency, balance) => Number(db.prepare(`
  INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current)
  VALUES (?, ?, ?, ?, ?, ?, ?)`).run(it, `p4r-a${++accts}`, name, type, subtype, currency, balance).lastInsertRowid);
const snap = (a, date, balance, source = null) => db.prepare(
  'INSERT OR REPLACE INTO balance_snapshots (account_id, date, balance, source) VALUES (?, ?, ?, ?)').run(a, date, balance, source);
// Money in is positive here; the feed books cash credited as a negative amount.
const deposit = (a, date, amount, currency) => db.prepare(`
  INSERT INTO investment_transactions (id, account_id, date, type, subtype, amount, currency)
  VALUES (?, ?, ?, 'cash', 'deposit', ?, ?)`).run(`p4r-d${++n}`, a, date, -amount, currency);
const tx = (a, date, name, amount, currency, category = 'GENERAL_MERCHANDISE') => db.prepare(`
  INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, pending)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`).run(`p4r-t${++n}`, a, date, name, name, amount, currency, category);

// ======================================================================
// B1. An account rebuilt from its first transaction counts its first
//     deposit once
// ======================================================================

test('B1: a reconstructed account born in the window counts its first deposit once, on Home, Wealth and its own page', () => {
  const inv = account(item('ACME Brokerage'), 'Jane Doe Brokerage', 'investment', 'brokerage', 'SEK', 1050);
  // Bought 1,000 on Sep 1; the contribution that paid for it posts Sep 2.
  snap(inv, '2026-09-01', 1000, 'reconstructed');
  snap(inv, '2026-09-02', 1000, 'reconstructed');
  snap(inv, TODAY, 1050);
  deposit(inv, '2026-09-02', 1000, 'SEK');
  setSetting('recon_meta', JSON.stringify({ [inv]: { start: '2026-09-01', residual: 0 } }));

  const all = P.periodGain({ currency: 'SEK', period: 'all' });
  assert.equal(all.gain, 50);
  assert.equal(all.netContributions, 1000, 'the 1,000 went in once');
  assert.equal(all.contributed, 1000);
  assert.equal(all.arrived, 0, 'born with nothing in it');

  // From its zero day: the 1,000 came from outside what is counted (a
  // contribution made, which is saving), and it isn't an account arriving.
  const home = H.netWorthChange({ currency: 'SEK', days: 365 });
  assert.equal(home.change, 1050);
  assert.equal(home.market, 50);
  assert.equal(home.saved, 1000);
  assert.equal(home.joined, 0);
  assert.equal(A.round2(home.saved + home.market + home.joined), home.change);

  // The account's own page: "Gain since" and "Put in" add up to its value.
  const { gain } = accountDetail(inv);
  assert.equal(gain.gain, 50);
  assert.equal(gain.netContributions, 1000);
  assert.equal(gain.netContributions + gain.gain, 1050);
  assert.equal(gain.accounts[0].joined, '2026-09-01', 'gain since its first real reading, not the zero day');
});

test('B1: a rebuilt account funded from counted chequing is money moved, in the total and its pace', () => {
  const it = item('ACME Bank');
  const chk = account(it, 'Jane Doe Chequing', 'depository', 'checking', 'ISK', 4000);
  const inv = account(it, 'Jane Doe Rebuilt', 'investment', 'brokerage', 'ISK', 1050);
  for (const d of ['2026-08-01', '2026-09-01']) snap(chk, d, 5000);
  snap(chk, '2026-09-02', 4000);
  snap(chk, TODAY, 4000);
  // Bought 1,000 on Sep 1; the deposit from chequing that paid for it posts Sep 2.
  snap(inv, '2026-09-01', 1000, 'reconstructed');
  snap(inv, '2026-09-02', 1000, 'reconstructed');
  snap(inv, TODAY, 1050);
  deposit(inv, '2026-09-02', 1000, 'ISK');
  setSetting('recon_meta', JSON.stringify({ [inv]: { start: '2026-09-01', residual: 0 } }));

  const h = H.netWorthChange({ currency: 'ISK', days: 90 });
  assert.equal(h.change, 50);
  assert.equal(h.saved, 0, 'the 1,000 moved between counted accounts');
  assert.equal(h.joined, 0, 'nothing arrived');
  assert.equal(h.market, 50);

  // The total never shows the purchase twice: not on the day the buy posts
  // before the deposit, and not as an arrival.
  const series = Series.valueSeries('net_worth', 'ISK', null, { complete: false });
  const level = (d) => { const p = series.find((x) => x.date === d); return p.value - p.joined; };
  assert.equal(level('2026-09-01'), level('2026-08-01'));
  assert.equal(level('2026-09-02'), level('2026-08-01'));
  assert.equal(level(TODAY) - level('2026-08-01'), 50);
  const pace = A.trendPerDay(series, 90).perDay;
  assert.ok(pace > 0.45 && pace < 0.7, `pace ≈ 50/90 a day, got ${pace}`);
});

test('B1: a first balance nothing paid for within a week stays an arrival; a later deposit is not its funding', () => {
  // ACME brokerage, rebuilt: first read at 1,000 on Sep 1 with no deposit
  // behind it (shares moved in), then 500 from chequing on Oct 15.
  const it = item('ACME Bank');
  const chk = account(it, 'Jane Doe Chequing', 'depository', 'checking', 'HUF', 4500);
  const inv = account(it, 'Jane Doe Moved In', 'investment', 'brokerage', 'HUF', 1500);
  snap(chk, '2026-08-01', 5000);
  snap(chk, '2026-10-15', 4500);
  snap(chk, TODAY, 4500);
  snap(inv, '2026-09-01', 1000, 'reconstructed');
  snap(inv, '2026-10-14', 1000, 'reconstructed');
  snap(inv, '2026-10-15', 1500, 'reconstructed');
  snap(inv, TODAY, 1500);
  deposit(inv, '2026-10-15', 500, 'HUF');
  setSetting('recon_meta', JSON.stringify({ [inv]: { start: '2026-09-01', residual: 0 } }));

  const h = H.netWorthChange({ currency: 'HUF', days: 90 });
  assert.equal(h.change, 1000);
  assert.equal(h.market, 0, 'no gain from the October deposit');
  assert.equal(h.added, 1000, 'the first balance arrived');
  assert.equal(h.saved, 0, 'the 500 moved from chequing');
  assert.equal(P.periodGain({ currency: 'HUF', period: '3m' }).gain, 0);
  assert.equal(P.periodGain({ currency: 'HUF', period: '1y' }).gain, 0);
});

test('B1: a first balance a few dollars above its deposit keeps the few dollars as an arrival', () => {
  const it = item('ACME Bank');
  const chk = account(it, 'Jane Doe Chequing', 'depository', 'checking', 'RON', 3800);
  const inv = account(it, 'Jane Doe Rebuilt', 'investment', 'brokerage', 'RON', 1203);
  for (const d of ['2026-08-01', '2026-09-01']) snap(chk, d, 5000);
  snap(chk, '2026-09-02', 4000);
  snap(chk, '2026-10-20', 3800);
  snap(chk, TODAY, 3800);
  snap(inv, '2026-09-01', 1003, 'reconstructed');
  snap(inv, '2026-09-02', 1003, 'reconstructed');
  snap(inv, '2026-10-20', 1203, 'reconstructed');
  snap(inv, TODAY, 1203);
  deposit(inv, '2026-09-02', 1000, 'RON');
  deposit(inv, '2026-10-20', 200, 'RON');
  setSetting('recon_meta', JSON.stringify({ [inv]: { start: '2026-09-01', residual: 0 } }));

  const h = H.netWorthChange({ currency: 'RON', days: 90 });
  assert.equal(h.change, 3);
  assert.equal(h.market, 0, 'the October deposit does not release the 3');
  assert.equal(h.added, 3);
  assert.equal(h.saved, 0);
  assert.equal(P.periodGain({ currency: 'RON', period: '3m' }).gain, 0);
});

test('B1: the series read the contributions themselves, with nothing else loaded first', () => {
  // goals.js alone in a fresh process: no flows.js preloaded by anything else.
  const child = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-p4goals-'));
  const server = new URL('../server/', import.meta.url).href;
  const script = `
    import { mock } from 'node:test';
    mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T17:00:00Z') });
    const { default: db, setSetting } = await import('${server}db.js');
    const G = await import('${server}goals.js');
    const it = db.prepare("INSERT INTO items (plaid_item_id, access_token, institution_name, is_demo, status) VALUES ('g1', 'tok', 'ACME', 0, 'ok')").run().lastInsertRowid;
    let n = 0;
    const account = (type, sub, bal) => Number(db.prepare("INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current) VALUES (?, ?, 'Jane Doe', ?, ?, 'SEK', ?)").run(it, 'g' + (++n), type, sub, bal).lastInsertRowid);
    const snap = (a, d, v, src = null) => db.prepare('INSERT OR REPLACE INTO balance_snapshots (account_id, date, balance, source) VALUES (?, ?, ?, ?)').run(a, d, v, src);
    const chk = account('depository', 'checking', 4000);
    const inv = account('investment', 'brokerage', 1050);
    for (const d of ['2026-08-01', '2026-09-01']) snap(chk, d, 5000);
    snap(chk, '2026-09-02', 4000); snap(chk, '2026-11-16', 4000);
    snap(inv, '2026-09-01', 1000, 'reconstructed'); snap(inv, '2026-09-02', 1000, 'reconstructed'); snap(inv, '2026-11-16', 1050);
    db.prepare("INSERT INTO investment_transactions (id, account_id, date, type, subtype, amount, currency) VALUES ('gd', ?, '2026-09-02', 'cash', 'deposit', -1000, 'SEK')").run(inv);
    setSetting('recon_meta', JSON.stringify({ [inv]: { start: '2026-09-01', residual: 0 } }));
    G.createGoal({ name: 'Jane Doe net worth', kind: 'net_worth', target: 10000, currency: 'SEK' });
    const g = G.goalStatus(G.listGoals()[0]);
    console.log(JSON.stringify({ perDay: g.perDay }));
  `;
  try {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, FINSTORE_DB_DIR: child, FINSTORE_KEYS_FILE: path.join(child, 'keys.env'), TZ: 'America/Toronto' },
      encoding: 'utf8',
    });
    const { perDay } = JSON.parse(out.trim().split('\n').pop());
    assert.ok(perDay > 0.45 && perDay < 0.7, `pace ≈ 50/90 a day with goals.js alone, got ${perDay}`);
  } finally {
    fs.rmSync(child, { recursive: true, force: true });
  }
});

test('series.js sits outside every cycle: nothing flows.js loads imports it', () => {
  const root = new URL('../server/', import.meta.url);
  const deps = (file) => [...fs.readFileSync(file, 'utf8').matchAll(/(?:import|export)\s[^'"]*?from\s+['"](\.[^'"]+)['"]/g)]
    .map((m) => new URL(m[1], file)).filter((u) => fs.existsSync(u)).map((u) => u.href);
  const reach = (entry) => {
    const seen = new Set();
    const todo = deps(new URL(entry, root));
    while (todo.length) { const f = todo.pop(); if (!seen.has(f)) { seen.add(f); todo.push(...deps(new URL(f))); } }
    return seen;
  };
  const series = new URL('series.js', root).href;
  assert.ok(!reach('flows.js').has(series), 'flows.js reaches series.js');
  assert.ok(!reach('analytics.js').has(series), 'analytics.js reaches series.js');
  assert.ok(!reach('series.js').has(series), 'series.js imports itself');
  assert.doesNotMatch(fs.readFileSync(new URL('analytics.js', root), 'utf8'), /setFundingFlows/);
});

// ======================================================================
// S1. Sparse snapshots: flows after the reading the period opens on
// ======================================================================

test('S1: with readings months apart, a deposit before the period start but after the last reading is not a gain', () => {
  const inv = account(item('ACME Invest'), 'Jane Doe Sparse', 'investment', 'brokerage', 'NOK', 1600);
  snap(inv, '2026-08-01', 1000);
  snap(inv, TODAY, 1600);
  deposit(inv, '2026-10-10', 500, 'NOK');

  const g = P.periodGain({ currency: 'NOK', period: '1m' });
  assert.equal(g.gain, 100);
  // Put in counts what went in during the period; the Oct 10 deposit is
  // part of where the account opened, so the three still add up.
  assert.equal(g.contributed, 0, 'the deposit was before the period');
  assert.equal(g.startValue, 1500, 'the last reading plus what went in since');
  assert.equal(g.startValue + g.netContributions + g.gain, g.endValue);

  const h = H.netWorthChange({ currency: 'NOK', days: 30 });
  assert.equal(h.from, A.addDays(TODAY, -30), 'the period opens on the day asked for');
  assert.equal(h.partial, false, 'there is history before it');
  assert.equal(h.start, 1000, 'at the figure carried forward to that day');
  assert.equal(h.market, 100);
  assert.equal(h.series[0].date, h.from);
});

// ======================================================================
// S4. A closing whose money landed in a counted account is not a gain
// ======================================================================

test('S4: an account that closes into chequing, with the withdrawal booked, reads as no market move', () => {
  const it = item('ACME Two');
  const chk = account(it, 'Jane Doe Chequing', 'depository', 'checking', 'CHF', 11000);
  const inv = account(it, 'Jane Doe Old Brokerage', 'investment', 'brokerage', 'CHF', 0);
  snap(chk, '2026-10-01', 1000);
  snap(inv, '2026-10-01', 10000);
  snap(chk, '2026-11-10', 11000);
  snap(inv, '2026-11-10', 0, 'closed');
  db.prepare(`UPDATE accounts SET closed_at = '2026-11-10' WHERE id = ?`).run(inv);
  deposit(inv, '2026-11-10', -10000, 'CHF');

  const h = H.netWorthChange({ currency: 'CHF', days: 90 });
  assert.equal(h.change, 0);
  assert.equal(h.market, 0);
  assert.equal(h.saved, 0);
  assert.equal(h.joined, 0);
  for (const period of ['3m', '1y', 'all']) {
    assert.equal(P.periodGain({ currency: 'CHF', period }).gain, 0, period);
  }
});

// ======================================================================
// B2. Closing a hand-valued account keeps today's valuation
// ======================================================================

const carRows = (id) => db.prepare(`SELECT date, balance, source, is_valuation FROM balance_snapshots
  WHERE account_id = ? AND date >= '2026-11-14' ORDER BY date`).all(id);

test('B2: closing an account valued at zero today keeps that valuation; reopening (Undo) gives it back unchanged', async () => {
  M.manualItemId();
  const car = M.createManual({ name: 'Jane Doe Car', kind: 'vehicle', currency: 'USD', value: 5000, asOf: '2026-11-01' });
  M.updateManual(car.id, { value: 0, asOf: TODAY });
  const before = carRows(car.id);
  assert.deepEqual(before.at(-1), { date: TODAY, balance: 0, source: 'manual', is_valuation: 1 });

  const closed = await call('PATCH', `/api/accounts/${car.id}/closed`, { closed: true });
  assert.equal(closed.status, 200);
  assert.equal(closed.body.account.closedAt, TODAY);
  assert.deepEqual(carRows(car.id), before, 'your valuation stands; nothing replaced it');
  // Its value fell to 0 by your own valuation, then it closed: nothing departs.
  const own = Series.accountSeries([car.id]).get(car.id);
  assert.equal(own.at(-1).date, TODAY);
  assert.equal(own.at(-1).left, 0, 'a fall in value, not a closing taking money away');

  const reopened = await call('PATCH', `/api/accounts/${car.id}/closed`, { closed: false });
  assert.equal(reopened.status, 200);
  assert.equal(reopened.body.account.closedAt, null);
  assert.deepEqual(carRows(car.id), before, 'the history is exactly what it was');
  assert.equal(M.valuationsFor(car.id).at(-1).date, TODAY);
  assert.equal(db.prepare('SELECT balance_current FROM accounts WHERE id = ?').get(car.id).balance_current, 0);
});

test('B2: a close on a day the line was drawn writes its own row, and reopening redraws the line', async () => {
  const boat = M.createManual({ name: 'Jane Doe Boat', kind: 'vehicle', currency: 'USD', value: 0, asOf: '2026-11-10' });
  const before = carRows(boat.id);
  assert.deepEqual(before.at(-1), { date: TODAY, balance: 0, source: 'manual', is_valuation: 0 });
  await call('PATCH', `/api/accounts/${boat.id}/closed`, { closed: true });
  assert.deepEqual(carRows(boat.id).at(-1), { date: TODAY, balance: 0, source: 'closed', is_valuation: 0 });
  // Redrawing the line (an import, a rebuild) leaves the closing alone.
  M.rebuildSeries(boat.id);
  assert.equal(carRows(boat.id).at(-1).source, 'closed');
  await call('PATCH', `/api/accounts/${boat.id}/closed`, { closed: false });
  assert.deepEqual(carRows(boat.id), before);
});

test('B2: a closed account cannot be revalued until it is reopened', async () => {
  const bike = M.createManual({ name: 'Jane Doe Bike', kind: 'vehicle', currency: 'USD', value: 0, asOf: TODAY });
  await call('PATCH', `/api/accounts/${bike.id}/closed`, { closed: true });
  const refused = (fn) => assert.throws(fn, (e) => e.status === 400 && /Reopen it first/.test(e.message));
  refused(() => M.addValuation(bike.id, '2026-11-10', 4000));
  refused(() => M.updateManual(bike.id, { value: 300 }));
  refused(() => M.removeValuation(bike.id, TODAY));
  assert.equal(M.updateManual(bike.id, { name: 'Jane Doe Old Bike' }).name, 'Jane Doe Old Bike', 'renaming is fine');
  assert.equal(db.prepare('SELECT balance_current FROM accounts WHERE id = ?').get(bike.id).balance_current, 0);
  await call('PATCH', `/api/accounts/${bike.id}/closed`, { closed: false });
  assert.equal(M.addValuation(bike.id, TODAY, 300).value, 300, 'reopened, it takes a value again');
});

test('B2: valued at 0 and closed the same day, the value falls to 0 and nothing departs', async () => {
  const art = M.createManual({ name: 'Jane Doe Print', kind: 'vehicle', currency: 'PLN', value: 333.33, asOf: '2026-11-15' });
  M.updateManual(art.id, { value: 0, asOf: TODAY });
  assert.equal((await call('PATCH', `/api/accounts/${art.id}/closed`, { closed: true })).status, 200);
  const pts = Series.accountSeries([art.id]).get(art.id);
  const last = pts[pts.length - 1];
  assert.equal(last.date, TODAY);
  assert.equal(last.left, 0, 'nothing was taken away by the closing');
  assert.equal(A.round2((last.value - last.joined) - (pts[0].value - pts[0].joined)), -333.33, 'the 333.33 is a fall in value');
  const nw = Series.valueSeries('net_worth', 'PLN', null, { complete: false });
  assert.equal(nw[nw.length - 1].left, 0);
  assert.equal(A.round2((nw[nw.length - 1].value - nw[nw.length - 1].joined) - (nw[0].value - nw[0].joined)), -333.33);
});

test('B2: a holdings or balance file can\'t revalue a closed account either', async () => {
  const holdings = 'Symbol,Quantity,Price,Market Value\nXEQT,1,30,30\n';
  const r = I.importCsv({ text: holdings, mode: 'holdings', newAccount: { name: 'Jane Doe Old Plan', type: 'investment', subtype: 'brokerage', currency: 'CZK' } });
  M.updateManual(r.accountId, { value: 0, asOf: TODAY });
  assert.equal((await call('PATCH', `/api/accounts/${r.accountId}/closed`, { closed: true })).status, 200);
  const before = db.prepare('SELECT COUNT(*) AS n FROM imports').get().n;
  assert.throws(() => I.importCsv({ text: holdings, mode: 'holdings', accountId: r.accountId }),
    (e) => e.status === 400 && /Reopen it first/.test(e.message));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM imports').get().n, before, 'nothing of the import stays');
  assert.equal(db.prepare('SELECT balance_current FROM accounts WHERE id = ?').get(r.accountId).balance_current, 0);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM balance_snapshots WHERE account_id = ? AND date > ?`).get(r.accountId, TODAY).n, 0);
});

test('B2: a balance file into a closed account is refused', async () => {
  const csv = 'Date,Description,Amount,Balance\n2026-11-10,ACME COFFEE,-5.00,95.00\n';
  const r = I.importCsv({ text: csv, dateOrder: 'ymd', newAccount: { name: 'Jane Doe Old Chequing', type: 'depository', subtype: 'checking', currency: 'DKK' } });
  const id = r.accountId;
  M.updateManual(id, { value: 0, asOf: TODAY });
  assert.equal((await call('PATCH', `/api/accounts/${id}/closed`, { closed: true })).status, 200);
  const later = 'Date,Description,Amount,Balance\n2026-11-16,ACME COFFEE,-5.00,90.00\n';
  assert.throws(() => I.importCsv({ text: later, dateOrder: 'ymd', accountId: id }),
    (e) => e.status === 400 && /Reopen it first/.test(e.message));
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM balance_snapshots WHERE account_id = ? AND source = 'import' AND date >= ?`).get(id, TODAY).n, 0);
});

// ======================================================================
// B3. Editing a rule keeps its id and its place in the order
// ======================================================================

test('B3: an edit that changes nothing keeps the rule where it was, and the later rule still wins', async () => {
  const chk = account(item('ACME Bank'), 'Jane Doe Rules', 'depository', 'checking', 'USD', 100);
  tx(chk, '2026-11-02', 'ACME COFFEE', 5, 'USD');
  tx(chk, '2026-11-03', 'ACME COFFEE', 50, 'USD');
  const a = await call('POST', '/api/rules', { match_type: 'merchant', pattern: 'acme coffee', label: 'ACME COFFEE', category: 'FOOD_AND_DRINK' });
  const b = await call('POST', '/api/rules', { match_type: 'merchant', pattern: 'acme coffee', label: 'ACME COFFEE', category: 'TRAVEL', amount_min: 20 });
  const category = (amount) => db.prepare(`SELECT category FROM transactions WHERE name = 'ACME COFFEE' AND amount = ?`).get(amount).category;
  assert.equal(category(50), 'TRAVEL');

  const made = db.prepare('SELECT created_at FROM category_rules WHERE id = ?').get(a.body.rule.id).created_at;
  const e = await call('PUT', `/api/rules/${a.body.rule.id}`, { category: 'FOOD_AND_DRINK' });
  assert.equal(e.status, 200);
  assert.equal(e.body.rule.id, a.body.rule.id, 'same id');
  assert.equal(e.body.rule.created_at, made, 'same place in the order');
  assert.equal(category(50), 'TRAVEL', 'the later, narrower rule still wins');
  assert.equal(category(5), 'FOOD_AND_DRINK');

  // Editing B's conditions into A's would make two rules with one match.
  const clash = await call('PUT', `/api/rules/${b.body.rule.id}`, { amount_min: null });
  assert.equal(clash.status, 409);
  assert.match(clash.body.error, /Another rule already matches/);
  assert.equal(db.prepare('SELECT amount_min FROM category_rules WHERE id = ?').get(b.body.rule.id).amount_min, 20, 'refused, untouched');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM category_rules').get().n, 2);

  // A one-transaction rule takes no conditions: refused, not quietly dropped.
  const one = await call('POST', '/api/rules', { match_type: 'transaction', pattern: 'p4r-t1', category: 'TRAVEL' });
  const o = await call('PUT', `/api/rules/${one.body.rule.id}`, { amount_min: 5, direction: 'out' });
  assert.equal(o.status, 400);
  assert.match(o.body.error, /takes no conditions/);
  // Checked as a new rule is: an unknown kind is refused the same way.
  assert.equal((await call('PUT', `/api/rules/${a.body.rule.id}`, { set_kind: 'bogus' })).status, 400);
  for (const r of [a, b, one]) await call('DELETE', `/api/rules/${r.body.rule.id}`);
});

// ======================================================================
// S2. The usual by this day when the ledger starts mid-month
// ======================================================================

test('S2: the part-month a ledger starts in is not a usual month, on Home or on Spending', () => {
  const chk = account(item('ACME Bank'), 'Jane Doe DKK', 'depository', 'checking', 'DKK', 5000);
  // The ledger starts Sep 20: Sep 1–16 was never recorded, so it isn't $0.
  tx(chk, '2026-09-20', 'ACME SHOP', 300, 'DKK');
  tx(chk, '2026-10-05', 'ACME SHOP', 1000, 'DKK');
  tx(chk, TODAY.slice(0, 8) + '05', 'ACME SHOP', 1000, 'DKK');
  const p = H.monthPace({ currency: 'DKK' });
  assert.equal(p.monthsCompared, 1, 'October only');
  assert.equal(p.usual, null, 'one month is not a usual (not a false 500)');
  assert.equal(S.comparePeriods({ currency: 'DKK', from: '2026-11-01', to: '2026-11-30' }).usual, null);

  // A ledger from Aug 20: September and October are whole, August is not.
  const nok = account(item('ACME Bank'), 'Jane Doe ISK', 'depository', 'checking', 'ISK', 5000);
  tx(nok, '2026-08-20', 'ACME SHOP', 300, 'ISK');
  for (const m of ['09', '10', '11']) tx(nok, `2026-${m}-05`, 'ACME SHOP', 1000, 'ISK');
  const q = H.monthPace({ currency: 'ISK' });
  assert.equal(q.monthsCompared, 2);
  assert.equal(q.usual, 1000);
  const c = S.comparePeriods({ currency: 'ISK', from: '2026-11-01', to: '2026-11-30' });
  assert.deepEqual(c.usual, { months: 2, total: 1000 });
});

// ======================================================================
// S3. The year view: months the ledger doesn't reach are empty
// ======================================================================

test('S3: a year with a post-dated charge: months before the ledger and still to come are empty, not zero', async () => {
  const chk = account(item('ACME Three'), 'Jane Doe GBP', 'depository', 'checking', 'GBP', 100);
  tx(chk, '2026-10-10', 'ACME FOOD', 50, 'GBP', 'FOOD_AND_DRINK');
  tx(chk, '2026-11-20', 'ACME FOOD', 30, 'GBP', 'FOOD_AND_DRINK'); // after today
  tx(chk, '2026-12-03', 'ACME FOOD', 20, 'GBP', 'FOOD_AND_DRINK');
  const y = S.spendingYear({ currency: 'GBP', year: '2026' });
  const empty9 = Array(9).fill(null);
  assert.deepEqual(y.categories[0].months, [...empty9, 50, 0, null]);
  assert.deepEqual(y.totals.spend, [...empty9, 50, 0, null]);
  assert.equal(y.totals.spendTotal, 50);
  // Two months have figures, so the page's per-month average is 25.
  assert.equal(y.totals.spend.filter((v) => v != null).length, 2);
  // The category trend stops at today too.
  const c = S.comparePeriods({ currency: 'GBP', from: '2026-11-01', to: '2026-11-30' });
  assert.equal(c.categories[0].trend.at(-1).total, 0, 'the 20th has not happened');
});

// ======================================================================
// S7 and the other checks on what a request may say
// ======================================================================

test('S7: Home and the gain headline refuse a currency that is repeated, lowercase or not a code', async () => {
  for (const p of ['/api/networth/change', '/api/month/pace', '/api/performance/gain']) {
    for (const q of ['currency=USD&currency=CAD', 'currency=usd', 'currency[]=USD', 'currency=US', 'currency=%3Bdrop']) {
      const r = await call('GET', `${p}?${q}`);
      assert.equal(r.status, 400, `${p}?${q}`);
      assert.match(r.body.error, /three-letter code/);
    }
    assert.equal((await call('GET', `${p}?currency=USD`)).status, 200, p);
  }
});

test('networth/change takes days of 1, 7, 30, 90 or 365; checklist "hidden" is true or false; the name has no control characters', async () => {
  for (const d of ['2', 'abc', '30.5', '0']) assert.equal((await call('GET', `/api/networth/change?currency=USD&days=${d}`)).status, 400, d);
  for (const d of [1, 7, 30, 90, 365]) assert.equal((await call('GET', `/api/networth/change?currency=USD&days=${d}`)).body.days, d);
  assert.equal((await call('GET', '/api/networth/change?currency=USD')).body.days, 30);

  for (const hidden of ['no', 1, null]) assert.equal((await call('POST', '/api/checklist/home', { hidden })).status, 400, String(hidden));
  assert.equal((await call('POST', '/api/checklist/home', {})).status, 400);
  assert.equal((await call('POST', '/api/checklist/home', { hidden: true })).body.hiddenFromHome, true);
  assert.equal((await call('POST', '/api/checklist/home', { hidden: false })).body.hiddenFromHome, false);

  for (const label of ['a‮b', 'a\u0000b', 'x⁦y', 'a‏b']) {
    assert.equal((await call('PUT', '/api/prefs', { label })).status, 400, JSON.stringify(label));
  }
  assert.equal((await call('PUT', '/api/prefs', { label: 'Jane Doe’s money' })).body.label, 'Jane Doe’s money');
  await call('PUT', '/api/prefs', { label: '' });
});

test('undoing a saved filter\'s delete puts it back in its old place', async () => {
  const ids = [];
  for (const name of ['First', 'Second', 'Third']) ids.push((await call('POST', '/api/filters', { name, filter: { q: name } })).body.filter);
  const del = await call('DELETE', `/api/filters/${ids[1].id}`);
  const back = await call('POST', '/api/filters', { name: del.body.filter.name, filter: del.body.filter.filter, id: del.body.filter.id, created_at: del.body.filter.created_at });
  assert.equal(back.status, 200);
  assert.equal(back.body.filter.id, ids[1].id);
  assert.equal(back.body.filter.created_at, ids[1].created_at);
  assert.deepEqual((await call('GET', '/api/filters')).body.filters.map((f) => f.name), ['First', 'Second', 'Third']);
  assert.equal((await call('POST', '/api/filters', { name: 'X', filter: { q: 'x' }, id: -1 })).status, 400);
  for (const f of ids) await call('DELETE', `/api/filters/${f.id}`);
});

// ======================================================================
// S5. Toasts: a pending commit is never pushed out
// ======================================================================

test('S5: newer toasts push out plain and undo toasts, never a commit still waiting to run', () => {
  const pending = new Set([1]);
  const isPending = (id) => pending.has(id);
  let list = [];
  list = withNewToast(list, { id: 1 }, isPending); // commit
  for (const id of [2, 3, 4, 5]) list = withNewToast(list, { id }, isPending);
  assert.deepEqual(list.map((t) => t.id), [1, 4, 5], 'the commit stays; the oldest others go');

  // Four commits waiting: all four are kept, three show and the fourth waits
  // (its timer not started); nothing is run to make room.
  pending.clear();
  list = [];
  for (const id of [11, 12, 13, 14]) { pending.add(id); list = withNewToast(list, { id }, isPending); }
  assert.deepEqual(list.map((t) => t.id), [11, 12, 13, 14]);
  assert.deepEqual(onScreen(list).map((t) => t.id), [11, 12, 13], 'never more than three on screen');
  list = withNewToast(list, { id: 15 }, isPending);
  assert.deepEqual(list.map((t) => t.id), [11, 12, 13, 14, 15]);
  assert.deepEqual(onScreen(list).map((t) => t.id), [11, 12, 13]);
  // The oldest commit times out and runs; the next waiting one shows.
  pending.delete(11);
  list = list.filter((t) => t.id !== 11);
  assert.deepEqual(onScreen(list).map((t) => t.id), [12, 13, 14]);
  // A plain toast waiting behind commits goes first when room is needed.
  list = withNewToast(list, { id: 16 }, isPending);
  assert.deepEqual(list.map((t) => t.id), [12, 13, 14, 16], 'the waiting plain toast made room');
});

test('S5: a failing Undo says so, and nothing runs inside the state updater', () => {
  const src = fs.readFileSync(new URL('../web/src/toast.jsx', import.meta.url), 'utf8');
  assert.match(src, /catch \(e\) \{[\s\S]*?onUndoFailed\(e\);/, 'a failed undo reports');
  assert.match(src, /catch \(e\) \{[\s\S]*?close\.current\(\{ undone: true \}\);[\s\S]*?onUndoFailed/, 'and never runs the commit');
  assert.match(src, /onScreen\(toasts\)\.map/, 'only the first three are mounted');
  assert.match(src, /Couldn't undo that/);
  assert.doesNotMatch(src, /setToasts\(\(ts\) =>/, 'no updater with side effects');
  assert.doesNotMatch(src, /pushed out\s*\n?\s*\/\/?\s*by newer ones/);
});

// ======================================================================
// S6. Privacy mode hides the amounts that slipped through
// ======================================================================

test('S6: amounts in sentences are marked .money, and no native title= carries an amount while privacy is on', () => {
  const web = (f) => fs.readFileSync(new URL(`../web/src/${f}`, import.meta.url), 'utf8');
  // A title built from an amount goes through the privacy helper.
  for (const f of fs.readdirSync(new URL('../web/src/', import.meta.url), { recursive: true }).filter((x) => x.endsWith('.jsx'))) {
    const bare = web(f).match(/title=\{`[^`]*\$\{fmt(Money|Compact)\(/g);
    assert.equal(bare, null, `${f}: ${bare}`);
  }
  assert.match(web('ui.jsx'), /export function useMoneyTitle\(\)/);
  assert.match(web('bills.jsx'), /<span className="money">\{fmtMoney\(outMonthly, currency, 0\)\}<\/span> a month/);
  assert.match(web('flow.jsx'), /<div className="money">\{linkSentence/);
  assert.match(web('portfolio.jsx'), /<b>\{top\.label\}<\/b>, <span className="money">/);
  assert.match(web('performance.jsx'), /ta-drift money/);
  assert.match(web('performance.jsx'), /<span className="money">\{where\}<\/span>/);
  assert.match(web('retirement.jsx'), /of-total">of \{b\.limit == null[^\n]*<span className="money">/);
  assert.match(web('registered.jsx'), /<span className="money">\{fmtMoney\(b\.remaining/);
  assert.match(web('tax.jsx'), /Proceeds <span className="money">/);
  // One switch: App.jsx tells the helper when privacy changes.
  assert.match(web('App.jsx'), /setPrivacyMode\(privacy\)/);
  // Server sentences with the person's own figures: those figures come again
  // in `mine`, and the page sets them in .money (ui.jsx Mine).
  assert.match(web('ui.jsx'), /export function Mine\(/);
  assert.match(web('tax.jsx'), /className="tax-body"><Mine text=\{b\} mine=\{d\.mine\}/);
  assert.match(web('tax.jsx'), /className="tax-check-why"><Mine text=\{i\.why\} mine=\{i\.mine\}/);
  assert.match(web('registered.jsx'), /<Mine text=\{c\} mine=\{b\.mine\}/);
  assert.match(web('pages/Goals.jsx'), /className="hint money">\{s\.why\}/);
});

test('S6: the tax and room pages send the person\'s own figures apart from the published ones', async () => {
  const T = await import('../server/tax.js');
  const R = await import('../server/registered.js');
  // Jane Doe's US-dollar savings at ACME, read through the year.
  const usd = account(item('ACME US'), 'Jane Doe US Savings', 'depository', 'savings', 'USD', 12345);
  snap(usd, '2026-03-01', 12345);
  const t = T.taxSummary({ country: 'CA', year: 2026 });
  assert.ok(t.foreign.mine.length > 0, 'the peak is the person\'s own');
  for (const shown of t.foreign.mine) assert.ok(t.foreign.text.includes(shown), shown);
  assert.ok(!t.foreign.mine.some((x) => /100,000/.test(x)), 'the C$100,000 threshold is published, not yours');
  assert.match(t.foreign.text, /C\$100,000/);
  const t1135 = t.checklist.items.find((i) => i.id === 't1135');
  assert.deepEqual(t1135.mine, t.foreign.mine);
  for (const d of t.deductions) assert.ok(Array.isArray(d.mine), d.key);

  // TFSA room: what came out this year is yours; the most anyone could have is published.
  const tfsa = account(item('ACME CA'), 'Jane Doe TFSA', 'investment', 'tfsa', 'CAD', 500);
  db.prepare(`INSERT INTO investment_transactions (id, account_id, date, type, subtype, amount, currency)
    VALUES ('p4r-tfsa-w', ?, '2026-04-02', 'cash', 'withdrawal', 750, 'CAD')`).run(tfsa);
  const b = R.registeredStatus().buckets.find((x) => x.key === 'tfsa');
  assert.deepEqual(b.mine, ['C$750']);
  assert.ok(b.caveats.some((c) => c.startsWith('C$750 came out this year')), 'the withdrawal is marked as yours');
  const most = b.caveats.find((c) => /most anyone could have/.test(c));
  assert.ok(most && !b.mine.some((x) => most.startsWith(x)), 'the published total is not');
});
