// Phase 4B, Transactions: saved filters (GET/POST /api/filters, DELETE
// /api/filters/:id) and the date and amount filters they can hold.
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
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-p4tx-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T17:00:00Z') });

const { default: db, MIGRATIONS } = await import('../server/db.js');
const ledgerRoutes = (await import('../server/routes/ledger.js')).default;
const filterRoutes = (await import('../server/routes/filters.js')).default;
const { MAX_FILTERS } = await import('../server/routes/filters.js');

// ---------- the routes, on a local port ----------
const app = express();
app.use(express.json());
app.use(ledgerRoutes);
app.use(filterRoutes);
const server = http.createServer(app);
server.keepAliveTimeout = 0;
server.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}`;
// `raw` sends the body as written, so a test can put "__proto__" in it.
const call = async (method, p, body, { raw = false } = {}) => {
  const r = await fetch(base + p, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
};
test.after(() => server.close());

// ---------- fixtures ----------
const itemId = db.prepare(`INSERT INTO items (plaid_item_id, access_token, institution_name, is_demo, status)
  VALUES ('p4t', 'tok', 'ACME Bank', 0, 'ok')`).run().lastInsertRowid;
const acct = Number(db.prepare(`INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current)
  VALUES (?, 'pa_p4t', 'Jane Doe Chequing', 'depository', 'checking', 'USD', 5000)`).run(itemId).lastInsertRowid);
let n = 0;
const tx = (date, name, amount, category) => db.prepare(`
  INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, pending)
  VALUES (?, ?, ?, ?, ?, ?, 'USD', ?, 0)`).run(`p4t-${++n}`, acct, date, name, name, amount, category);
tx('2026-09-02', 'ACME Grocer', 45, 'FOOD_AND_DRINK');
tx('2026-10-03', 'ACME Grocer', 120, 'FOOD_AND_DRINK');
tx('2026-10-18', 'ACME Store', 600, 'GENERAL_MERCHANDISE');
tx('2026-11-01', 'ACME Payroll', -3000, 'INCOME');
tx('2026-11-09', 'ACME Cafe', 6, 'FOOD_AND_DRINK');

test('the schema has the saved-filters table, added by the last migration', () => {
  assert.equal(db.pragma('user_version', { simple: true }), MIGRATIONS.length);
  const cols = db.prepare('PRAGMA table_info(saved_filters)').all().map((c) => c.name);
  assert.deepEqual(cols, ['id', 'name', 'filter', 'created_at']);
});

// ======================================================================
// The list reads a date range and an amount range
// ======================================================================

test('transactions: a date range and an amount range, by size in or out', async () => {
  const ids = async (qs) => (await call('GET', `/api/transactions?${qs}`)).body.rows.map((r) => r.name).sort();
  assert.deepEqual(await ids('from=2026-10-01&to=2026-10-31'), ['ACME Grocer', 'ACME Store']);
  assert.deepEqual(await ids('from=2026-10-10'), ['ACME Cafe', 'ACME Payroll', 'ACME Store']);
  assert.deepEqual(await ids('min=100&max=700'), ['ACME Grocer', 'ACME Store']);
  assert.deepEqual(await ids('min=1000'), ['ACME Payroll'], 'money in is measured by its size');
  assert.deepEqual(await ids('category=FOOD_AND_DRINK&max=50'), ['ACME Cafe', 'ACME Grocer']);
  const sums = (await call('GET', '/api/transactions?from=2026-10-01&to=2026-10-31')).body.sums;
  assert.deepEqual(sums, [{ currency: 'USD', net: 720, n: 2 }]);
});

test('transactions: a date or amount it cannot read is refused, not ignored', async () => {
  for (const qs of ['from=2026-02-30', 'to=2026-13-01', 'from=yesterday', 'min=-5', 'max=lots']) {
    const r = await call('GET', `/api/transactions?${qs}`);
    assert.equal(r.status, 400, qs);
  }
});

// ======================================================================
// Saved filters
// ======================================================================

test('saved filters: save, list, and delete with the deleted filter returned for undo', async () => {
  const saved = await call('POST', '/api/filters', {
    name: '  Big   shops ',
    filter: { category: 'GENERAL_MERCHANDISE', min: 100, from: '2026-01-01', to: '2026-12-31', q: 'ACME', account_id: acct, currency: 'USD' },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.filter.name, 'Big shops', 'spaces tidied');
  // Stored in one key order, whatever order it was sent in.
  assert.deepEqual(Object.keys(saved.body.filter.filter), ['q', 'account_id', 'category', 'currency', 'from', 'to', 'min']);

  const month = await call('POST', '/api/filters', { name: 'October', filter: { month: '2026-10', kind: 'spend', max: 1000 } });
  assert.equal(month.status, 200);

  const list = await call('GET', '/api/filters');
  assert.equal(list.body.max, MAX_FILTERS);
  assert.deepEqual(list.body.filters.map((f) => f.name), ['Big shops', 'October']);

  // Applied, the saved values are a query the list reads.
  const f = list.body.filters[0].filter;
  const qs = new URLSearchParams(Object.entries(f).map(([k, v]) => [k, String(v)]));
  const rows = (await call('GET', `/api/transactions?${qs}`)).body.rows;
  assert.deepEqual(rows.map((r) => r.name), ['ACME Store']);

  const del = await call('DELETE', `/api/filters/${saved.body.filter.id}`);
  assert.equal(del.status, 200);
  assert.equal(del.body.filter.name, 'Big shops');
  assert.deepEqual(del.body.filter.filter, saved.body.filter.filter);
  assert.deepEqual((await call('GET', '/api/filters')).body.filters.map((x) => x.name), ['October']);

  // Undo is saving it again.
  const back = await call('POST', '/api/filters', { name: del.body.filter.name, filter: del.body.filter.filter });
  assert.equal(back.status, 200);
  assert.deepEqual((await call('GET', '/api/filters')).body.filters.map((x) => x.name), ['October', 'Big shops']);

  assert.equal((await call('DELETE', `/api/filters/${saved.body.filter.id}`)).status, 404, 'already gone');
  for (const id of ['0', 'abc', '1.5', '-1', '99999999999']) {
    assert.equal((await call('DELETE', `/api/filters/${id}`)).status, 400, id);
  }
  db.prepare('DELETE FROM saved_filters').run();
});

test('saved filters: names are 1 to 60 characters and not taken', async () => {
  const bad = async (body, re) => {
    const r = await call('POST', '/api/filters', body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.match(r.body.error, re);
  };
  const filter = { q: 'ACME' };
  await bad({ filter }, /needs a name/);
  await bad({ name: '   ', filter }, /needs a name/);
  await bad({ name: 42, filter }, /needs a name/);
  await bad({ name: 'x'.repeat(61), filter }, /at most 60/);
  assert.equal((await call('POST', '/api/filters', { name: 'x'.repeat(60), filter })).status, 200);
  await bad({ name: 'X'.repeat(60), filter }, /already a saved filter/);
  db.prepare('DELETE FROM saved_filters').run();
});

test('saved filters: only known keys, each value checked', async () => {
  const bad = async (filter, re) => {
    const r = await call('POST', '/api/filters', { name: 'Test', filter });
    assert.equal(r.status, 400, JSON.stringify(filter));
    assert.match(r.body.error, re, JSON.stringify(filter));
  };
  await bad(undefined, /object of filter values/);
  await bad(['q'], /object of filter values/);
  await bad('q=ACME', /object of filter values/);
  await bad({}, /at least one filter/);
  await bad({ merchant: 'ACME' }, /Unknown filter field "merchant"/);
  await bad({ q: '' }, /Search text/);
  await bad({ q: 'x'.repeat(101) }, /Search text/);
  await bad({ q: 5 }, /Search text/);
  await bad({ account_id: '3' }, /whole-number id/);
  await bad({ account_id: 1.5 }, /whole-number id/);
  await bad({ account_id: 0 }, /whole-number id/);
  await bad({ category: 'FOOD; DROP TABLE' }, /category key/);
  await bad({ kind: 'toString' }, /A kind is one of/);
  await bad({ kind: 'constructor' }, /A kind is one of/);
  await bad({ currency: 'usd' }, /three-letter code/);
  await bad({ month: '2026-13' }, /YYYY-MM/);
  await bad({ from: '2026-02-30' }, /real date/);
  await bad({ to: '2026-13-01' }, /real date/);
  await bad({ min: -1 }, /smallest amount/);
  await bad({ max: '50' }, /largest amount/);
  await bad({ min: Infinity }, /smallest amount/);
  await bad({ month: '2026-10', from: '2026-10-01' }, /month or a date range/);
  await bad({ from: '2026-11-01', to: '2026-10-01' }, /starts after it ends/);
  await bad({ min: 100, max: 50 }, /smallest amount is more/);
  // A null is a value too, and not one the list reads.
  await bad({ q: null }, /Search text/);
  assert.equal((await call('GET', '/api/filters')).body.filters.length, 0, 'nothing refused was kept');
});

test('saved filters: __proto__ and constructor are refused, in the body and in the filter', async () => {
  const sends = [
    '{"name":"Sneaky","filter":{"q":"ACME"},"__proto__":{"admin":true}}',
    '{"name":"Sneaky","filter":{"q":"ACME"},"constructor":{"prototype":{"admin":true}}}',
    '{"name":"Sneaky","filter":{"q":"ACME","__proto__":{"admin":true}}}',
    '{"name":"Sneaky","filter":{"q":"ACME","constructor":"x"}}',
    '{"name":"Sneaky","filter":{"__proto__":"x"}}',
  ];
  for (const raw of sends) {
    const r = await call('POST', '/api/filters', raw, { raw: true });
    assert.equal(r.status, 400, raw);
    assert.match(r.body.error, /Unknown (saved filter|filter) field "(__proto__|constructor)"/, raw);
  }
  assert.equal(({}).admin, undefined, 'no prototype was touched');
  assert.equal((await call('GET', '/api/filters')).body.filters.length, 0);
  // Not an object at all.
  assert.equal((await call('POST', '/api/filters', '[1,2]', { raw: true })).status, 400);
});

test('rules: an edit replaces conditions and actions in place, and a refused edit leaves the rule as it was', async () => {
  const made = await call('POST', '/api/rules', { match_type: 'merchant', pattern: 'acme grocer', label: 'ACME Grocer', category: 'GENERAL_MERCHANDISE' });
  assert.equal(made.status, 200);
  const id = made.body.rule.id;
  const edited = await call('PUT', `/api/rules/${id}`, { category: 'FOOD_AND_DRINK', amount_min: 100, direction: 'out' });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  const rule = edited.body.rule;
  assert.equal(rule.id, id, 'edited in place: same id, same place in the order rules run');
  assert.equal(rule.pattern, 'acme grocer', 'what it matches stays');
  assert.equal(rule.category, 'FOOD_AND_DRINK');
  assert.equal(rule.amount_min, 100);
  assert.equal(rule.direction, 'out');
  assert.equal(rule.label, 'ACME Grocer');

  const refused = await call('PUT', `/api/rules/${rule.id}`, { amount_min: 500, amount_max: 10 });
  assert.equal(refused.status, 400);
  const after = (await call('GET', '/api/rules')).body.rules;
  assert.equal(after.length, 1);
  assert.equal(after[0].id, rule.id);
  assert.equal(after[0].amount_min, 100, 'the old rule is untouched');

  assert.equal((await call('PUT', `/api/rules/${rule.id}`, { pattern: 'everything' })).status, 400, 'the pattern is not editable');
  assert.equal((await call('PUT', `/api/rules/${rule.id}`, '{"__proto__":{"x":1}}', { raw: true })).status, 400);
  assert.equal((await call('PUT', '/api/rules/99999', { category: 'OTHER' })).status, 404);
  assert.equal((await call('PUT', '/api/rules/abc', { category: 'OTHER' })).status, 400);
  await call('DELETE', `/api/rules/${rule.id}`);
});

test(`saved filters: at most ${MAX_FILTERS}`, async () => {
  for (let i = 1; i <= MAX_FILTERS; i++) {
    const r = await call('POST', '/api/filters', { name: `Filter ${i}`, filter: { min: i } });
    assert.equal(r.status, 200, `filter ${i}`);
  }
  const over = await call('POST', '/api/filters', { name: 'One too many', filter: { min: 1 } });
  assert.equal(over.status, 400);
  assert.match(over.body.error, /at most 50 saved filters/);
  assert.equal((await call('GET', '/api/filters')).body.filters.length, MAX_FILTERS);
  // Deleting one makes room again.
  const first = (await call('GET', '/api/filters')).body.filters[0];
  await call('DELETE', `/api/filters/${first.id}`);
  assert.equal((await call('POST', '/api/filters', { name: 'One too many', filter: { min: 1 } })).status, 200);
  db.prepare('DELETE FROM saved_filters').run();
});
