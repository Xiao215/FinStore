// Phase 4, part A: the server behind the new Home and the shell.
//
//   * net worth over a period, split into saved, market and accounts that
//     joined (GET /api/networth/change);
//   * the month so far against the same days of a usual month
//     (GET /api/month/pace);
//   * no OS notifications from a hosted server;
//   * the evergreen findings and "stayed in cash" stay cut;
//   * the shell's own name, held currencies, and the checklist on Home only
//     at first run.
//
// A fresh database in a temp directory, a fixed clock (Monday 16 November
// 2026, Toronto), invented figures for an invented person (Jane Doe, who works
// at ACME); no network.
//
//   npm test

import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

process.env.TZ = 'America/Toronto';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-p4home-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';
delete process.env.FINSTORE_HOSTED;
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T17:00:00Z') });

const { default: db, setSetting } = await import('../server/db.js');
const A = await import('../server/analytics.js');
const H = await import('../server/home.js');
const N = await import('../server/notify.js');
const C = await import('../server/checklist.js');
const { generateInsights } = await import('../server/insights.js');
const { moneyFlow } = await import('../server/flow.js');
const express = (await import('express')).default;
const overview = (await import('../server/routes/overview.js')).default;

const TODAY = '2026-11-16';
assert.equal(A.today(), TODAY);
setSetting('fx_date', TODAY);
setSetting('fx_usd_cad', 1.37);

const app = express();
app.use(express.json());
app.use(overview);
const server = http.createServer(app).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}`;
const call = async (method, p, body) => {
  const r = await fetch(base + p, {
    method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
};
test.after(() => server.close());

// ---------- a fixture ----------
// One bank (ACME), 100 days of daily balances:
//   chequing   10,000, +50 a day saved; 1,000 moves to the brokerage on day 90
//   brokerage  20,000, +10 a day from the market; the 1,000 arrives on day 90
//   card       500 owed throughout
//   savings    opened on day 95 with 5,000 (counting began; nothing earned)
const item = db.prepare(`INSERT INTO items (plaid_item_id, access_token, institution_name, is_demo) VALUES ('acme', 'tok', 'ACME', 0)`).run().lastInsertRowid;
const acct = (name, type, subtype, currency = 'USD') => db.prepare(`
  INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current)
  VALUES (?, ?, ?, ?, ?, ?, 0)`).run(item, `pa_${name}`, name, type, subtype, currency).lastInsertRowid;
const snap = db.prepare('INSERT OR REPLACE INTO balance_snapshots (account_id, date, balance) VALUES (?, ?, ?)');
const setBalance = (id, b) => db.prepare('UPDATE accounts SET balance_current = ? WHERE id = ?').run(b, id);

const CHK = acct('Everyday Chequing', 'depository', 'checking');
const BRK = acct('Brokerage', 'investment', 'brokerage');
const CARD = acct('Card', 'credit', 'credit card');
const SAV = acct('High Interest Savings', 'depository', 'savings');
const START = A.addDays(TODAY, -100);
const chk = (d) => 10000 + 50 * d - (d >= 90 ? 1000 : 0);
const brk = (d) => 20000 + 10 * d + (d >= 90 ? 1000 : 0);
for (let d = 0; d <= 100; d++) {
  const date = A.addDays(START, d);
  snap.run(CHK, date, chk(d));
  snap.run(BRK, date, brk(d));
  snap.run(CARD, date, 500);
  if (d >= 95) snap.run(SAV, date, 5000);
}
setBalance(CHK, chk(100));
setBalance(BRK, brk(100));
setBalance(CARD, 500);
setBalance(SAV, 5000);
// The move into the brokerage, as the feed books it: cash credited (negative).
db.prepare(`INSERT INTO investment_transactions (id, account_id, date, type, subtype, amount, name, currency)
  VALUES ('it-contrib', ?, ?, 'cash', 'contribution', -1000, 'Contribution', 'USD')`).run(BRK, A.addDays(START, 90));

/* ------------------------ net worth, split ------------------------ */

test('net worth change: saved, market and joined add up to the change', () => {
  const c = H.netWorthChange({ currency: 'USD', days: 30 });
  assert.equal(c.available, true);
  assert.equal(c.from, A.addDays(TODAY, -30));
  assert.equal(c.to, TODAY);
  assert.equal(c.partial, false);
  // chequing +1,500 −1,000, brokerage +300 +1,000, savings arrives with 5,000.
  assert.equal(c.change, 6800);
  assert.equal(c.joined, 5000, 'an account opened in the window is counting, not earning');
  assert.equal(c.market, 300, 'the 1,000 moved in is not a market gain');
  assert.equal(c.saved, 1500, 'moving money into the brokerage is neither saved nor lost');
  assert.equal(A.round2(c.saved + c.market + c.joined), c.change);
  assert.equal(c.current, 10000 + 5000 - 1000 + 21000 + 1000 + 5000 - 500);
  assert.ok(c.series.length > 1 && c.series[0].date === c.from && c.series.at(-1).date === TODAY);
});

test('net worth change: a period longer than the history says so', () => {
  const c = H.netWorthChange({ currency: 'USD', days: 365 });
  assert.equal(c.partial, true);
  assert.equal(c.from, START);
  assert.equal(c.change, 4000 + 2000 + 5000);
  assert.equal(c.market, 1000);
  assert.equal(c.saved, 5000);
  assert.equal(c.joined, 5000);
});

test('net worth change: no history, no figure', () => {
  const c = H.netWorthChange({ currency: 'EUR', days: 30 });
  assert.equal(c.available, false);
  assert.match(c.reason, /history/i);
});

test('GET /api/networth/change takes 1, 7, 30, 90 or 365 days and nothing else', async () => {
  const r = await call('GET', '/api/networth/change?currency=USD&days=90');
  assert.equal(r.status, 200);
  assert.equal(r.body.days, 90);
  assert.equal(r.body.from, A.addDays(TODAY, -90));
  assert.equal((await call('GET', '/api/networth/change?currency=USD')).body.days, 30, 'none means 30');
  for (const d of ['2', 'abc', '30.0']) {
    assert.equal((await call('GET', `/api/networth/change?currency=USD&days=${d}`)).status, 400, `days=${d} is refused`);
  }
});

/* ------------------------- the month so far ------------------------ */

test('month pace: spent against the same days of a usual month', async () => {
  const tx = db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, pending)
    VALUES (?, ?, ?, ?, ?, ?, 'USD', ?, 0)`);
  // Four earlier months: 300 by the 5th, 100 more on the 20th (after day 16).
  for (const m of ['2026-07', '2026-08', '2026-09', '2026-10']) {
    tx.run(`g-${m}-a`, CHK, `${m}-05`, 'Grocer', 'Grocer', 300, 'FOOD_AND_DRINK');
    tx.run(`g-${m}-b`, CHK, `${m}-20`, 'Grocer', 'Grocer', 100, 'FOOD_AND_DRINK');
  }
  tx.run('g-nov', CHK, '2026-11-03', 'Grocer', 'Grocer', 450, 'FOOD_AND_DRINK');
  tx.run('pay-nov', CHK, '2026-11-01', 'ACME payroll', 'ACME', -2000, 'INCOME');
  tx.run('g-later', CHK, '2026-11-20', 'Post-dated', 'Grocer', 999, 'FOOD_AND_DRINK');

  const p = H.monthPace({ currency: 'USD' });
  assert.equal(p.month, '2026-11');
  assert.equal(p.day, 16);
  assert.equal(p.spent, 450, 'only the 1st to today');
  assert.equal(p.usual, 300, 'the same days of earlier months, not whole months');
  assert.equal(p.usualMonth, 400);
  // The ledger starts on July 5th, so July's 1st to 16th is only part-recorded.
  assert.equal(p.monthsCompared, 3, 'months before the ledger began, and the part-month it began in, are not counted');
  assert.equal(p.income, 2000);
  assert.equal(p.saved, 1550);

  const r = await call('GET', '/api/month/pace?currency=USD');
  assert.equal(r.body.usual, 300);
});

test('month pace: one earlier month is not a usual', () => {
  const p = H.monthPace({ currency: 'USD', asOf: '2026-09-16' });
  assert.equal(p.monthsCompared, 1, 'August only: July is the part-month the ledger began in');
  assert.equal(p.usual, null);
});

/* -------------------- hosted: no OS notifications -------------------- */

test('a hosted server never calls osascript or notify-send, whatever the setting', async () => {
  const sent = [];
  const prev = N.setOsSender(async (m) => { sent.push(m); });
  try {
    const settings = { ...N.notificationSettings(), channels: { os: true, browser: true } };
    const cand = (key) => ({ key, category: 'test', severity: 'alert', title: `Jane Doe test ${key}`, body: 'From ACME.' });

    const hosted = await N.recordAndDeliver([cand('hosted-1')], { settings, demo: false, auto: false, hosted: true });
    assert.equal(hosted.os, 'hosted');
    assert.equal(hosted.created.length, 1, 'it is still in the app');
    assert.equal(sent.length, 0);
    assert.equal(N.osStatus('darwin', { hosted: true }).available, false);

    // Something queued before the move is let go, not sent.
    db.prepare(`UPDATE notifications SET os_queued = 1, read_at = NULL`).run();
    assert.equal(await N.flushQueued({ settings, demo: false, hosted: true }), 0);
    assert.equal(sent.length, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE os_queued = 1').get().n, 0);

    // The same call on a desktop does reach the OS: the gate is what held it.
    const local = await N.recordAndDeliver([cand('local-1')], { settings, demo: false, auto: false, hosted: false });
    assert.equal(local.os, 'now');
    assert.equal(sent.length, 1);
  } finally {
    N.setOsSender(prev);
  }
});

/* ------------------------- what stays cut ------------------------- */

test('the evergreen findings and the idle-cash ones are gone', () => {
  const kinds = new Set(generateInsights({ includeDismissed: true }).insights.map((i) => i.kind));
  for (const k of ['pay_cycle', 'subscription_total', 'savings_rate', 'net_worth', 'cash_drag', 'idle_cash', 'stayed_in_cash']) {
    assert.equal(kinds.has(k), false, k);
  }
  const f = moneyFlow({ currency: 'USD', month: '2026-11' });
  assert.equal(f.available, true);
  assert.equal(f.nodes.some((n) => /stayed in cash|invested/i.test(n.label)), false, 'no "stayed in cash" leaf');
  assert.equal('inCash' in f.notes, false);
});

/* ----------------------------- the shell ----------------------------- */

test('the sidebar shows the person\'s own name for FinStore', async () => {
  assert.equal((await call('GET', '/api/status')).body.label, 'FinStore', 'the default');
  let r = await call('PUT', '/api/prefs', { label: '  Jane   Doe  ' });
  assert.equal(r.status, 200);
  assert.equal(r.body.label, 'Jane Doe');
  assert.equal((await call('GET', '/api/status')).body.label, 'Jane Doe');
  r = await call('PUT', '/api/prefs', { label: 'x'.repeat(40) });
  assert.equal(r.status, 400);
  r = await call('PUT', '/api/prefs', { label: 7 });
  assert.equal(r.status, 400);
  r = await call('PUT', '/api/prefs', { label: '' });
  assert.equal(r.body.label, 'FinStore', 'empty goes back to the default');
});

test('the currency switch offers only currencies still held', async () => {
  const cad = acct('Old CAD account', 'depository', 'checking', 'CAD');
  setBalance(cad, 10);
  assert.deepEqual((await call('GET', '/api/status')).body.currencies, ['USD', 'CAD']);
  db.prepare(`UPDATE accounts SET closed_at = ? WHERE id = ?`).run(TODAY, cad);
  assert.deepEqual((await call('GET', '/api/status')).body.currencies, ['USD'], 'a closed account adds no currency');
  db.prepare(`UPDATE accounts SET closed_at = NULL, include_in_net_worth = 0 WHERE id = ?`).run(cad);
  assert.deepEqual((await call('GET', '/api/status')).body.currencies, ['USD'], 'nor does one left out of net worth');
  db.prepare('DELETE FROM accounts WHERE id = ?').run(cad);
});

test('the setup checklist shows on Home only at first run, and "finish later" moves it', async () => {
  // The fixture's oldest bank balance is 100 days old: not a first run.
  assert.equal(C.checklist().onHome, false);
  const young = C.checklist({ asOf: A.addDays(START, 10) });
  assert.equal(young.complete, false);
  assert.equal(young.onHome, true, 'ten days in, it is first run');

  const r = await call('POST', '/api/checklist/home', { hidden: true });
  assert.equal(r.body.hiddenFromHome, true);
  assert.equal(C.checklist({ asOf: A.addDays(START, 10) }).onHome, false, 'finish later keeps it in Settings only');
  await call('POST', '/api/checklist/home', { hidden: false });
  assert.equal(C.checklist({ asOf: A.addDays(START, 10) }).onHome, true);
});
