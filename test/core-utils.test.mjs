// Unit tests for core server utilities: validate, http wrap, cashbuffer,
// accountseries, security host parsing, and config validation.

import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { setupTestEnv } from './helpers/env.mjs';
import { startTestServer } from './helpers/http.mjs';

setupTestEnv({ prefix: 'finstore-core-utils-' });

const {
  isPlainObject, hasKey, onlyKeys, isReservedKey,
  parsePositiveInt, strictNumber, parseCurrency, queryGuard,
} = await import('../server/validate.js');
const { wrap } = await import('../server/http.js');
const { badRequest, notFound } = await import('../server/errors.js');
const { DEFAULT_BUFFER, MAX_BUFFER, cashBuffer, setCashBuffer } = await import('../server/cashbuffer.js');
const { atOrBefore, accountMove } = await import('../server/accountseries.js');
const { allowedHost } = await import('../server/security.js');
const { checkConfig } = await import('../server/config.js');

test('validate helpers enforce strict types and reject prototype pollution keys', () => {
  assert.equal(isPlainObject({ a: 1 }), true);
  assert.equal(isPlainObject(null), false);
  assert.equal(isPlainObject([]), false);
  assert.equal(isPlainObject('str'), false);

  assert.equal(hasKey({ a: 1 }, 'a'), true);
  assert.equal(hasKey({ a: 1 }, 'constructor'), false);
  assert.equal(hasKey({ a: 1 }, '__proto__'), false);
  assert.equal(hasKey(null, 'a'), false);

  assert.equal(isReservedKey('__proto__'), true);
  assert.equal(isReservedKey('constructor'), true);
  assert.equal(isReservedKey('prototype'), true);
  assert.equal(isReservedKey('normal'), false);

  assert.deepEqual(onlyKeys({ a: 1 }, ['a', 'b'], 'test'), { a: 1 });
  assert.throws(() => onlyKeys([], ['a']), { status: 400 });
  assert.throws(() => onlyKeys({ c: 1 }, ['a'], 'profile'), /Unknown profile field "c"/);
});

test('parsePositiveInt and strictNumber reject coercible non-numbers', () => {
  assert.equal(parsePositiveInt(42), 42);
  assert.equal(parsePositiveInt('7'), 7);
  assert.equal(parsePositiveInt(' 12 '), 12);
  for (const bad of [0, -1, 1.5, '0', '-5', '12abc', '', null, undefined, true, [], {}]) {
    assert.throws(() => parsePositiveInt(bad, 'itemId'), { status: 400 });
  }

  assert.equal(strictNumber(0), 0);
  assert.equal(strictNumber(-12.5), -12.5);
  assert.equal(strictNumber('42.25'), 42.25);
  for (const bad of ['', '   ', true, false, null, undefined, [], [1], {}, NaN, Infinity, -Infinity, '12px']) {
    assert.ok(Number.isNaN(strictNumber(bad)), `expected NaN for ${JSON.stringify(bad)}`);
  }
});

test('parseCurrency and queryGuard validate currency and month formats', async () => {
  assert.equal(parseCurrency('CAD', () => 'USD'), 'CAD');
  assert.equal(parseCurrency('', () => 'USD'), 'USD');
  assert.equal(parseCurrency(undefined, () => 'USD'), 'USD');
  assert.throws(() => parseCurrency('cad', () => 'USD'), { status: 400 });
  assert.throws(() => parseCurrency(['USD'], () => 'USD'), { status: 400 });

  const router = express.Router();
  router.get('/api/ping', (req, res) => res.json({ q: req.query }));
  const srv = await startTestServer(router);
  try {
    assert.equal((await srv.get('/api/ping?month=2026-04&currency=USD')).status, 200);
    assert.equal((await srv.get('/api/ping?month=2026-13')).status, 400);
    assert.equal((await srv.get('/api/ping?month=2026-00')).status, 400);
    assert.equal((await srv.get('/api/ping?currency=usd')).status, 400);
    assert.equal((await srv.get('/api/ping?currency=USD&currency=CAD')).status, 400);
    assert.equal((await srv.get('/api/ping?a[b]=1')).status, 400);
  } finally {
    await srv.close();
  }
});

test('http wrap handles synchronous throws, async 4xx errors, and 500 Plaid errors', async () => {
  const router = express.Router();
  router.get('/api/sync-400', wrap(() => { throw badRequest('bad sync'); }));
  router.get('/api/async-404', wrap(async () => { throw notFound('missing'); }));
  router.get('/api/plaid-500', wrap(async () => {
    const err = new Error('generic');
    err.response = { data: { error_message: 'Plaid exploded' } };
    throw err;
  }));
  const origErr = console.error;
  console.error = () => {};
  const srv = await startTestServer(router);
  try {
    const r1 = await srv.get('/api/sync-400');
    assert.equal(r1.status, 400);
    assert.equal(r1.body.error, 'bad sync');

    const r2 = await srv.get('/api/async-404');
    assert.equal(r2.status, 404);
    assert.equal(r2.body.error, 'missing');

    const r3 = await srv.get('/api/plaid-500');
    assert.equal(r3.status, 500);
    assert.equal(r3.body.error, 'Plaid exploded');
  } finally {
    console.error = origErr;
    await srv.close();
  }
});

test('cashBuffer defaults, stores rounded values, validates bounds, and resets on null', () => {
  assert.deepEqual(cashBuffer(), { amount: DEFAULT_BUFFER, isDefault: true });
  assert.deepEqual(setCashBuffer(1250.567), { amount: 1250.57, isDefault: false });
  assert.deepEqual(setCashBuffer(0), { amount: 0, isDefault: false });
  assert.throws(() => setCashBuffer(-1), { status: 400 });
  assert.throws(() => setCashBuffer(MAX_BUFFER + 1), { status: 400 });
  assert.throws(() => setCashBuffer('500'), { status: 400 });
  assert.throws(() => setCashBuffer(NaN), { status: 400 });
  assert.deepEqual(setCashBuffer(null), { amount: DEFAULT_BUFFER, isDefault: true });
});

test('accountMove bounds external flows at the last snapshot date s1.date, not end', () => {
  const own = [
    { date: '2026-01-01', value: 10000, joined: 0, left: 0 },
    { date: '2026-01-20', value: 11200, joined: 0, left: 0 },
  ];
  const flows = [
    { date: '2026-01-10', amount: 1000 }, // before s1.date -> reflected in 11200
    { date: '2026-01-25', amount: 5000 }, // after s1.date -> NOT yet in balance snapshot!
  ];
  assert.equal(atOrBefore(own, '2026-01-15').date, '2026-01-01');
  assert.equal(atOrBefore(own, '2025-12-31'), null);

  const mv = accountMove(own, flows, '2026-01-01', '2026-01-31');
  assert.equal(mv.startValue, 10000);
  assert.equal(mv.endValue, 11200);
  assert.equal(mv.contributed, 1000);
  assert.equal(mv.market, 200); // 11200 - 10000 - 1000 = +200 (not -4800!)
});

test('allowedHost rejects userinfo spoofing and path/query suffixes', () => {
  const prevUrl = process.env.FINSTORE_PUBLIC_URL;
  process.env.FINSTORE_PUBLIC_URL = 'https://pi.ts.net:4701';
  try {
    assert.equal(allowedHost('localhost:4700'), true);
    assert.equal(allowedHost('127.0.0.1:4701'), true);
    assert.equal(allowedHost('pi.ts.net:4701'), true);
    assert.equal(allowedHost('evil@pi.ts.net:4701'), false);
    assert.equal(allowedHost('pi.ts.net:4701/evil'), false);
    assert.equal(allowedHost('pi.ts.net:4701?x=1'), false);
    assert.equal(allowedHost('pi.ts.net:4701#frag'), false);
    assert.equal(allowedHost('evil.example.com'), false);
  } finally {
    if (prevUrl === undefined) delete process.env.FINSTORE_PUBLIC_URL;
    else process.env.FINSTORE_PUBLIC_URL = prevUrl;
  }
});

test('checkConfig rejects invalid API_PORT and non-http(s) FINSTORE_PUBLIC_URL', () => {
  const prevPort = process.env.FINSTORE_API_PORT;
  const prevUrl = process.env.FINSTORE_PUBLIC_URL;
  try {
    process.env.FINSTORE_API_PORT = '99999';
    assert.throws(() => checkConfig(), /FINSTORE_API_PORT/);

    process.env.FINSTORE_API_PORT = '4700';
    process.env.FINSTORE_PUBLIC_URL = 'ftp://example.com';
    assert.throws(() => checkConfig(), /FINSTORE_PUBLIC_URL/);

    process.env.FINSTORE_PUBLIC_URL = 'https://example.com:4701';
    assert.doesNotThrow(() => checkConfig());
  } finally {
    if (prevPort === undefined) delete process.env.FINSTORE_API_PORT;
    else process.env.FINSTORE_API_PORT = prevPort;
    if (prevUrl === undefined) delete process.env.FINSTORE_PUBLIC_URL;
    else process.env.FINSTORE_PUBLIC_URL = prevUrl;
  }
});
