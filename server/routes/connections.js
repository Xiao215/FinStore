import express from 'express';
import { notifyAfterSync } from '../notify.js';
import db, { setSetting } from '../db.js';
import { getPlaid, isDemo } from '../plaid.js';
import { wrap } from '../http.js';
import { plaidRedirectUri } from '../config.js';
import { badRequest, notFound } from '../errors.js';
import { parsePositiveInt } from '../validate.js';
import { today, activeCurrencies } from '../analytics.js';
import { syncAll, syncIdle, demoSync } from '../sync.js';
import { relinkItem, disconnectItem } from '../relink.js';
import { autoSyncStatus, saveAutoSyncConfig, markSynced } from '../autosync.js';
import { exportTable, exportAll, exportable, toCsv } from '../export.js';
import {
  MANUAL_KINDS, listManual, createManual, updateManual, deleteManual,
  addValuation, removeValuation, getManual,
} from '../manual.js';

// Where the data comes from and goes: linked institutions, the accounts added
// by hand, syncing (now and on a schedule), and export.

const router = express.Router();

// ---------- export ----------
// Plain files, no lock-in: the data is on the user's machine, and it should be
// possible to take it elsewhere without opening a database.
router.get('/api/export/:name.csv', wrap(async (req, res) => {
  const rows = exportTable(req.params.name);
  const stamp = today();
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="finstore-${req.params.name}-${stamp}.csv"`);
  res.send(toCsv(rows));
}));

router.get('/api/export/all.json', wrap(async (req, res) => {
  const stamp = today();
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="finstore-backup-${stamp}.json"`);
  res.send(JSON.stringify(exportAll(), null, 2));
}));

router.get('/api/export', wrap(async (req, res) => {
  res.json({
    tables: exportable.map((name) => ({
      name,
      rows: db.prepare(`SELECT COUNT(*) AS n FROM ${name === 'balances' ? 'balance_snapshots' : name}`).get().n,
    })),
  });
}));

// ---------- sync ----------
router.post('/api/sync', wrap(async (req, res) => {
  if (isDemo()) {
    demoSync();
    // Same hook a real sync ends with, so the bell behaves the same in demo
    // (OS delivery stays off there — notify.js never pops fake alerts).
    notifyAfterSync().catch(() => {});
    return res.json({ demo: true, results: [] });
  }
  const r = await syncAll();
  // A manual sync covers today's schedule — no redundant auto-pull at the next tick.
  const errors = r.results.filter((x) => !x.ok);
  markSynced({ at: new Date().toISOString(), auto: false, ok: !errors.length, synced: r.results.length - errors.length, errors });
  res.json({ demo: false, ...r });
}));

// ---------- automatic daily sync ----------
router.get('/api/autosync', wrap(async (req, res) => res.json(autoSyncStatus())));

router.post('/api/autosync', wrap(async (req, res) => {
  saveAutoSyncConfig(req.body || {});
  res.json(autoSyncStatus());
}));

// ---------- plaid link ----------
// OAuth banks (Chase, most large US institutions) send the browser back to a
// registered https address in Production; it comes from FINSTORE_PUBLIC_URL
// (config.js) so the same build works on a laptop and on the Pi. Sandbox uses
// Link's popup flow and needs none.
const linkBase = (country_codes = ['US', 'CA']) => {
  const redirect = plaidRedirectUri();
  return {
    user: { client_user_id: 'finstore-local-user' },
    client_name: 'FinStore',
    country_codes,
    language: 'en',
    ...(redirect ? { redirect_uri: redirect } : {}),
  };
};

const newLinkRequest = (country_codes = ['US', 'CA']) => ({
  ...linkBase(country_codes),
  products: ['transactions'],
  optional_products: ['investments', 'liabilities'],
  // Ask for the full 24 months of history Plaid can provide (default is 90 days;
  // applies at link time — existing items need a re-link to widen their window)
  transactions: { days_requested: 730 },
});

// Some Plaid developer accounts only have one country enabled (US-only or CA-only).
// Request both first; if Plaid rejects an unenabled country, fall back cleanly so
// linking works instead of failing with INVALID_FIELD.
async function createLinkTokenWithCountries(plaid, buildReq) {
  let lastErr;
  for (const codes of [['US', 'CA'], ['CA'], ['US']]) {
    try {
      return await plaid.linkTokenCreate(buildReq(codes));
    } catch (e) {
      lastErr = e;
      const code = e?.response?.data?.error_code;
      const msg = String(e?.response?.data?.error_message || '');
      const countryIssue = code === 'UNAUTHORIZED_COUNTRY_CODE'
        || (code === 'INVALID_FIELD' && /country/i.test(msg));
      if (!countryIssue) throw e;
    }
  }
  throw lastErr;
}

router.post('/api/plaid/link_token', wrap(async (req, res) => {
  if (isDemo()) throw badRequest('Demo mode: finish setup first.');
  const plaid = getPlaid();
  const { itemId } = req.body || {};
  if (itemId != null) {
    const id = parsePositiveInt(itemId, 'itemId');
    // Update mode: the person signs in again on the bank's page and the SAME
    // item carries on — same accounts, same history, same snapshots. Linking a
    // second time instead would create new account ids and double everything.
    const item = db.prepare('SELECT * FROM items WHERE id = ? AND is_demo = 0 AND is_manual = 0').get(id);
    if (!item) throw notFound('No linked institution with that id.');
    if (item.access_token) {
      try {
        const { data } = await createLinkTokenWithCountries(plaid, (codes) => ({ ...linkBase(codes), access_token: item.access_token }));
        return res.json({ link_token: data.link_token, mode: 'update', itemId: item.id });
      } catch (e) {
        // The connection no longer exists upstream (deleted by the bank or
        // Plaid, or disconnected here): nothing to repair in place. Fall
        // through to a fresh link that takes the old item over (relink.js).
        const code = e?.response?.data?.error_code;
        if (!['ITEM_NOT_FOUND', 'INVALID_ACCESS_TOKEN'].includes(code)) throw e;
      }
    }
    const { data } = await createLinkTokenWithCountries(plaid, (codes) => newLinkRequest(codes));
    return res.json({ link_token: data.link_token, mode: 'new', replaces: item.id });
  }
  const { data } = await createLinkTokenWithCountries(plaid, (codes) => newLinkRequest(codes));
  res.json({ link_token: data.link_token, mode: 'new' });
}));

// After an update-mode Link succeeds there is no new token to exchange: the
// item works again, so clear its status and pull what was missed.
router.post('/api/plaid/reconnected', wrap(async (req, res) => {
  if (isDemo()) throw badRequest('Demo mode');
  const id = parsePositiveInt(req.body?.itemId, 'itemId');
  const item = db.prepare('SELECT * FROM items WHERE id = ? AND is_demo = 0 AND is_manual = 0').get(id);
  if (!item) throw notFound('No linked institution with that id.');
  db.prepare(`UPDATE items SET status = 'ok', status_detail = NULL, fail_count = 0, next_retry_at = NULL WHERE id = ?`).run(item.id);
  const r = await syncAll({ only: [item.id], fresh: true });
  res.json({ ok: true, ...r });
}));

// The same login linked twice: same institution, and at least one account with
// the same last four digits. Plaid hands out new account ids for the second
// link, so without this check every balance and transaction would be counted
// twice from then on.
function duplicateOf(institutionId, accounts) {
  if (!institutionId) return null;
  const masks = new Set(accounts.map((a) => a.mask).filter(Boolean));
  if (!masks.size) return null;
  const existing = db.prepare(`
    SELECT i.id, i.institution_name, i.status, a.mask FROM items i JOIN accounts a ON a.item_id = i.id
    WHERE i.institution_id = ? AND i.is_demo = 0 AND i.is_manual = 0`).all(institutionId);
  return existing.find((r) => masks.has(r.mask)) || null;
}

router.post('/api/plaid/exchange', wrap(async (req, res) => {
  if (isDemo()) throw badRequest('Demo mode');
  const { public_token, institution, replaces } = req.body || {};
  if (typeof public_token !== 'string' || !public_token.trim()) throw badRequest('public_token is required');
  const replacesId = replaces != null ? parsePositiveInt(replaces, 'replaces') : null;
  const instName = typeof institution?.name === 'string' && institution.name.trim() ? institution.name.trim() : 'Unknown';
  const instId = typeof institution?.institution_id === 'string' && institution.institution_id.trim() ? institution.institution_id.trim() : null;
  const plaid = getPlaid();
  const { data } = await plaid.itemPublicTokenExchange({ public_token });
  const { data: acct } = await plaid.accountsGet({ access_token: data.access_token });
  const giveBack = async () => { try { await plaid.itemRemove({ access_token: data.access_token }); } catch { /* best effort */ } };

  // Which existing item this link continues: the one the person asked to
  // reconnect, or one that is plainly the same login and no longer works.
  let target = null;
  if (replacesId != null) {
    target = db.prepare('SELECT * FROM items WHERE id = ? AND is_demo = 0 AND is_manual = 0').get(replacesId);
    if (!target) { await giveBack(); throw notFound('No linked institution with that id.'); }
    if (target.institution_id && instId && target.institution_id !== instId) {
      await giveBack();
      throw badRequest(`That sign-in was for ${instName || 'a different bank'}, not ${target.institution_name}. Nothing changed.`);
    }
  } else {
    const dup = duplicateOf(instId, acct.accounts);
    if (dup) {
      // The same login linked twice. Give the new one back rather than count
      // every balance and transaction twice; if the existing one is broken,
      // repairing it is the person's call — taking it over here could revoke
      // a different login that merely shares a card.
      await giveBack();
      const broken = dup.status !== 'ok';
      return res.status(409).json({
        error: broken
          ? `${dup.institution_name} (account ending ${dup.mask}) is already linked but not syncing. Use Reconnect on it so its history carries over.`
          : `${dup.institution_name} is already linked (account ending ${dup.mask}). Use Reconnect on it instead of linking it again.`,
        code: 'ALREADY_LINKED', itemId: dup.id, broken,
      });
    }
  }

  if (target) {
    // No sync may be halfway through the item while its ids are rewritten.
    await syncIdle();
    const r = relinkItem(target.id, { plaidItemId: data.item_id, accessToken: data.access_token, accounts: acct.accounts });
    const synced = await syncAll({ only: [r.itemId], fresh: true });
    // The old credential is dead or superseded either way.
    if (r.oldAccessToken) { try { await plaid.itemRemove({ access_token: r.oldAccessToken }); } catch { /* already gone */ } }
    return res.json({ ok: true, relinked: r.itemId, carriedAccounts: r.accountIds.length, ...synced });
  }

  const rowId = db.prepare(`INSERT INTO items (plaid_item_id, access_token, institution_name, institution_id) VALUES (?, ?, ?, ?)`)
    .run(data.item_id, data.access_token, instName, instId).lastInsertRowid;
  // First real item marks the data as owned by this Plaid account (see /api/setup guard)
  setSetting('data_client_id', process.env.PLAID_CLIENT_ID);
  const r = await syncAll({ only: [Number(rowId)], fresh: true });
  res.json({ ok: true, ...r });
}));

// Stop syncing a bank, keep everything it brought in.
router.post('/api/items/:id/disconnect', wrap(async (req, res) => {
  const id = parsePositiveInt(req.params.id);
  await syncIdle();
  const token = disconnectItem(id);
  if (token && getPlaid()) { try { await getPlaid().itemRemove({ access_token: token }); } catch { /* already gone */ } }
  res.json({ ok: true });
}));

// ---------- things Plaid can't see ----------
router.get('/api/manual', wrap(async (req, res) => {
  res.json({ kinds: MANUAL_KINDS, accounts: listManual(), currencies: activeCurrencies() });
}));

router.post('/api/manual', wrap(async (req, res) => res.json(createManual(req.body || {}))));

router.patch('/api/manual/:id', wrap(async (req, res) => res.json(updateManual(Number(req.params.id), req.body || {}))));

router.delete('/api/manual/:id', wrap(async (req, res) => res.json(deleteManual(Number(req.params.id)))));

// A dated valuation of its own — "it was worth this much back then" — so the line
// between two points is drawn from what you said rather than invented.
router.post('/api/manual/:id/valuations', wrap(async (req, res) => {
  const { date, value } = req.body || {};
  res.json(addValuation(Number(req.params.id), date, value));
}));

router.delete('/api/manual/:id/valuations/:date', wrap(async (req, res) => {
  removeValuation(Number(req.params.id), req.params.date);
  res.json(getManual(Number(req.params.id)));
}));

router.get('/api/items', wrap(async (req, res) => {
  const items = db.prepare(`
    SELECT i.id, i.institution_name, i.status, i.status_detail, i.last_sync, i.last_attempt, i.next_retry_at,
           i.is_demo, i.is_manual, i.logo, i.primary_color,
           COUNT(a.id) AS account_count
    FROM items i LEFT JOIN accounts a ON a.item_id = i.id
    GROUP BY i.id ORDER BY i.institution_name`).all();
  res.json(items);
}));

router.delete('/api/items/:id', wrap(async (req, res) => {
  await syncIdle();
  const item = db.prepare('SELECT * FROM items WHERE id = ?').get(req.params.id);
  if (!item) return res.status(404).json({ error: 'not found' });
  if (!item.is_demo && !item.is_manual && item.access_token && getPlaid()) {
    try { await getPlaid().itemRemove({ access_token: item.access_token }); } catch { /* already removed upstream */ }
  }
  db.prepare('DELETE FROM items WHERE id = ?').run(item.id);
  res.json({ ok: true });
}));

export default router;
