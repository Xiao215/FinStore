import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-cleanup-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const { seedDemo } = await import('../server/demo.js');
const db = (await import('../server/db.js')).default;
const { categoryFor } = await import('../server/notify.js');
const investmentsRouter = (await import('../server/routes/investments.js')).default;
const setupRouter = (await import('../server/routes/setup.js')).default;

seedDemo();

function listen(router) {
  const app = express();
  app.use(express.json());
  app.use(router);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  const server = http.createServer(app);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    const req = async (method, urlPath, body) => {
      const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
        method,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    resolve({ req, close: () => new Promise((r) => server.close(r)) });
  }));
}

test('debt_overdue maps to the debt notification category', () => {
  assert.equal(categoryFor('debt_overdue'), 'debt');
});

test('GET /api/investments excludes closed and out-of-net-worth accounts', async () => {
  const srv = await listen(investmentsRouter);
  let targetId = null;
  try {
    const before = await srv.req('GET', '/api/investments');
    assert.equal(before.status, 200);
    const target = before.body.accounts.find((a) => a.currency === 'USD' && a.holdingsCount > 0);
    assert.ok(target);
    targetId = target.id;

    const beforeUsd = before.body.totals.find((t) => t.currency === 'USD').value;

    db.prepare('UPDATE accounts SET include_in_net_worth = 0 WHERE id = ?').run(targetId);
    const excluded = await srv.req('GET', '/api/investments');
    assert.equal(excluded.body.accounts.some((a) => a.id === targetId), false);
    assert.equal(excluded.body.rows.some((h) => h.account_id === targetId), false);
    assert.ok(excluded.body.totals.find((t) => t.currency === 'USD').value < beforeUsd);

    db.prepare("UPDATE accounts SET include_in_net_worth = 1, closed_at = '2026-01-15' WHERE id = ?").run(targetId);
    const closed = await srv.req('GET', '/api/investments');
    assert.equal(closed.body.accounts.some((a) => a.id === targetId), false);
    assert.equal(closed.body.rows.some((h) => h.account_id === targetId), false);
  } finally {
    if (targetId != null) db.prepare('UPDATE accounts SET include_in_net_worth = 1, closed_at = NULL WHERE id = ?').run(targetId);
    await srv.close();
  }
});

test('POST /api/setup with empty body returns 400 instead of 500', async () => {
  const srv = await listen(setupRouter);
  try {
    const r = await srv.req('POST', '/api/setup');
    assert.equal(r.status, 400);
  } finally {
    await srv.close();
  }
});
