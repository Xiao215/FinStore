// The hosted server end to end: the app answers only on its Unix socket (with
// the headers tailscale serve sends there: Host localhost, the browser's Host
// in X-Forwarded-Host, measured on the Pi), and
// the loopback TCP port answers health and nothing else, whatever headers a
// local process forges. Starts the real server (demo data, temp directory).
//
//   npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-hosted-'));
const sock = path.join(dir, 'app.sock');

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

const request = (opts) => new Promise((resolve, reject) => {
  const req = http.request({ method: 'GET', ...opts }, (res) => {
    let body = '';
    res.on('data', (c) => { body += c; });
    res.on('end', () => resolve({ status: res.statusCode, body }));
  });
  req.on('error', reject);
  req.end();
});

const PUBLIC = 'pi.example.ts.net:4701';
let server, port;

test.before(async () => {
  port = await freePort();
  server = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      FINSTORE_HOSTED: '1',
      FINSTORE_PUBLIC_URL: `https://${PUBLIC}`,
      FINSTORE_ALLOWED_LOGINS: 'me@example.com',
      FINSTORE_SOCKET: sock,
      FINSTORE_API_PORT: String(port),
      FINSTORE_DB_DIR: dir,
      FINSTORE_KEYS_FILE: path.join(dir, 'keys.env'),
      FINSTORE_WEB_DIST: path.join(dir, 'no-web'),
      PLAID_CLIENT_ID: '',
      PLAID_SECRET: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start:\n${out}`)), 15000);
    const look = (c) => { out += c; if (out.includes('answers health')) { clearTimeout(timer); resolve(); } };
    server.stdout.on('data', look);
    server.stderr.on('data', look);
    server.on('exit', (code) => reject(new Error(`server exited ${code}:\n${out}`)));
  });
});

test.after(async () => {
  if (server && server.exitCode === null) {
    const exited = new Promise((r) => server.once('exit', r));
    server.kill();
    await exited;
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('hosted: the socket serves the app to an allowed tailnet login, and only to it', async () => {
  const mode = fs.statSync(sock).mode & 0o777;
  assert.equal(mode & 0o077, 0, `socket is owner-only (mode ${mode.toString(8)})`);
  const me = await request({ socketPath: sock, path: '/api/status', headers: { host: 'localhost', 'x-forwarded-host': PUBLIC, 'tailscale-user-login': 'me@example.com' } });
  assert.equal(me.status, 200);
  const nobody = await request({ socketPath: sock, path: '/api/status', headers: { host: 'localhost', 'x-forwarded-host': PUBLIC } });
  assert.equal(nobody.status, 403);
  // Health through tailscale serve is not exempt.
  const health = await request({ socketPath: sock, path: '/api/health', headers: { host: 'localhost', 'x-forwarded-host': PUBLIC } });
  assert.equal(health.status, 403);
});

test('hosted: the loopback port answers health and nothing else, forged login or not', async () => {
  const forged = { 'tailscale-user-login': 'me@example.com' };
  const health = await request({ host: '127.0.0.1', port, path: '/api/health' });
  assert.equal(health.status, 200);
  assert.equal(JSON.parse(health.body).ok, true);
  for (const [p, host] of [
    ['/api/status', `127.0.0.1:${port}`],
    ['/api/status', PUBLIC],
    ['/api/transactions', PUBLIC],
    ['/', PUBLIC],
    ['/api/health/../status', `127.0.0.1:${port}`],
    ['/api/ai/mcp/../agent', `127.0.0.1:${port}`],
    ['/api/ai/mcp/%2e%2e%2fagent', `127.0.0.1:${port}`],
  ]) {
    const r = await request({ host: '127.0.0.1', port, path: p, headers: { host, ...forged } });
    assert.equal(r.status, 404, `${p} via loopback`);
  }
});
