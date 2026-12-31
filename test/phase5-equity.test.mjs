// Phase 5, part A: the equity compensation view. Vested and unvested shares
// from holdings, grants and their schedules, inferred vests when no schedule
// is entered, employer stock as a share of net worth (vested only), and the
// grant routes' validation and undo.
//
// A fixed clock (Monday 16 November 2026, Toronto), a scratch database, and
// invented names only (Jane Doe, ACME Corp, ticker ACME).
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
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-p5equity-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T17:00:00Z') });

const { default: db, MIGRATIONS } = await import('../server/db.js');
const A = await import('../server/analytics.js');
const E = await import('../server/equity.js');
const { updateSecurity } = await import('../server/securities.js');
const { features } = await import('../server/profile.js');
const equityRoutes = (await import('../server/routes/equity.js')).default;

assert.equal(A.today(), '2026-11-16');

// ---------- the routes, on a local port ----------
const app = express();
app.use(express.json());
app.use(equityRoutes);
const server = http.createServer(app);
server.keepAliveTimeout = 0;
server.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}`;
const call = async (method, p, body, { raw = false, type = 'application/json' } = {}) => {
  const r = await fetch(base + p, {
    method,
    headers: { 'content-type': type },
    body: body == null ? undefined : raw ? body : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
};
test.after(() => server.close());

// ---------- fixtures ----------
const itemId = Number(db.prepare(`INSERT INTO items (plaid_item_id, access_token, institution_name, status)
  VALUES ('p5e-1', 'tok', 'ACME Stock Plan Custodian', 'ok')`).run().lastInsertRowid);
let accounts = 0;
const account = (name, type, subtype, currency, balance) => Number(db.prepare(`
  INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current)
  VALUES (?, ?, ?, ?, ?, ?, ?)`).run(itemId, `pa_p5e_${++accounts}`, name, type, subtype, currency, balance).lastInsertRowid);
const security = (id, ticker, type, currency, price) => db.prepare(`INSERT OR REPLACE INTO securities (id, ticker, name, type, close_price, currency)
  VALUES (?, ?, ?, ?, ?, ?)`).run(id, ticker, `${ticker} common stock`, type, price, currency);
const holding = (acct, sec, qty, value, currency, unvQ = null, unvV = null) => db.prepare(`INSERT OR REPLACE INTO holdings
  (account_id, security_id, quantity, value, cost_basis, currency, unvested_quantity, unvested_value) VALUES (?, ?, ?, ?, NULL, ?, ?, ?)`)
  .run(acct, sec, qty, value, currency, unvQ, unvV);
const clearGrants = () => db.prepare('DELETE FROM equity_grants').run();

// Jane Doe's accounts: chequing, and ACME Corp's stock plan.
const chequing = account('Jane Doe chequing', 'depository', 'checking', 'USD', 15000);
const plan = account('ACME stock plan', 'investment', 'stock plan', 'USD', 5000);
security('sec-acme', 'ACME', 'equity', 'USD', 50);
// 100 vested shares at $50, 60 unvested.
holding(plan, 'sec-acme', 100, 5000, 'USD', 60, 3000);

test('migration 10 adds the grants table, and the schema version follows MIGRATIONS', () => {
  assert.equal(db.pragma('user_version', { simple: true }), MIGRATIONS.length);
  const cols = db.prepare('PRAGMA table_info(equity_grants)').all().map((c) => c.name);
  for (const c of ['id', 'label', 'security', 'grant_date', 'total_shares', 'schedule']) assert.ok(cols.includes(c), c);
});

test('vested and unvested shares and value come from holdings', () => {
  const v = E.equityView();
  const acme = v.positions.find((p) => p.key === 'ACME');
  assert.ok(acme, 'a stock with unvested shares is a stock-plan position even before it is flagged');
  assert.deepEqual(acme.vested, { shares: 100, value: 5000 });
  assert.deepEqual(acme.unvested, { shares: 60, value: 3000, reported: true });
  assert.equal(acme.price, 50);
  assert.equal(acme.accounts.length, 1);
  assert.equal(acme.accounts[0].name, 'ACME stock plan');
  // Not yet marked as the employer's: shown, said, and not in the share.
  assert.equal(acme.employerStock, false);
  assert.ok(v.notes.some((n) => /isn't marked as your employer's stock/.test(n.text)));
  assert.equal(v.shares[0].vestedValue, 0);
});

test('employer stock as a share of net worth counts vested shares only', () => {
  updateSecurity('ACME', { employerStock: true });
  const usd = E.equityView().shares.find((s) => s.currency === 'USD');
  // Net worth: 15,000 chequing + 5,000 stock plan (the balance is what is owned).
  assert.equal(usd.netWorth, 20000);
  assert.equal(usd.vestedValue, 5000);
  assert.equal(usd.unvestedValue, 3000);
  assert.equal(usd.share, 25, '5,000 of 20,000; the 3,000 unvested is not counted');
  assert.equal(usd.unvestedShare, 15);
  assert.equal(usd.unvestedLeftOut, 0);
  assert.ok(usd.share > E.CONCENTRATION_NOTE_PCT);
  assert.equal(usd.concentrated, true);
  assert.match(usd.note.text, /\$5,000, 25% of your USD net worth/);
  assert.deepEqual(usd.note.mine, ['$5,000', '25%']);

  // A custodian whose balance includes unvested shares: net worth here leaves
  // them out, so the share is the same.
  db.prepare('UPDATE accounts SET balance_current = 8000 WHERE id = ?').run(plan);
  const incl = E.equityView().shares.find((s) => s.currency === 'USD');
  assert.equal(incl.netWorthReported, 23000);
  assert.equal(incl.unvestedLeftOut, 3000);
  assert.equal(incl.netWorth, 20000);
  assert.equal(incl.share, 25);
  db.prepare('UPDATE accounts SET balance_current = 5000 WHERE id = ?').run(plan);

  // More unvested shares change nothing about the share.
  holding(plan, 'sec-acme', 100, 5000, 'USD', 600, 30000);
  assert.equal(E.equityView().shares.find((s) => s.currency === 'USD').share, 25);
  holding(plan, 'sec-acme', 100, 5000, 'USD', 60, 3000);

  // Under the threshold: no note.
  db.prepare('UPDATE accounts SET balance_current = 95000 WHERE id = ?').run(chequing);
  const low = E.equityView().shares.find((s) => s.currency === 'USD');
  assert.equal(low.share, 5);
  assert.equal(low.concentrated, false);
  assert.equal(low.note, null);
  db.prepare('UPDATE accounts SET balance_current = 15000 WHERE id = ?').run(chequing);
});

test('a cliff then monthly vests produce the right upcoming vests', () => {
  clearGrants();
  const g = E.createGrant({
    label: 'ACME RSU 2025', security: 'ACME', grantDate: '2025-03-01', totalShares: 4800,
    schedule: { type: 'periodic', months: 48, cliffMonths: 12, every: 'monthly' },
  });
  const vests = E.vestsOf(g);
  assert.equal(vests.length, 37, 'the cliff, then 36 monthly vests');
  assert.deepEqual(vests[0], { date: '2026-03-01', shares: 1200 });
  assert.deepEqual(vests[1], { date: '2026-04-01', shares: 100 });
  assert.deepEqual(vests.at(-1), { date: '2029-03-01', shares: 100 });
  assert.equal(vests.reduce((t, v) => t + v.shares, 0), 4800);

  const v = E.equityView();
  const grant = v.grants[0];
  assert.equal(grant.vestedShares, 2000, 'the cliff and eight monthly vests to 1 November');
  assert.equal(grant.unvestedShares, 2800);
  assert.deepEqual(grant.next, { date: '2026-12-01', shares: 100, vested: false, estValue: 5000 });
  assert.equal(grant.price, 50);
  assert.equal(grant.describe, 'a 12-month cliff, then monthly over 4 years');
  // The next twelve months: 1 December 2026 to 1 November 2027.
  const up = v.upcoming.filter((u) => u.grantId === g.id);
  assert.equal(up.length, 12);
  assert.equal(up[0].date, '2026-12-01');
  assert.equal(up.at(-1).date, '2027-11-01');
  assert.ok(up.every((u) => u.shares === 100 && u.estValue === 5000 && u.currency === 'USD' && !u.inferred));
  // With a grant entered, ACME is no longer inferred.
  assert.equal(v.inferred.length, 0);
  // The grants leave 2,800 unvested; the custodian reports 60. Said.
  assert.ok(v.notes.some((n) => /grants leave 2800 shares unvested/.test(n.text)));
  clearGrants();
});

test('periodic vests land on the month end when the day does not exist, and odd totals still add up', () => {
  const g = { grantDate: '2025-01-31', totalShares: 10, schedule: { type: 'periodic', months: 12, cliffMonths: 0, every: 'quarterly' } };
  const vests = E.vestsOf(g);
  assert.deepEqual(vests.map((v) => v.date), ['2025-04-30', '2025-07-31', '2025-10-31', '2026-01-31']);
  assert.deepEqual(vests.map((v) => v.shares), [2, 3, 2, 3]);
  assert.equal(E.addMonths('2024-01-31', 1), '2024-02-29');
});

test('with no schedule entered, upcoming vests are inferred and flagged', () => {
  clearGrants();
  const v = E.equityView();
  assert.equal(v.inferred.length, 1);
  const inf = v.inferred[0];
  assert.equal(inf.security, 'ACME');
  assert.equal(inf.basis, 'assumed');
  assert.match(inf.note, /^Inferred/);
  assert.match(inf.note, /assumed to vest in equal quarterly parts over 4 years/);
  assert.equal(inf.vests.length, 16);
  assert.equal(inf.vests.reduce((t, x) => t + x.shares, 0), 60);
  assert.equal(inf.vests[0].date, '2027-02-16');
  const up = v.upcoming;
  assert.equal(up.length, 4, 'the first year of sixteen quarters');
  assert.ok(up.every((u) => u.inferred && u.grantId == null && u.label === 'ACME'));
  assert.equal(up[0].estValue, up[0].shares * 50);

  // With past vests in the account: their rhythm and size.
  const ins = db.prepare(`INSERT INTO investment_transactions (id, account_id, security_id, date, type, subtype, quantity, price, amount, name, currency)
    VALUES (?, ?, 'sec-acme', ?, 'transfer', 'transfer', 15, 50, 0, 'ACME share release', 'USD')`);
  ins.run('p5e-v1', plan, '2026-05-15');
  ins.run('p5e-v2', plan, '2026-08-15');
  ins.run('p5e-v3', plan, '2026-11-15');
  const h = E.equityView().inferred[0];
  assert.equal(h.basis, 'history');
  assert.equal(h.every, 'quarterly');
  assert.deepEqual(h.vests.map((x) => [x.date, x.shares]), [['2027-02-15', 15], ['2027-05-15', 15], ['2027-08-15', 15], ['2027-11-15', 15]]);
  assert.match(h.note, /^Inferred from 60 shares unvested and your last 3 vests/);
  db.prepare("DELETE FROM investment_transactions WHERE id LIKE 'p5e-%'").run();
});

test('the Equity tab shows when employer stock or a grant exists', () => {
  assert.equal(features().equity, true);
  db.prepare('UPDATE holdings SET unvested_quantity = 0, unvested_value = 0').run();
  assert.equal(features().equity, true, 'flagged employer stock held');
  updateSecurity('ACME', { employerStock: false });
  assert.equal(features().equity, false);
  E.createGrant({ grantDate: '2026-01-15', totalShares: 40, schedule: { type: 'explicit', vests: [{ date: '2027-01-15', shares: 40 }] } });
  assert.equal(features().equity, true, 'a grant alone');
  clearGrants();
  updateSecurity('ACME', { employerStock: true });
  holding(plan, 'sec-acme', 100, 5000, 'USD', 60, 3000);
});

// ---------- the routes ----------

const good = () => ({
  label: 'ACME RSU', security: 'ACME', grantDate: '2026-02-01', totalShares: 400,
  schedule: { type: 'periodic', months: 48, cliffMonths: 12, every: 'quarterly' },
});

test('grant validation refuses bad dates, shares, shapes, unknown and reserved keys', async () => {
  clearGrants();
  const bad = async (body, re, raw = false) => {
    const r = await call('POST', '/api/equity/grants', body, { raw });
    assert.equal(r.status, 400, JSON.stringify(body));
    if (re) assert.match(r.body.error, re);
  };
  await bad({ ...good(), grantDate: '2026-02-30' }, /real date/);
  await bad({ ...good(), grantDate: '02/01/2026' }, /real date/);
  await bad({ ...good(), totalShares: -5 }, /above zero/);
  await bad({ ...good(), totalShares: 0 }, /above zero/);
  await bad({ ...good(), totalShares: '400' }, /above zero/);
  await bad({ ...good(), totalShares: 1e-7 }, /above zero/); // rounds to 0
  await bad({ ...good(), schedule: { type: 'explicit', vests: [{ date: '2027-02-01', shares: 400 }, { date: '2028-02-01', shares: 1e-7 }] } }, /above zero/);
  await bad({ ...good(), vestingDay: 1 }, /Unknown grant field "vestingDay"/);
  await bad({ ...good(), schedule: { type: 'periodic', months: 48, cliffMonths: 12, every: 'weekly' } });
  await bad({ ...good(), schedule: { type: 'periodic', months: 48, cliffMonths: 13, every: 'quarterly' } }, /doesn't divide/);
  await bad({ ...good(), schedule: { type: 'periodic', months: 48, cliffMonths: 60, every: 'monthly' } });
  await bad({ ...good(), schedule: { type: 'monthly' } });
  await bad({ ...good(), schedule: { type: 'periodic', months: 48, every: 'monthly', extra: 1 } }, /Unknown schedule field/);
  await bad({ ...good(), schedule: { type: 'explicit', vests: [{ date: '2027-02-01', shares: 100 }] } }, /add up to 100 shares, not the grant's 400/);
  await bad({ ...good(), schedule: { type: 'explicit', vests: [{ date: '2025-02-01', shares: 400 }] } }, /before the grant date/);
  await bad({ ...good(), schedule: { type: 'explicit', vests: [{ date: '2027-02-29', shares: 400 }] } }, /real date/);
  await bad({ ...good(), schedule: { type: 'explicit', vests: [{ date: '2027-02-01', shares: -400 }] } }, /above zero/);
  await bad([good()]);
  // Reserved names, at the top and inside the schedule, sent as raw JSON so
  // "__proto__" arrives as a key rather than being eaten by JSON.stringify.
  const json = JSON.stringify(good());
  await bad(json.replace('{', '{"__proto__":{"admin":true},'), /Unknown grant field "__proto__"/, true);
  await bad(json.replace('{', '{"constructor":{"prototype":{}},'), /Unknown grant field "constructor"/, true);
  await bad(json.replace('"schedule":{', '"schedule":{"__proto__":{"x":1},'), /Unknown schedule field "__proto__"/, true);
  await bad({ ...good(), schedule: { type: 'explicit', vests: [JSON.parse('{"__proto__":{"x":1},"date":"2027-02-01","shares":400}')] } });
  assert.equal(({}).admin, undefined);
  assert.equal(E.listGrants().length, 0, 'nothing refused was stored');

  // An explicit list can state its own total.
  const ok = await call('POST', '/api/equity/grants', {
    grantDate: '2026-02-01', schedule: { type: 'explicit', vests: [{ date: '2027-02-01', shares: 100 }, { date: '2028-02-01', shares: 50.5 }] },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.totalShares, 150.5);
  assert.equal(ok.body.label, 'Grant of 2026-02-01');
  // PUT checks the whole grant again.
  assert.equal((await call('PUT', `/api/equity/grants/${ok.body.id}`, { totalShares: 10 })).status, 400);
  assert.equal((await call('PUT', `/api/equity/grants/${ok.body.id}`, { nope: 1 })).status, 400);
  assert.equal((await call('PUT', '/api/equity/grants/abc', { label: 'x' })).status, 400);
  assert.equal((await call('PUT', '/api/equity/grants/9999', { label: 'x' })).status, 404);
  const renamed = await call('PUT', `/api/equity/grants/${ok.body.id}`, { label: 'ACME refresh', security: 'acme' });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.body.label, 'ACME refresh');
  assert.equal(renamed.body.security, 'ACME');
  clearGrants();
});

test('at most 50 grants', async () => {
  clearGrants();
  for (let i = 0; i < E.MAX_GRANTS; i++) E.createGrant({ ...good(), label: `Grant ${i}` });
  const r = await call('POST', '/api/equity/grants', good());
  assert.equal(r.status, 400);
  assert.match(r.body.error, /at most 50 grants/);
  assert.equal(E.listGrants().length, 50);
  clearGrants();
});

test('delete hands the grant back whole, and posting it restores it in place', async () => {
  clearGrants();
  const a = (await call('POST', '/api/equity/grants', good())).body;
  const b = (await call('POST', '/api/equity/grants', { ...good(), label: 'Second' })).body;
  const del = await call('DELETE', `/api/equity/grants/${a.id}`);
  assert.equal(del.status, 200);
  assert.deepEqual(del.body.deleted, a);
  assert.equal(E.listGrants().length, 1);
  assert.equal((await call('DELETE', `/api/equity/grants/${a.id}`)).status, 404);
  const back = await call('POST', '/api/equity/grants', del.body.deleted);
  assert.equal(back.status, 200);
  assert.deepEqual(back.body, a, 'same id, same grant');
  assert.deepEqual((await call('GET', '/api/equity/grants')).body.grants.map((g) => g.id).sort(), [a.id, b.id].sort());
  // An id taken since is not overwritten: the grant comes back under a new one.
  await call('DELETE', `/api/equity/grants/${b.id}`);
  const c = E.createGrant({ ...good(), label: 'Took the id' });
  assert.equal(c.id, b.id, 'SQLite hands the highest free id out again');
  const again = await call('POST', '/api/equity/grants', b);
  assert.equal(again.status, 200);
  assert.notEqual(again.body.id, b.id);
  assert.equal(again.body.label, 'Second');
  assert.equal(E.listGrants().find((g) => g.id === c.id).label, 'Took the id');
  clearGrants();
});

test('vest events import from a CSV, one grant per grant name', async () => {
  clearGrants();
  const csv = [
    'Grant,Grant Date,Vest Date,Shares,Ticker',
    '"ACME RSU, 2025",2025-06-01,2026-06-01,30,ACME',
    '"ACME RSU, 2025",2025-06-01,2027-06-01,30,ACME',
    'ACME refresh,2026-03-01,2027-03-01,10,ACME',
    'ACME refresh,2026-03-01,2027-03-01,5,ACME',
  ].join('\n');
  const dry = await call('POST', '/api/equity/grants/import', { csv, dryRun: true });
  assert.equal(dry.status, 200);
  assert.equal(dry.body.grants.length, 2);
  assert.equal(E.listGrants().length, 0, 'a dry run stores nothing');
  const r = await call('POST', '/api/equity/grants/import', { csv });
  assert.equal(r.status, 200);
  const [first, second] = r.body.grants;
  assert.equal(first.label, 'ACME RSU, 2025');
  assert.equal(first.totalShares, 60);
  assert.deepEqual(first.schedule.vests, [{ date: '2026-06-01', shares: 30 }, { date: '2027-06-01', shares: 30 }]);
  assert.deepEqual(second.schedule.vests, [{ date: '2027-03-01', shares: 15 }], 'two rows on one day are one vest');
  const up = E.equityView().upcoming;
  assert.deepEqual(up.map((u) => [u.date, u.shares]), [['2027-03-01', 15], ['2027-06-01', 30]]);

  const bad = await call('POST', '/api/equity/grants/import', { csv: 'Vest Date,Shares\n2027-02-30,10' });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /Row 2/);
  assert.equal((await call('POST', '/api/equity/grants/import', { csv: 'When,How many\n2027-01-01,10' })).status, 400);
  // One grant, two tickers: refused rather than valued in the last one.
  const two = await call('POST', '/api/equity/grants/import', { csv: 'Grant,Vest Date,Shares,Ticker\nA,2027-01-01,10,AAA\nA,2028-01-01,10,BBB', dryRun: true });
  assert.equal(two.status, 400);
  assert.match(two.body.error, /two tickers/);
  // Too many grants is refused on a dry run too, before reading every row.
  const many = ['Grant,Vest Date,Shares', ...Array.from({ length: 60 }, (_, i) => `G${i},2027-01-01,1`)].join('\n');
  const tooMany = await call('POST', '/api/equity/grants/import', { csv: many, dryRun: true });
  assert.equal(tooMany.status, 400);
  assert.match(tooMany.body.error, /at most 50 grants/);
  // Ticker case doesn't make two tickers.
  const cased = await call('POST', '/api/equity/grants/import', { csv: 'Grant,Vest Date,Shares,Ticker\nA,2027-01-01,10,acme\nA,2028-01-01,10,ACME', dryRun: true });
  assert.equal(cased.status, 200, JSON.stringify(cased.body));
  // A broker's export past the app-wide 100 KB JSON limit once encoded still
  // reaches the importer under the import media type: quotes double in JSON.
  const TYPE = 'application/vnd.finstore.import+json';
  const quoted = ['"Grant","Vest Date","Shares"', ...Array.from({ length: 2500 }, (_, i) => `"ACME ""RSU"" plan","${A.addDays('2027-01-01', i)}","1"`)].join('\n');
  assert.ok(JSON.stringify({ csv: quoted }).length > 100_000);
  const big = await call('POST', '/api/equity/grants/import', { csv: quoted, dryRun: true }, { type: TYPE });
  assert.equal(big.status, 400, 'read by the importer, not refused by the parser');
  assert.match(big.body.error, /add up|out of range|vests|more than/i);
  const huge = await call('POST', '/api/equity/grants/import', { csv: 'x'.repeat(210_000), dryRun: true }, { type: TYPE });
  assert.equal(huge.status, 400);
  assert.match(huge.body.error, /too large/);
  assert.equal(E.listGrants().length, 2, 'a refused file adds nothing');
  clearGrants();
});

test('GET /api/equity answers with the whole view', async () => {
  const r = await call('GET', '/api/equity');
  assert.equal(r.status, 200);
  assert.equal(r.body.threshold, E.CONCENTRATION_NOTE_PCT);
  assert.ok(Array.isArray(r.body.positions) && Array.isArray(r.body.upcoming) && Array.isArray(r.body.grants));
  assert.ok(!('securityIds' in r.body.positions[0]));
});
