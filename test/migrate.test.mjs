// Opening an older database: a copy is taken first, the numbered migrations
// run in order, and a file from a NEWER FinStore is refused rather than
// half-understood. Runs against a scratch sandbox-mode file; no network.
//
//   npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';

const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-migrate-'));
const env = {
  ...process.env,
  FINSTORE_DB_DIR: dir,
  FINSTORE_KEYS_FILE: path.join(dir, 'keys.env'),
  PLAID_CLIENT_ID: 'test-client',
  PLAID_SECRET: 'test-secret',
  PLAID_ENV: 'sandbox',
};
Object.assign(process.env, env);
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const openDb = `await import(${JSON.stringify(path.join(root, 'server/db.js'))});`;
const file = path.join(dir, 'finstore-sandbox.db');

// A current-schema file made by another process, then wound back to look like
// one written before migration 2.
execFileSync(process.execPath, ['--input-type=module', '-e', openDb], { env });
{
  const conn = new Database(file);
  conn.prepare(`INSERT INTO items (plaid_item_id, access_token, institution_name, status)
    VALUES ('old-1', 'access-1', 'Old Bank', 'error: getaddrinfo ENOTFOUND production.plaid.com')`).run();
  conn.prepare(`INSERT INTO items (plaid_item_id, access_token, institution_name, status) VALUES ('old-2', 'access-2', 'Fine Bank', 'ok')`).run();
  conn.pragma('user_version = 1');
  conn.close();
}

const { default: db, MIGRATIONS } = await import('../server/db.js');

test('an older file is copied, then migrated to the current version', () => {
  assert.equal(db.pragma('user_version', { simple: true }), MIGRATIONS.length);
  const backups = fs.readdirSync(path.join(dir, 'backups')).filter((n) => /^finstore-sandbox-\d{8}-\d{6}-migrate\.db$/.test(n));
  assert.equal(backups.length, 1, 'one pre-migration copy');
  const copy = new Database(path.join(dir, 'backups', backups[0]), { readonly: true });
  assert.equal(copy.pragma('user_version', { simple: true }), 1, 'the copy is the file as it was');
  copy.close();
});

test('migration 2 turns the old "error: …" status into a retry with the reason kept', () => {
  const old = db.prepare(`SELECT status, status_detail FROM items WHERE plaid_item_id = 'old-1'`).get();
  assert.equal(old.status, 'retrying');
  assert.match(old.status_detail, /ENOTFOUND/);
  assert.equal(db.prepare(`SELECT status FROM items WHERE plaid_item_id = 'old-2'`).get().status, 'ok');
});

test('a file from a newer FinStore is refused, not opened', () => {
  const newer = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-newer-'));
  try {
    const conn = new Database(path.join(newer, 'finstore-sandbox.db'));
    conn.pragma(`user_version = ${MIGRATIONS.length + 1}`);
    conn.close();
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', openDb], { env: { ...env, FINSTORE_DB_DIR: newer }, encoding: 'utf8' });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /newer FinStore/);
  } finally {
    fs.rmSync(newer, { recursive: true, force: true });
  }
});
