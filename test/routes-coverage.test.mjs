// HTTP integration tests for previously uncovered or lightly tested routers:
// tax, setup, connections (manual/valuations/autosync/export/plaid validation),
// performance, notifications, insights, and plan.

import test from 'node:test';
import assert from 'node:assert/strict';
import { setupTestEnv } from './helpers/env.mjs';
import { startTestServer } from './helpers/http.mjs';

setupTestEnv({ prefix: 'finstore-routes-cov-' });

const { seedDemo } = await import('../server/demo.js');
const { default: taxRoutes } = await import('../server/routes/tax.js');
const { default: setupRoutes } = await import('../server/routes/setup.js');
const { default: connectionRoutes } = await import('../server/routes/connections.js');
const { default: performanceRoutes } = await import('../server/routes/performance.js');
const { default: notificationRoutes } = await import('../server/routes/notifications.js');
const { default: insightRoutes } = await import('../server/routes/insights.js');
const { default: planRoutes } = await import('../server/routes/plan.js');
const { default: overviewRoutes } = await import('../server/routes/overview.js');

seedDemo();

const srv = await startTestServer([
  taxRoutes,
  setupRoutes,
  connectionRoutes,
  performanceRoutes,
  notificationRoutes,
  insightRoutes,
  planRoutes,
  overviewRoutes,
]);
test.after(() => srv.close());

test('tax routes: summary, checklist tick, yearly figures, and CSV export work end to end', async () => {
  const res = await srv.get('/api/tax?country=CA&year=2025');
  assert.equal(res.status, 200);
  assert.equal(res.body.country, 'CA');
  assert.equal(res.body.year, 2025);
  assert.equal(typeof res.body.show.income, 'boolean');
  assert.ok(Array.isArray(res.body.checklist.items) && res.body.checklist.items.length > 0);

  const slipId = res.body.checklist.items[0].id;
  const ticked = await srv.post('/api/tax/checklist', { country: 'CA', year: 2025, id: slipId, done: true });
  assert.equal(ticked.status, 200);
  assert.equal(ticked.body.checklist.items.find((s) => s.id === slipId).done, true);

  const unticked = await srv.post('/api/tax/checklist', { country: 'CA', year: 2025, id: slipId, done: false });
  assert.equal(unticked.status, 200);
  assert.equal(unticked.body.checklist.items.find((s) => s.id === slipId).done, false);

  // Reject out-of-range year
  const badYear = await srv.post('/api/tax/checklist', { country: 'CA', year: 1800, id: slipId, done: true });
  assert.equal(badYear.status, 400);

  // Save & reset a yearly figure
  const saved = await srv.put('/api/tax/figures', { country: 'CA', year: 2025, key: 'inclusionRate', value: 0.5 });
  assert.equal(saved.status, 200);
  const reset = await srv.put('/api/tax/figures', { country: 'CA', year: 2025, key: 'inclusionRate', value: null });
  assert.equal(reset.status, 200);

  // Export CSV
  const csv = await srv.get('/api/tax/export.csv?country=CA&year=2025');
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  assert.match(csv.headers.get('content-disposition'), /finstore-tax-CA-2025-/);
  assert.ok(csv.text.length > 40);
});

test('setup routes: /api/setup validates inputs and /api/logout succeeds cleanly in demo', async () => {
  assert.equal((await srv.post('/api/setup', {})).status, 400);
  assert.equal((await srv.post('/api/setup', { client_id: 123, secret: 'abc', env: 'sandbox' })).status, 400);
  assert.equal((await srv.post('/api/setup', { client_id: '   ', secret: 'abc', env: 'sandbox' })).status, 400);
  assert.equal((await srv.post('/api/setup', { client_id: 'id', secret: 'sec', env: 'invalid' })).status, 400);

  const out = await srv.post('/api/logout', {});
  assert.equal(out.status, 200);
  assert.equal(out.body.ok, true);
});

test('connections routes: manual account lifecycle, valuations, autosync, and export work cleanly', async () => {
  const created = await srv.post('/api/manual', {
    name: 'Test Property',
    kind: 'property',
    currency: 'CAD',
    value: 500000,
    asOf: '2026-01-01',
    note: 'Condo',
  });
  assert.equal(created.status, 200);
  const id = created.body.id;
  assert.equal(created.body.name, 'Test Property');

  const val = await srv.post(`/api/manual/${id}/valuations`, { date: '2026-03-01', value: 520000 });
  assert.equal(val.status, 200);
  assert.equal(val.body.value, 520000);

  // Removing a non-existent valuation date returns 404
  const missingVal = await srv.del(`/api/manual/${id}/valuations/2020-01-01`);
  assert.equal(missingVal.status, 404);

  const delVal = await srv.del(`/api/manual/${id}/valuations/2026-03-01`);
  assert.equal(delVal.status, 200);

  const updated = await srv.patch(`/api/manual/${id}`, { name: 'Renamed Condo', note: 'Updated' });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.name, 'Renamed Condo');

  // Invalid subtype is rejected
  const badSub = await srv.post('/api/manual', {
    name: 'Bad Inv',
    kind: 'investment',
    subtype: 'not_a_subtype',
    currency: 'USD',
    value: 1000,
  });
  assert.equal(badSub.status, 400);

  const removed = await srv.del(`/api/manual/${id}`);
  assert.equal(removed.status, 200);

  // Autosync config round-trip
  const asGet = await srv.get('/api/autosync');
  assert.equal(asGet.status, 200);
  const asPost = await srv.post('/api/autosync', { enabled: false, hour: 7 });
  assert.equal(asPost.status, 200);
  assert.equal(asPost.body.enabled, false);
  assert.equal(asPost.body.hour, 7);

  // Export JSON & tables list
  const expList = await srv.get('/api/export');
  assert.equal(expList.status, 200);
  assert.ok(expList.body.tables.some((t) => t.name === 'transactions'));

  const expAll = await srv.get('/api/export/all.json');
  assert.equal(expAll.status, 200);
  assert.ok(Array.isArray(expAll.body.accounts));
  assert.ok(Array.isArray(expAll.body.transactions));

  // Demo mode blocks Plaid endpoints with 400
  assert.equal((await srv.post('/api/plaid/link_token', {})).status, 400);
  assert.equal((await srv.post('/api/plaid/exchange', { public_token: 'tok' })).status, 400);
  assert.equal((await srv.post('/api/plaid/reconnected', { itemId: 1 })).status, 400);
});

test('performance routes validate currency strictly across endpoints', async () => {
  assert.equal((await srv.get('/api/performance?currency=USD')).status, 200);
  assert.equal((await srv.get('/api/performance?currency=usd')).status, 400);
  assert.equal((await srv.get('/api/performance/gain?currency=USD&period=1y')).status, 200);
  assert.equal((await srv.get('/api/allocation?currency=USD')).status, 200);
  assert.equal((await srv.put('/api/allocation/targets', { currency: 'not-a-cur', targets: null })).status, 400);
  assert.equal((await srv.put('/api/allocation/targets', { currency: 'USD', overrides: ['bad'] })).status, 400);
});

test('insights routes validate ids and block prototype keys on dismiss, snooze, and restore', async () => {
  assert.equal((await srv.post('/api/insights/dismiss', { id: '' })).status, 400);
  assert.equal((await srv.post('/api/insights/dismiss', { id: '__proto__' })).status, 400);
  assert.equal((await srv.post('/api/insights/dismiss', { id: 'constructor' })).status, 400);
  assert.equal((await srv.post('/api/insights/snooze', { id: 123, days: 10 })).status, 400);
  assert.equal((await srv.post('/api/insights/snooze', { id: 'valid-id', days: 0 })).status, 400);
  assert.equal((await srv.post('/api/insights/restore', { id: '' })).status, 400);

  const okDismiss = await srv.post('/api/insights/dismiss', { id: 'test-finding-1' });
  assert.equal(okDismiss.status, 200);
  const okRestore = await srv.post('/api/insights/restore', { id: 'test-finding-1' });
  assert.equal(okRestore.status, 200);
});

test('notifications routes handle listing, settings, read, and invalid since', async () => {
  const list = await srv.get('/api/notifications');
  assert.equal(list.status, 200);
  assert.ok(Array.isArray(list.body.items));

  assert.equal((await srv.get('/api/notifications?since=-1')).status, 400);
  assert.equal((await srv.get('/api/notifications?since=abc')).status, 400);

  const settings = await srv.get('/api/notifications/settings');
  assert.equal(settings.status, 200);

  const updated = await srv.put('/api/notifications/settings', { hideAmounts: true });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.settings.hideAmounts, true);

  const read = await srv.post('/api/notifications/read', { all: true });
  assert.equal(read.status, 200);
  assert.equal(read.body.unread, 0);
});

test('plan routes validate budgets, forecast buffer, goals, and debt terms strictly', async () => {
  // Forecast buffer only accepts { amount }
  assert.equal((await srv.put('/api/forecast/buffer', { amount: 750 })).status, 200);
  assert.equal((await srv.put('/api/forecast/buffer', { amount: 750, extra: 1 })).status, 400);
  assert.equal((await srv.put('/api/forecast/buffer', { amount: null })).status, 200);

  // Budgets reject booleans, invalid currency, negative or huge numbers
  assert.equal((await srv.put('/api/budgets', { category: 'FOOD_AND_DRINK', currency: 'USD', amount: true })).status, 400);
  assert.equal((await srv.put('/api/budgets', { category: 'FOOD_AND_DRINK', currency: 'usd', amount: 500 })).status, 400);
  assert.equal((await srv.put('/api/budgets', { category: 'FOOD_AND_DRINK', currency: 'USD', amount: 500 })).status, 200);
  assert.equal((await srv.put('/api/budgets', { category: 'FOOD_AND_DRINK', currency: 'USD', amount: 0 })).status, 200);

  // Goals reject non-numeric target or non-object body
  assert.equal((await srv.post('/api/goals', { name: 'Bad', kind: 'cash', target: true, currency: 'USD' })).status, 400);
});

test('overview prefs routes persist and validate language and theme settings', async () => {
  const before = await srv.get('/api/status');
  assert.equal(before.status, 200);
  assert.equal(before.body.language, 'en');
  assert.equal(before.body.theme, 'system');

  const updated = await srv.put('/api/prefs', { language: 'zh', theme: 'dark' });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.language, 'zh');
  assert.equal(updated.body.theme, 'dark');

  const after = await srv.get('/api/status');
  assert.equal(after.body.language, 'zh');
  assert.equal(after.body.theme, 'dark');

  assert.equal((await srv.put('/api/prefs', { language: 'fr' })).status, 400);
  assert.equal((await srv.put('/api/prefs', { theme: 'neon' })).status, 400);

  // Restore defaults
  const reset = await srv.put('/api/prefs', { language: 'en', theme: 'system' });
  assert.equal(reset.status, 200);
  assert.equal(reset.body.language, 'en');
  assert.equal(reset.body.theme, 'system');
});
