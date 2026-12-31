// Unit tests for web/src/api.js: money formatters, amount parsing,
// category helpers, transaction pagination deduplication, and stale-request guards.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseAmount,
  fmtMoney,
  fmtMoneyExact,
  fmtCompact,
  addingUp,
  currencySymbol,
  currencyDigits,
  setCategories,
  catLabel,
  catPath,
  fetchTransactions,
  makeTxLoader,
} from '../web/src/api.js';
import { applyLang } from '../web/src/locale.js';

test('parseAmount accepts clean numbers, symbols, and commas, and rejects typos', () => {
  assert.equal(parseAmount('42'), 42);
  assert.equal(parseAmount('$1,234.50'), 1234.5);
  assert.equal(parseAmount('C$ 99.95'), 99.95);
  assert.equal(parseAmount('.5'), 0.5);
  assert.ok(Number.isNaN(parseAmount('12abc')));
  assert.ok(Number.isNaN(parseAmount('1,2')));
  assert.ok(Number.isNaN(parseAmount('12.345')));
  assert.ok(Number.isNaN(parseAmount('')));
  assert.ok(Number.isNaN(parseAmount(null)));
});

test('fmtMoney drops cents at 1,000+, avoids negative zero, and uses house symbols', () => {
  assert.equal(fmtMoney(999.49, 'USD'), '$999.49');
  assert.equal(fmtMoney(999.996, 'USD'), '$1,000');
  assert.equal(fmtMoney(12480.37, 'USD'), '$12,480');
  assert.equal(fmtMoney(-45.5, 'CAD'), '−C$45.50');
  assert.equal(fmtMoney(-0.001, 'USD'), '$0.00');
  assert.equal(fmtMoney(5000, 'JPY'), '¥5,000');
  assert.equal(fmtMoney(null, 'USD'), '—');
  assert.equal(fmtMoney('', 'USD'), '—');
  assert.equal(fmtMoneyExact(12480.37, 'USD'), '$12,480.37');
  assert.equal(currencySymbol('CAD'), 'C$');
  assert.equal(currencySymbol('USD'), '$');
  assert.equal(currencyDigits('JPY'), 0);
  assert.equal(currencyDigits('USD'), 2);
});

test('fmtCompact formats millions, thousands, and sub-thousand numbers cleanly', () => {
  assert.equal(fmtCompact(2_450_000, 'USD'), '$2.5M');
  assert.equal(fmtCompact(15_400, 'CAD'), 'C$15k');
  assert.equal(fmtCompact(-2_500, 'USD'), '−$2.5k');
  assert.equal(fmtCompact(420, 'USD'), '$420');
  assert.equal(fmtCompact(42.5, 'USD'), '$42.50');
  assert.equal(fmtCompact(12_000, 'CHF'), 'CHF\u00a012k');
  assert.equal(fmtCompact(undefined, 'USD'), '—');
});

test('addingUp keeps whole dollars when rounded parts add up and switches to cents otherwise', () => {
  const whole = addingUp(3000, [1000, 2000], 'USD');
  assert.equal(whole(1000), '$1,000');

  // 1000.40 + 1000.40 = 2000.80 -> rounds to 1000 + 1000 != 2001, so exact cents are required.
  const exact = addingUp(2000.8, [1000.4, 1000.4], 'USD');
  assert.equal(exact(1000.4), '$1,000.40');
  assert.equal(exact(2000.8), '$2,000.80');
});

test('catLabel and catPath format registered categories, subcategories, and unknown fallbacks', () => {
  setCategories([
    {
      key: 'FOOD_AND_DRINK',
      label: 'Food & drink',
      subcategories: [{ key: 'FOOD_AND_DRINK_COFFEE', label: 'Coffee' }],
    },
  ]);
  assert.equal(catLabel('FOOD_AND_DRINK'), 'Food & drink');
  assert.equal(catLabel('FOOD_AND_DRINK_COFFEE'), 'Coffee');
  assert.equal(catPath('FOOD_AND_DRINK_COFFEE'), 'Food & drink › Coffee');
  assert.equal(catPath('FOOD_AND_DRINK'), 'Food & drink');
  assert.equal(catLabel('CUSTOM_KEY'), 'Custom key');
  assert.equal(catLabel(null), 'Other');

  applyLang('zh');
  try {
    assert.equal(catLabel('FOOD_AND_DRINK'), '餐饮');
    assert.equal(catLabel('RENT_AND_UTILITIES'), '房租与水电');
    assert.equal(catLabel(null), '其他');
  } finally {
    applyLang('en');
  }
});

test('fetchTransactions paginates and deduplicates overlapping rows across pages', async () => {
  const prevFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(url);
    const params = new URL(url, 'http://localhost').searchParams;
    const offset = Number(params.get('offset'));
    const body = offset === 0
      ? { total: 3, rows: [{ id: 't1' }, { id: 't2' }] }
      : { total: 3, rows: [{ id: 't2' }, { id: 't3' }] };
    return { ok: true, status: 200, json: async () => body };
  };
  try {
    const out = await fetchTransactions({ currency: 'USD' }, 3);
    assert.deepEqual(out.rows.map((r) => r.id), ['t1', 't2', 't3']);
    assert.equal(calls.length, 2);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('makeTxLoader ignores stale out-of-order responses when caching for pagination', async () => {
  const prevFetch = globalThis.fetch;
  let resolveSlow;
  let callIndex = 0;
  globalThis.fetch = async (url) => {
    callIndex += 1;
    const params = new URL(url, 'http://localhost').searchParams;
    const q = params.get('q');
    if (q === 'slow') {
      await new Promise((r) => { resolveSlow = r; });
      return { ok: true, status: 200, json: async () => ({ total: 10, rows: [{ id: 'slow-1' }] }) };
    }
    const offset = Number(params.get('offset'));
    const rows = offset === 0 ? [{ id: 'fast-1' }] : [{ id: 'fast-2' }];
    return { ok: true, status: 200, json: async () => ({ total: 2, rows }) };
  };
  try {
    const load = makeTxLoader();
    const pSlow = load({ q: 'slow' }, 1, 0);
    const fast1 = await load({ q: 'fast' }, 1, 0);
    assert.deepEqual(fast1.rows.map((r) => r.id), ['fast-1']);

    // Resolve the older slow request AFTER fast1 already landed.
    resolveSlow();
    await pSlow;

    // Expanding fast to count=2 must append onto fast1 (offset=1), not reset because of slow.
    const fast2 = await load({ q: 'fast' }, 2, 0);
    assert.deepEqual(fast2.rows.map((r) => r.id), ['fast-1', 'fast-2']);
    assert.equal(callIndex, 3);
  } finally {
    globalThis.fetch = prevFetch;
  }
});
