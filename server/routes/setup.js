import express from 'express';
import fs from 'fs';
import { Configuration, PlaidApi, PlaidEnvironments } from 'plaid';
import { applyAllRules } from '../rules.js';
import db, { setSetting, switchDb, readIdentity, dbPath, activeDbMode } from '../db.js';
import { deleteBackups } from '../backup.js';
import { getPlaid, initPlaid } from '../plaid.js';
import { wrap } from '../http.js';
import { writeKeys, removeKeys, PLAID_KEYS } from '../config.js';
import { syncIdle } from '../sync.js';

// Keys in, keys out: the setup wizard, logging out, and erasing everything.

// Logging out and erasing both end the same way: no keys on disk or in the
// process, Plaid unconfigured, and the keyless server back on the demo file
// (it doesn't even hold a real environment's file open).
// Only Plaid's own lines leave the keys file; anything else someone keeps
// there stays.
function forgetKeys() {
  removeKeys();
  for (const k of PLAID_KEYS) delete process.env[k];
  initPlaid();
  switchDb('demo');
  applyAllRules();
}

const router = express.Router();

// ---------- first-run setup ----------
router.post('/api/setup', wrap(async (req, res) => {
  const { client_id, secret, env } = req.body || {};
  if (typeof client_id !== 'string' || !client_id.trim() || typeof secret !== 'string' || !secret.trim() || !['sandbox', 'production'].includes(env)) {
    return res.status(400).json({ error: 'client_id, secret and env (sandbox|production) are required.' });
  }

  // Each environment has its own database, so sandbox play never touches the
  // production ledger — but WITHIN an environment the data still belongs to one
  // Plaid account. Refuse a login whose keys can't manage what's already there.
  const identity = readIdentity(env);
  if (identity.hasRealItems && identity.dataClientId && identity.dataClientId !== client_id) {
    return res.status(400).json({
      error: `The ${env} data on this machine belongs to a different Plaid account (client_id ${identity.dataClientId.slice(0, 4)}…${identity.dataClientId.slice(-4)}) — its bank connections can't sync under these keys. Log in with that account, or erase local data to start fresh.`,
      code: 'ACCOUNT_MISMATCH',
    });
  }

  // Validate before saving anything: cheapest call that proves the pair works in this env.
  // Try US+CA first, falling back to CA-only or US-only so single-country Plaid
  // accounts verify without failing on an unenabled region.
  const probe = new PlaidApi(new Configuration({
    basePath: PlaidEnvironments[env],
    baseOptions: { headers: { 'PLAID-CLIENT-ID': client_id, 'PLAID-SECRET': secret } },
  }));
  const COUNTRY_SETS = [['US', 'CA'], ['CA'], ['US']];
  let probeErr = null;
  for (const country_codes of COUNTRY_SETS) {
    try {
      await probe.institutionsGet({ count: 1, offset: 0, country_codes });
      probeErr = null;
      break;
    } catch (e) {
      probeErr = e;
      const code = e?.response?.data?.error_code;
      if (!['INVALID_FIELD', 'UNAUTHORIZED_COUNTRY_CODE'].includes(code)) break;
    }
  }
  if (probeErr) {
    const code = probeErr?.response?.data?.error_code || 'UNKNOWN';
    const hint = code === 'INVALID_API_KEYS'
      ? `Keys rejected by Plaid's ${env} environment — check for a copy/paste miss, and make sure this secret is the ${env} one (each environment has its own).`
      : probeErr?.response?.data?.error_message || probeErr.message;
    return res.status(400).json({ error: hint, code });
  }

  // The OAuth redirect is derived from FINSTORE_PUBLIC_URL at link time
  // (config.js), so it is not written here: moving FinStore to another address
  // must not leave a stale redirect behind in the keys file.
  // This environment's own database first — sandbox and production never mix.
  // Opening it can refuse (a file from a newer FinStore, a pre-migration copy
  // that couldn't be written); if it does, nothing has been saved yet and the
  // server is still on the database and keys it had.
  await syncIdle();
  const previous = activeDbMode();
  switchDb(env);
  try {
    writeKeys({ PLAID_CLIENT_ID: client_id, PLAID_SECRET: secret, PLAID_ENV: env, PLAID_REDIRECT_URI: null });
  } catch (e) {
    switchDb(previous);
    throw e;
  }
  delete process.env.PLAID_REDIRECT_URI;
  process.env.PLAID_CLIENT_ID = client_id;
  process.env.PLAID_SECRET = secret;
  process.env.PLAID_ENV = env;
  initPlaid({ clientId: client_id, secret, env });

  // Legacy databases may carry seeded demo rows from before demo had its own file.
  db.prepare('DELETE FROM items WHERE is_demo = 1').run();
  applyAllRules(); // this ledger's kinds, under this code

  // Claim existing unclaimed data for this account (pre-guard databases lack the
  // marker); newly linked items claim it in /api/plaid/exchange.
  if (identity.hasRealItems && !identity.dataClientId) setSetting('data_client_id', client_id);

  res.json({ ok: true, mode: env });
}));

// ---------- log out: remove the Plaid keys from this machine, keep everything else ----------
// Items are NOT revoked and rows are NOT deleted — access tokens are only usable with the
// same client_id + secret pair, so logging back in with the same keys resumes syncing exactly
// where it left off. This is the non-destructive sibling of /api/reset below.
router.post('/api/logout', wrap(async (req, res) => {
  await syncIdle();
  forgetKeys();
  res.json({ ok: true });
}));

// ---------- full reset: revoke, wipe, back to the wizard (or login, if another env has data) ----------
// Logged in: scoped to the ACTIVE environment — revoke its connections at Plaid,
// wipe its database, drop the keys. The other environment's file is untouched
// (erasing your sandbox playground must not nuke the production ledger).
// Logged out (login-page erase): nothing can be revoked upstream without keys —
// remove every environment's file locally.
// Everything the person put in or the bank sent: every table but public
// market data (exchange rates, prices) and the fund list FinStore ships with.
// Goals, rules, saved filters, budgets, grants and the AI log are theirs too —
// erasing only the bank rows used to leave them for the next login to find.
// VACUUM afterwards, so the deleted rows don't linger in the file's free pages.
const KEEP = new Set(['fx_rates', 'security_prices', 'securities_master']);
function wipeUserData() {
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all()
    .map((r) => r.name).filter((t) => !KEEP.has(t));
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      for (const t of tables) db.prepare(`DELETE FROM "${t.replace(/"/g, '""')}"`).run();
      db.prepare(`DELETE FROM securities_master WHERE source <> 'seeded'`).run();
    })();
  } finally {
    db.pragma('foreign_keys = ON');
  }
  db.exec('VACUUM');
}

router.post('/api/reset', wrap(async (req, res) => {
  await syncIdle();
  if (getPlaid()) {
    // Revoke tokens upstream first — a deleted row with a live token would leave
    // an orphaned credential pointed at a real bank on Plaid's side.
    for (const item of db.prepare('SELECT * FROM items WHERE is_demo = 0 AND access_token IS NOT NULL').all()) {
      try { await getPlaid().itemRemove({ access_token: item.access_token }); } catch { /* already gone */ }
    }
    wipeUserData();
    deleteBackups(activeDbMode());
  } else {
    wipeUserData();                               // seeded demo rows on the active demo file
    for (const mode of ['production', 'sandbox']) {
      deleteBackups(mode);
      for (const suffix of ['', '-wal', '-shm']) {
        try { fs.unlinkSync(dbPath(mode) + suffix); } catch { /* absent */ }
      }
    }
  }

  forgetKeys();
  res.json({ ok: true });
}));

export default router;
