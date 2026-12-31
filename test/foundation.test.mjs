// The Phase 0 floor: keys file edits, the request guard, sync failure
// classification, backups, and how fresh the data is. A seeded demo database in
// a temp directory; no network; the real ledger never opened.
//
//   npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-foundation-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const C = await import('../server/config.js');
const S = await import('../server/security.js');
const B = await import('../server/backup.js');
const { classifySyncError, retryDelayMs, itemsDueForRetry } = await import('../server/sync.js');
const { freshness } = await import('../server/freshness.js');
const { seedDemo } = await import('../server/demo.js');
const dbMod = await import('../server/db.js');
const db = dbMod.default;
seedDemo();

// ---------- keys file ----------

test('writeKeys changes only the keys it is given and keeps the rest of the file', () => {
  const f = path.join(dir, 'k1.env');
  fs.writeFileSync(f, '# mine\nOTHER=1\nPLAID_SECRET=old\nexport PLAID_ENV=sandbox\n');
  C.writeKeys({ PLAID_SECRET: 'new', PLAID_ENV: 'production', PLAID_REDIRECT_URI: null }, f);
  const text = fs.readFileSync(f, 'utf8');
  assert.match(text, /^# mine$/m);
  assert.match(text, /^OTHER=1$/m);
  assert.match(text, /^PLAID_SECRET=new$/m);
  assert.match(text, /^PLAID_ENV=production$/m);
  assert.doesNotMatch(text, /old|sandbox|REDIRECT/);
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  C.removeKeys(C.PLAID_KEYS, f);
  assert.equal(fs.readFileSync(f, 'utf8'), '# mine\nOTHER=1\n');
});

test('a key value with a line break is refused, so it cannot add lines of its own', () => {
  const f = path.join(dir, 'k2.env');
  assert.throws(() => C.writeKeys({ PLAID_SECRET: 'x\nFINSTORE_HOSTED=0' }, f), /line break/);
  assert.equal(fs.existsSync(f), false);
});

test('writeKeys writes values that read back exactly', async () => {
  const dotenv = (await import('dotenv')).default;
  const f = path.join(dir, 'k3.env');
  const values = { A: 'plain-token_123', B: 'has #hash', C: '  padded ', D: 'x=y' };
  C.writeKeys(values, f);
  assert.deepEqual(dotenv.parse(fs.readFileSync(f)), values);
  assert.throws(() => C.writeKeys({ E: "it's" }, f), /single quote/);
});

// ---------- request guard ----------

const run = (req, opts) => {
  const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  let passed = false;
  S.guard(opts)({ method: 'GET', path: '/api/status', headers: {}, ...req }, res, () => { passed = true; });
  return passed ? 'next' : res.code;
};
const local = { hosted: () => false, logins: () => [], pub: () => 'https://localhost:4701' };
const pi = { hosted: () => true, logins: () => ['me@example.com'], pub: () => 'https://pi.tail1234.ts.net:4701' };
// What tailscale serve sends down the socket for a browser at `host`.
const viaServe = (host) => ({ host: 'localhost', 'x-forwarded-host': host });

test('the guard: unknown hosts are refused before anything else', () => {
  assert.equal(run({ headers: { host: 'evil.example' } }, local), 421);
  assert.equal(run({ headers: { host: 'evil.example' }, path: '/api/health' }, local), 421);
  assert.equal(run({ headers: { host: '127.0.0.1:4700' } }, local), 'next');
  assert.equal(run({ headers: { host: 'localhost:5173' } }, local), 'next');
  assert.equal(run({ headers: {} }, local), 421);
});

test('the guard: changes need the X-FinStore header and a same-site origin', () => {
  const h = { host: 'localhost:4700' };
  assert.equal(run({ method: 'POST', headers: h }, local), 403);
  assert.equal(run({ method: 'POST', headers: { ...h, 'x-finstore': '1' } }, local), 'next');
  assert.equal(run({ method: 'DELETE', headers: { ...h, 'x-finstore': '1', origin: 'https://evil.example' } }, local), 403);
  assert.equal(run({ method: 'POST', headers: { ...h, 'x-finstore': '1', origin: 'http://localhost:5173' } }, local), 'next');
  // A cross-site GET can still be fired by an <img>; it just can't carry state changes.
  assert.equal(run({ headers: { ...h, origin: 'https://evil.example' } }, local), 403);
});

test('the guard: hosted, only allowed tailnet logins get in, and loopback origins no longer count', () => {
  const h = viaServe('pi.tail1234.ts.net:4701');
  assert.equal(run({ headers: h }, pi), 403, 'no login header: Funnel or a local process');
  assert.equal(run({ headers: { ...h, 'tailscale-user-login': 'someone@else.com' } }, pi), 403);
  assert.equal(run({ headers: { ...h, 'tailscale-user-login': 'Me@Example.com' } }, pi), 'next');
  assert.equal(run({ headers: { ...h, 'tailscale-user-login': 'me@example.com' } }, { ...pi, logins: () => [] }), 403, 'an empty allow list allows no one');
  assert.equal(run({ method: 'POST', headers: { ...h, 'tailscale-user-login': 'me@example.com', 'x-finstore': '1', origin: 'http://localhost:5173' } }, pi), 403);
  assert.equal(run({ method: 'POST', headers: { ...h, 'tailscale-user-login': 'me@example.com', 'x-finstore': '1', origin: 'https://pi.tail1234.ts.net:4701' } }, pi), 'next');
});

test('the guard: health and the AI callback skip identity and CSRF, but not the host check', () => {
  const lo = { host: '127.0.0.1:4700' };
  assert.equal(run({ path: '/api/health', headers: lo }, local), 'next');
  assert.equal(run({ path: '/api/health', headers: lo, finstoreLocal: true }, pi), 'next');
  assert.equal(run({ method: 'POST', path: '/api/ai/mcp/abc123', headers: lo, finstoreLocal: true }, pi), 'next');
  assert.equal(run({ method: 'POST', path: '/api/ai/agent', headers: lo, finstoreLocal: true }, pi), 404);
  assert.equal(run({ method: 'POST', path: '/api/ai/mcp/../agent', headers: lo, finstoreLocal: true }, pi), 404, 'only the exact callback shape is exempt');
  assert.equal(run({ method: 'POST', path: '/api/ai/mcp/%2e%2e', headers: lo, finstoreLocal: true }, pi), 404);
});

test('the guard, hosted: loopback is not a way in', () => {
  // A local process (or anything relayed through one) reaching the TCP port
  // with a forged login header: the loopback Host is refused off the local
  // listener, and on it only the exempt paths pass.
  const forged = { 'tailscale-user-login': 'me@example.com' };
  assert.equal(run({ headers: { host: '127.0.0.1:4700', ...forged } }, pi), 421);
  assert.equal(run({ headers: { host: 'localhost', ...forged } }, pi), 421);
  assert.equal(run({ headers: { host: '127.0.0.1:4700', ...forged }, finstoreLocal: true }, pi), 404);
  // Through tailscale serve the exempt paths still need a login.
  assert.equal(run({ path: '/api/health', headers: viaServe('pi.tail1234.ts.net:4701') }, pi), 403);
  // The public name on another port (Funnel's 443, say) is not FinStore's address.
  assert.equal(run({ headers: { ...viaServe('pi.tail1234.ts.net'), ...forged } }, pi), 421);
  assert.equal(run({ headers: { ...viaServe('pi.tail1234.ts.net:443'), ...forged } }, pi), 421);
  assert.equal(run({ headers: { ...viaServe('PI.tail1234.ts.net:4701'), ...forged } }, pi), 'next');
  // A rebinding page: tailscaled forwards the attacker's name, which fails.
  assert.equal(run({ headers: { ...viaServe('evil.example:4701'), ...forged } }, pi), 421);
  assert.equal(run({ headers: { host: 'pi.tail1234.ts.net:4701', ...forged } }, pi), 421, 'hosted, the socket\'s Host is not the address');
});

test('the guard, hosted: the short http address is FinStore too, when listed', () => {
  const both = { ...pi, pub: () => ['https://pi.tail1234.ts.net:4701', 'http://pi:4700', 'http://pi.tail1234.ts.net:4700'] };
  const me = { 'tailscale-user-login': 'me@example.com' };
  assert.equal(run({ headers: { ...viaServe('pi:4700'), ...me } }, both), 'next');
  assert.equal(run({ headers: { ...viaServe('pi.tail1234.ts.net:4700'), ...me } }, both), 'next');
  assert.equal(run({ headers: { ...viaServe('pi:4700'), ...me } }, pi), 421, 'not listed, not accepted');
  assert.equal(run({ headers: { ...viaServe('pi:4701'), ...me } }, both), 421, 'the short name on the https port is not an address');
  assert.equal(run({ headers: { ...viaServe('pi'), ...me } }, both), 421);
  assert.equal(run({ headers: { ...viaServe('evil.example:4700'), ...me } }, both), 421);
  assert.equal(run({ headers: viaServe('pi:4700') }, both), 403, 'still needs a tailnet login');
  const post = (origin) => run({ method: 'POST', headers: { ...viaServe('pi:4700'), ...me, 'x-finstore': '1', origin } }, both);
  assert.equal(post('http://pi:4700'), 'next');
  assert.equal(post('https://pi:4700'), 403, 'scheme is part of the origin');
  assert.equal(post('http://evil.example:4700'), 403);
});

test('FINSTORE_EXTRA_URLS: origins only, http or https, and a bad one stops startup', () => {
  const keep = process.env.FINSTORE_EXTRA_URLS;
  try {
    process.env.FINSTORE_EXTRA_URLS = ' http://pi:4700/ , http://pi.example.ts.net:4700';
    assert.deepEqual(C.extraUrls(), ['http://pi:4700', 'http://pi.example.ts.net:4700']);
    assert.deepEqual(C.appUrls().slice(1), ['http://pi:4700', 'http://pi.example.ts.net:4700']);
    process.env.FINSTORE_EXTRA_URLS = 'pi:4700';
    assert.throws(() => C.extraUrls(), /http or https/);
    process.env.FINSTORE_EXTRA_URLS = 'not a url';
    assert.throws(() => C.checkConfig(), /isn't a URL/);
    delete process.env.FINSTORE_EXTRA_URLS;
    assert.deepEqual(C.extraUrls(), []);
  } finally {
    if (keep === undefined) delete process.env.FINSTORE_EXTRA_URLS; else process.env.FINSTORE_EXTRA_URLS = keep;
  }
});

test('hosted needs a socket to serve on', async () => {
  const keep = { ...process.env };
  try {
    Object.assign(process.env, { FINSTORE_HOSTED: '1', FINSTORE_PUBLIC_URL: 'https://pi.example.ts.net:4701', FINSTORE_ALLOWED_LOGINS: 'me@example.com' });
    delete process.env.FINSTORE_SOCKET;
    assert.throws(() => C.checkConfig(), /FINSTORE_SOCKET/);
    process.env.FINSTORE_SOCKET = 'run/finstore.sock';
    assert.throws(() => C.checkConfig(), /absolute/);
    process.env.FINSTORE_SOCKET = '/run/finstore/finstore.sock';
    C.checkConfig();
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k];
    Object.assign(process.env, keep);
  }
});

// ---------- sync failures ----------

const plaidError = (status, error_code) => Object.assign(new Error('Request failed'), { isAxiosError: true, response: { status, data: { error_code } } });

test('sync failures: sign-in problems wait for the person, outages retry, unknowns are errors', () => {
  assert.equal(classifySyncError(plaidError(400, 'ITEM_LOGIN_REQUIRED')).status, 'reauth');
  assert.equal(classifySyncError(plaidError(400, 'INSTITUTION_DOWN')).status, 'retrying');
  assert.equal(classifySyncError(plaidError(503, 'SOMETHING_NEW')).status, 'retrying');
  assert.equal(classifySyncError(plaidError(429, 'SOMETHING_NEW')).status, 'retrying');
  assert.equal(classifySyncError(Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' })).status, 'retrying');
  assert.equal(classifySyncError(Object.assign(new Error('socket hang up'), { isAxiosError: true, request: {} })).status, 'retrying');
  const bug = classifySyncError(new TypeError("Cannot read properties of undefined (reading 'x')"));
  assert.equal(bug.status, 'error', 'a bug in FinStore is not a network outage');
  assert.match(bug.detail, /Cannot read/);
  assert.equal(classifySyncError(plaidError(400, 'INVALID_FIELD')).status, 'error');
});

test('retries back off from 15 minutes to a 4 hour ceiling', () => {
  assert.equal(retryDelayMs(1), 15 * 60_000);
  assert.equal(retryDelayMs(2), 30 * 60_000);
  assert.equal(retryDelayMs(5), 4 * 3600_000);
  assert.equal(retryDelayMs(50), 4 * 3600_000);
});

// ---------- backups ----------

test('backups: a consistent copy, owner-only, pruned per reason, and parseable names', () => {
  const bdir = path.join(dir, 'b');
  const now = new Date('2026-03-01T10:00:00Z');
  const files = [];
  for (let i = 0; i < 12; i++) files.push(B.snapshotDatabase(db, 'demo', 'manual', { dir: bdir, now: new Date(now.getTime() + i * 60_000) }));
  B.snapshotDatabase(db, 'demo', 'nightly', { dir: bdir, now });
  const list = B.listBackups({ dir: bdir, mode: 'demo' });
  assert.equal(list.filter((b) => b.reason === 'manual').length, 10, 'keeps the newest ten manual copies');
  assert.equal(list.filter((b) => b.reason === 'nightly').length, 1);
  assert.ok(list[0].at >= list[list.length - 1].at, 'newest first');
  assert.equal(fs.statSync(files.at(-1)).mode & 0o777, 0o600);
  assert.equal(fs.statSync(bdir).mode & 0o777, 0o700);
  assert.throws(() => B.snapshotDatabase(db, 'demo', 'whenever', { dir: bdir }), /unknown backup reason/);
  // Same second twice: the second copy steps aside rather than failing.
  const a = B.snapshotDatabase(db, 'demo', 'deploy', { dir: bdir, now });
  const b = B.snapshotDatabase(db, 'demo', 'deploy', { dir: bdir, now });
  assert.notEqual(a, b);
  assert.deepEqual(fs.readdirSync(bdir).filter((n) => n.endsWith('.partial')), [], 'no half-written copies left behind');
});

test('backups: a copy that fails part-way leaves nothing that looks like a backup', () => {
  const bdir = path.join(dir, 'f');
  const before = B.listBackups({ dir: bdir }).length;
  const broken = { prepare: () => ({ run: (file) => { fs.writeFileSync(file, 'half'); throw new Error('disk full'); } }) };
  assert.throws(() => B.snapshotDatabase(broken, 'demo', 'manual', { dir: bdir }), /disk full/);
  assert.equal(B.listBackups({ dir: bdir }).length, before);
  assert.deepEqual(fs.readdirSync(bdir), []);
  // One left by a power cut is swept on the next copy once it's an hour old.
  const stray = path.join(bdir, 'finstore-demo-20260101-000000-manual.db.partial');
  fs.writeFileSync(stray, 'half');
  fs.utimesSync(stray, new Date(Date.now() - 2 * 3600_000), new Date(Date.now() - 2 * 3600_000));
  B.snapshotDatabase(db, 'demo', 'manual', { dir: bdir });
  assert.equal(fs.existsSync(stray), false);
});

test('erasing a ledger erases its backups too, and only that ledger\'s', () => {
  const bdir = path.join(dir, 'e');
  B.snapshotDatabase(db, 'demo', 'manual', { dir: bdir });
  B.snapshotDatabase(db, 'sandbox', 'manual', { dir: bdir });
  assert.equal(B.deleteBackups('demo', { dir: bdir }), 1);
  assert.deepEqual(B.listBackups({ dir: bdir }).map((b) => b.mode), ['sandbox']);
});

test('a nightly copy is due once per day', () => {
  const bdir = path.join(dir, 'n');
  const day = new Date('2026-03-02T03:00:00Z');
  assert.equal(B.needsNightly('demo', { dir: bdir, now: day }), true);
  B.snapshotDatabase(db, 'demo', 'nightly', { dir: bdir, now: day });
  assert.equal(B.needsNightly('demo', { dir: bdir, now: new Date('2026-03-02T23:00:00Z') }), false);
  assert.equal(B.needsNightly('demo', { dir: bdir, now: new Date('2026-03-03T00:30:00Z') }), true);
});

test('script arguments: flags take a value, everything else is positional', () => {
  assert.deepEqual(B.parseArgs(['demo', '--reason', 'deploy']), { flags: { reason: 'deploy' }, positional: ['demo'] });
  assert.deepEqual(B.parseArgs(['file.db']), { flags: {}, positional: ['file.db'] });
  assert.throws(() => B.parseArgs(['--mode']), /needs a value/);
});

// ---------- freshness ----------

test('freshness: the oldest feed decides, and a broken one is listed with its fix', () => {
  const item = db.prepare(`INSERT INTO items (plaid_item_id, access_token, institution_name, status, status_detail, last_sync, next_retry_at)
    VALUES ('fresh-test', 'access-x', 'Test Bank', 'reauth', 'The bank needs you to sign in again.', '2026-03-01 12:00:00', NULL)`).run().lastInsertRowid;
  db.prepare(`INSERT INTO accounts (item_id, plaid_account_id, name, type, currency) VALUES (?, 'fresh-acct', 'Test Chequing', 'depository', 'USD')`).run(item);
  try {
    const f = freshness({ asOf: '2026-03-10' });
    assert.equal(f.linked, true);
    assert.equal(f.dataAsOf <= '2026-03-01', true);
    assert.equal(f.stale, true);
    const p = f.problems.find((x) => x.itemId === Number(item));
    assert.equal(p.status, 'reauth');
    assert.equal(p.institution, 'Test Bank');
    assert.deepEqual(itemsDueForRetry(new Date('2026-03-10T00:00:00Z')).includes(Number(item)), false, 'reauth waits for the person');

    db.prepare(`UPDATE items SET status = 'retrying', next_retry_at = '2026-03-09T00:00:00.000Z' WHERE id = ?`).run(item);
    assert.ok(itemsDueForRetry(new Date('2026-03-10T00:00:00Z')).includes(Number(item)));

    // Closed accounts don't keep a feed alive.
    db.prepare(`UPDATE accounts SET closed_at = '2026-03-02' WHERE item_id = ?`).run(item);
    assert.equal(freshness({ asOf: '2026-03-10' }).problems.some((x) => x.itemId === Number(item)), false);
  } finally {
    db.prepare('DELETE FROM accounts WHERE item_id = ?').run(item);
    db.prepare('DELETE FROM items WHERE id = ?').run(item);
  }
});

// ---------- tailnet exposure (scripts/check-exposure.js) ----------

test('exposure: FinStore on the socket, tailnet only, passes; Funnel or the old TCP target fails', async () => {
  const { exposureProblems } = await import('../scripts/check-exposure.js');
  const opts = { publicUrl: 'https://pi.tail1234.ts.net:4701', socket: '/run/finstore/finstore.sock', apiPort: 4700 };
  const ok = {
    Web: {
      'pi.tail1234.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:4600' } } },
      'pi.tail1234.ts.net:4701': { Handlers: { '/': { Proxy: 'unix:/run/finstore/finstore.sock' } } },
    },
    AllowFunnel: { 'pi.tail1234.ts.net:443': true },
  };
  assert.deepEqual(exposureProblems(ok, opts), [], 'another app on Funnel is not our business');

  const funneled = structuredClone(ok);
  funneled.AllowFunnel['pi.tail1234.ts.net:4701'] = true;
  assert.match(exposureProblems(funneled, opts).join('\n'), /4701\/ is on Funnel/);

  const sneaky = structuredClone(ok);
  sneaky.Web['pi.tail1234.ts.net:443'].Handlers['/money/'] = { Proxy: 'unix:/run/finstore/finstore.sock' };
  assert.match(exposureProblems(sneaky, opts).join('\n'), /:443\/money\/ is on Funnel/, 'a Funnel path forwarding to FinStore counts, whatever the port');

  const old = structuredClone(ok);
  old.Web['pi.tail1234.ts.net:4701'].Handlers['/'].Proxy = 'http://127.0.0.1:4700';
  const p = exposureProblems(old, opts).join('\n');
  assert.match(p, /only answers health checks/);
  assert.match(p, /not served from/);

  assert.match(exposureProblems({}, opts).join('\n'), /found nothing/);
  assert.deepEqual(exposureProblems({ ...ok, Web: { ...ok.Web, 'pi.tail1234.ts.net:9000': { Handlers: { '/': { Proxy: 'http://127.0.0.1:47000' } } } } }, opts), [], 'port 47000 is not 4700');
});

test('backup status: overdue counts nightly copies only; hosted, the copies must leave the Pi too', () => {
  const bdir = path.join(dir, 's');
  const now = Date.parse('2026-03-10T12:00:00Z');
  const real = { dir: bdir, now, realData: true };
  B.snapshotDatabase(db, 'demo', 'deploy', { dir: bdir, now: new Date(now - 3600_000) });
  assert.equal(B.backupStatus('demo', real).backupOverdue, true, 'a fresh deploy copy does not hide a stopped nightly job');
  B.snapshotDatabase(db, 'demo', 'nightly', { dir: bdir, now: new Date(now - 10 * 3600_000) });
  let s = B.backupStatus('demo', real);
  assert.equal(s.backupOverdue, false);
  assert.equal(s.offsiteOverdue, false, 'on a laptop there is no off-site question');
  assert.equal(B.backupStatus('demo', { ...real, realData: false }).backupOverdue, false, 'demo data needs no backup nagging');

  s = B.backupStatus('demo', { ...real, hosted: true });
  assert.equal(s.offsite, null);
  assert.equal(s.offsiteOverdue, true, 'never pulled off the Pi');
  const newest = B.listBackups({ dir: bdir })[0].name;
  fs.writeFileSync(path.join(bdir, B.OFFSITE_MARKER), `${newest}\n`);
  fs.utimesSync(path.join(bdir, B.OFFSITE_MARKER), new Date(now - 3600_000), new Date(now - 3600_000));
  s = B.backupStatus('demo', { ...real, hosted: true });
  assert.equal(s.offsite.newest, newest);
  assert.equal(s.offsiteOverdue, false);
  fs.utimesSync(path.join(bdir, B.OFFSITE_MARKER), new Date(now - 4 * 86400_000), new Date(now - 4 * 86400_000));
  assert.equal(B.backupStatus('demo', { ...real, hosted: true }).offsiteOverdue, true, 'the Mac stopped pulling');
  fs.writeFileSync(path.join(bdir, B.OFFSITE_MARKER), '../../etc/passwd\n');
  assert.equal(B.backupStatus('demo', { ...real, hosted: true }).offsite.newest, null, 'only a backup name is echoed back');
});
