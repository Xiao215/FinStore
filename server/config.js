import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import { fileURLToPath } from 'url';

// Where FinStore runs and who may reach it. Everything that used to assume
// "the browser and the server are the same laptop" reads from here instead.
//
// Two files, on purpose:
//   - the process environment (on the Pi, a systemd EnvironmentFile owned by
//     root) says how this instance is deployed: its public address, whether it
//     is hosted, who may use it, where the data lives;
//   - the keys file holds the Plaid keys the setup wizard writes. It has to be
//     writable by the service, so it lives with the data, not with the
//     deployment settings.

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// Everything FinStore writes — the database and its -wal/-shm, backups, the
// keys file — holds bank access tokens or account data. Owner-only from birth,
// rather than relying on each writer to remember a chmod. Every entry point
// (server, scripts) imports this module first.
process.umask(0o077);

export const KEYS_FILE = process.env.FINSTORE_KEYS_FILE || path.join(ROOT, '.env');
// Values already in the environment win: a test or a systemd unit that sets a
// variable means it.
if (fs.existsSync(KEYS_FILE)) dotenv.config({ path: KEYS_FILE, override: false, quiet: true });

const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v || '').trim());
const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);

export const API_PORT = Number(process.env.FINSTORE_API_PORT || 4700);
// Hosted means "on a server, reached through Tailscale": no desktop to notify
// on, and every request has to carry a tailnet identity.
export const isHosted = () => truthy(process.env.FINSTORE_HOSTED);
// Hosted, the app is served on this Unix socket (tailscale serve proxies to
// it) and the TCP port above only answers health checks and the AI callback.
// See security.js for why.
export const socketPath = () => process.env.FINSTORE_SOCKET || null;

// The address the browser uses. Plaid's OAuth redirect, the Origin check and the
// copy that tells someone where to point a browser all come from this one value.
export function publicUrl() {
  const raw = process.env.FINSTORE_PUBLIC_URL || `https://localhost:${process.env.FINSTORE_WEB_PORT || 4701}`;
  let u;
  try { u = new URL(raw); } catch { throw new Error(`FINSTORE_PUBLIC_URL is not a URL: ${raw}`); }
  if (!/^https?:$/.test(u.protocol)) throw new Error(`FINSTORE_PUBLIC_URL must be http or https (got ${raw}).`);
  return u.origin; // no path, no trailing slash
}

// Other addresses the app answers at too, such as the short http://pi:4700
// (comma-separated). Only the Host and Origin checks use them: Plaid's OAuth
// redirect and the address FinStore tells people about stay publicUrl(), so
// OAuth banks only finish linking there.
export function extraUrls() {
  return list(process.env.FINSTORE_EXTRA_URLS).map((raw) => {
    let u;
    try { u = new URL(raw); } catch { throw new Error(`FINSTORE_EXTRA_URLS has something that isn't a URL: ${raw}`); }
    if (!/^https?:$/.test(u.protocol)) throw new Error(`FINSTORE_EXTRA_URLS must be http or https addresses (got ${raw}).`);
    return u.origin;
  });
}

// Every address the browser may use: the public one first.
export const appUrls = () => [publicUrl(), ...extraUrls()];

// Settings that would make every request fail are a startup error, said once,
// rather than a 500 on each request.
export function checkConfig() {
  const rawPort = process.env.FINSTORE_API_PORT;
  const port = rawPort == null || rawPort === '' ? API_PORT : Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`FINSTORE_API_PORT must be a port between 1 and 65535 (got ${rawPort}).`);
  }
  const pub = publicUrl();
  extraUrls();
  if (isHosted()) {
    if (!pub.startsWith('https://')) throw new Error(`FINSTORE_PUBLIC_URL must be https when hosted (got ${pub}).`);
    if (!allowedLogins().length) throw new Error('FINSTORE_ALLOWED_LOGINS is empty: hosted FinStore would refuse everyone. Set it in /etc/finstore/finstore.env.');
    if (!socketPath() || !path.isAbsolute(socketPath())) throw new Error('FINSTORE_SOCKET must be an absolute path when hosted: the app is served only on that socket.');
  }
}

// Tailscale logins allowed in hosted mode (tailscale serve adds
// Tailscale-User-Login to tailnet requests and strips any the client sent).
export const allowedLogins = () => list(process.env.FINSTORE_ALLOWED_LOGINS).map((s) => s.toLowerCase());

export const DATA_DIR = process.env.FINSTORE_DB_DIR || path.join(ROOT, 'data');
export const BACKUP_DIR = process.env.FINSTORE_BACKUP_DIR || path.join(DATA_DIR, 'backups');
// Each Plaid environment keeps its own database file (see db.js).
export const DB_FILES = {
  production: 'finstore.db',
  sandbox: 'finstore-sandbox.db',
  demo: 'finstore-demo.db',
};
export const dbPath = (mode) => {
  if (!Object.hasOwn(DB_FILES, mode)) throw new Error(`unknown database mode: ${mode}`);
  return path.join(DATA_DIR, DB_FILES[mode]);
};
export const WEB_DIST = process.env.FINSTORE_WEB_DIST || path.join(ROOT, 'web', 'dist');

// The redirect Plaid sends OAuth banks back to. An explicit PLAID_REDIRECT_URI
// still wins (it has to match the dashboard exactly); otherwise production uses
// the public address, and sandbox uses Link's popup flow and needs none.
export function plaidRedirectUri(env = process.env.PLAID_ENV) {
  if (process.env.PLAID_REDIRECT_URI) return process.env.PLAID_REDIRECT_URI;
  return env === 'production' ? `${publicUrl()}/` : null;
}

// Which build is running and since when. The deploy script writes the commit
// it shipped into RELEASE and waits for /api/health to name it.
export const STARTED_AT = new Date().toISOString();
export const RELEASE = process.env.FINSTORE_RELEASE
  || (() => { try { return fs.readFileSync(path.join(ROOT, 'RELEASE'), 'utf8').trim(); } catch { return 'dev'; } })();

export function deploymentInfo() {
  return { hosted: isHosted(), publicUrl: publicUrl(), release: RELEASE, startedAt: STARTED_AT };
}

// The keys file holds more than Plaid's keys once someone adds their own lines
// to it. The wizard and logout change only the keys they own and leave the rest.
export const PLAID_KEYS = ['PLAID_CLIENT_ID', 'PLAID_SECRET', 'PLAID_ENV', 'PLAID_REDIRECT_URI'];

// A value as dotenv will read it back. Plain tokens are written bare; anything
// with spaces, '#', quotes or '=' is single-quoted, which dotenv takes
// literally. A line break or a single quote can't be represented that way and
// is refused rather than written in a form that reads back differently.
function envValue(k, v) {
  const text = String(v);
  if (/[\r\n]/.test(text)) throw new Error(`${k} cannot contain a line break`);
  if (/^[A-Za-z0-9_\-.:/@+,]*$/.test(text)) return text;
  if (text.includes("'")) throw new Error(`${k} cannot contain a single quote`);
  return `'${text}'`;
}

export function writeKeys(values, file = KEYS_FILE) {
  const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/) : [];
  const owned = new Set(Object.keys(values));
  const kept = lines.filter((l) => {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(l);
    return !(m && owned.has(m[1]));
  });
  while (kept.length && kept[kept.length - 1] === '') kept.pop();
  for (const [k, v] of Object.entries(values)) {
    if (v == null) continue;
    kept.push(`${k}=${envValue(k, v)}`);
  }
  const text = kept.length ? `${kept.join('\n')}\n` : '';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Written beside the target and renamed over it, so a crash mid-write never
  // leaves a half-written keys file; 0600 because it holds a secret.
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

export function removeKeys(keys = PLAID_KEYS, file = KEYS_FILE) {
  if (!fs.existsSync(file)) return;
  writeKeys(Object.fromEntries(keys.map((k) => [k, null])), file);
}
