// Unit tests for web/src/routes.js: route resolution, legacy redirects,
// and bidirectional URL serialization.

import test from 'node:test';
import assert from 'node:assert/strict';
import { PAGE_NAMES, PLAN_TABS, resolveRoute, toUrl, fromUrl } from '../web/src/routes.js';

test('resolveRoute accepts every current page name and string shorthand', () => {
  for (const page of PAGE_NAMES) {
    assert.deepEqual(resolveRoute(page), { page, params: {} });
    assert.deepEqual(resolveRoute({ page, params: { currency: 'CAD' } }), { page, params: { currency: 'CAD' } });
  }
  assert.deepEqual(PLAN_TABS, ['goals', 'room', 'tax']);
});

test('resolveRoute rejects unknown pages, nullish targets, and prototype keys', () => {
  assert.equal(resolveRoute(null), null);
  assert.equal(resolveRoute(undefined), null);
  assert.equal(resolveRoute(''), null);
  assert.equal(resolveRoute('Nonexistent'), null);
  assert.equal(resolveRoute('constructor'), null);
  assert.equal(resolveRoute('__proto__'), null);
  assert.equal(resolveRoute({ page: 'toString' }), null);
});

test('resolveRoute maps every legacy page and tab to its modern destination', () => {
  assert.deepEqual(resolveRoute('Overview'), { page: 'Home', params: {} });
  assert.deepEqual(resolveRoute('Insights'), { page: 'Home', params: { findings: true } });
  assert.deepEqual(resolveRoute('Spending'), { page: 'Month', params: {} });
  assert.deepEqual(resolveRoute('Trends'), { page: 'Wealth', params: { tab: 'networth' } });
  assert.deepEqual(resolveRoute('Investments'), { page: 'Wealth', params: { tab: 'investments' } });
  assert.deepEqual(resolveRoute('Connections'), { page: 'Accounts', params: { tab: 'sources' } });
  assert.deepEqual(resolveRoute('Settings'), { page: 'Accounts', params: { tab: 'data' } });
  assert.deepEqual(resolveRoute('Goals'), { page: 'Plan', params: {} });
  assert.deepEqual(resolveRoute({ page: 'Plan', params: { tab: 'debt', currency: 'USD' } }), {
    page: 'Wealth',
    params: { currency: 'USD', tab: 'debt' },
  });
  assert.deepEqual(resolveRoute({ page: 'Plan', params: { tab: 'budgets', month: '2026-04' } }), {
    page: 'Month',
    params: { month: '2026-04', focus: 'budgets' },
  });
  assert.deepEqual(resolveRoute({ page: 'Plan', params: { tab: 'room' } }), {
    page: 'Plan',
    params: { tab: 'room' },
  });
  assert.deepEqual(resolveRoute({ page: 'Wealth', params: { tab: 'tax', country: 'CA' } }), {
    page: 'Plan',
    params: { country: 'CA', tab: 'tax' },
  });
  assert.deepEqual(resolveRoute({ page: 'Wealth', params: { tab: 'debt' } }), {
    page: 'Wealth',
    params: { tab: 'debt' },
  });
});

test('resolveRoute drops stale legacy tab while preserving other params', () => {
  assert.deepEqual(resolveRoute({ page: 'Spending', params: { tab: 'old', month: '2026-05' } }), {
    page: 'Month',
    params: { month: '2026-05' },
  });
});

test('toUrl serializes paths and filters nullish, false, empty, and object params', () => {
  assert.equal(toUrl({ page: 'Home' }), '/');
  assert.equal(toUrl({ page: 'Wealth', params: { tab: 'debt', extra: 250 } }), '/wealth?tab=debt&extra=250');
  assert.equal(
    toUrl({
      page: 'Home',
      params: { findings: true, hidden: false, blank: '', none: null, undef: undefined, nested: { a: 1 } },
    }),
    '/?findings=1',
  );
  assert.equal(toUrl({ page: 'Unknown' }), '/');
});

test('fromUrl parses modern paths, legacy paths, trailing slashes, and query params', () => {
  assert.deepEqual(fromUrl({ pathname: '/', search: '' }), { page: 'Home', params: {} });
  assert.deepEqual(fromUrl({ pathname: '/wealth/', search: '?tab=investments&currency=CAD' }), {
    page: 'Wealth',
    params: { tab: 'investments', currency: 'CAD' },
  });
  assert.deepEqual(fromUrl({ pathname: '/GOALS', search: '?currency=USD' }), {
    page: 'Goals',
    params: { currency: 'USD' },
  });
  assert.deepEqual(fromUrl({ pathname: '/does-not-exist', search: '' }), { page: 'Home', params: {} });
});
