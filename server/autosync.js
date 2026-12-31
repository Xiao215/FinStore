import db, { getSetting, setSetting, activeDbMode, backupActive } from './db.js';
import { isDemo } from './plaid.js';
import { syncAll, itemsDueForRetry } from './sync.js';
import { needsNightly } from './backup.js';
import { badRequest } from './errors.js';

// Daily automatic sync. This is an in-process scheduler, not OS cron, because
// FinStore is self-hosted: the server only exists while the app is running, and
// a laptop is routinely asleep or closed at any fixed hour. So instead of "fire
// at 9:00", the rule is "the most recent scheduled time must be covered by a
// sync" — checked every minute. That one predicate handles all the real cases:
//   · machine awake at 9:00        → syncs at 9:00
//   · asleep at 9:00, wakes 11:30  → syncs at 11:30
//   · app launched at 8:00 next day → syncs at launch (yesterday 9:00 uncovered)
// Times are local wall-clock (setHours), so DST shifts come along for free.

const DEFAULTS = { enabled: true, hour: 9, minute: 0 };

export function autoSyncConfig() {
  try { return { ...DEFAULTS, ...JSON.parse(getSetting('auto_sync') || '{}') }; }
  catch { return { ...DEFAULTS }; }
}

// "" is not midnight and "false" is not true: Number("") is 0 and !!"false"
// is true, so a form field sent as text would have switched it on at 00:00.
export const intOf = (v) => (typeof v === 'number' ? v
  : typeof v === 'string' && /^\s*\d+\s*$/.test(v) ? Number(v) : NaN);
export function flagOf(v, name) {
  if (v === true || v === 1 || v === 'true') return true;
  if (v === false || v === 0 || v === 'false') return false;
  throw badRequest(`${name} is true or false.`);
}

export function saveAutoSyncConfig(patch) {
  const cfg = { ...autoSyncConfig() };
  if (patch.enabled != null) cfg.enabled = flagOf(patch.enabled, 'enabled');
  if (patch.hour != null) {
    const h = intOf(patch.hour);
    if (!Number.isInteger(h) || h < 0 || h > 23) throw badRequest('hour must be 0–23');
    cfg.hour = h;
  }
  if (patch.minute != null) {
    const m = intOf(patch.minute);
    if (!Number.isInteger(m) || m < 0 || m > 59) throw badRequest('minute must be 0–59');
    cfg.minute = m;
  }
  setSetting('auto_sync', JSON.stringify(cfg));
  return cfg;
}

// Most recent scheduled occurrence at or before `now`.
export function lastDue(now, { hour, minute }) {
  const d = new Date(now);
  d.setHours(hour, minute, 0, 0);
  if (d > now) d.setDate(d.getDate() - 1);
  return d;
}

// A sync (auto or manual) marks the schedule covered — the scheduler cares about
// data freshness, not about who pressed the button. /api/sync calls this too, so
// a hand-synced morning doesn't get a redundant second pull at the next tick.
export function markSynced(summary) {
  setSetting('auto_sync_last', new Date().toISOString());
  if (summary) setSetting('auto_sync_result', JSON.stringify(summary));
}

let running = false;

// Whether there is anything for a scheduled sync to do: keys, and at least one
// active linked institution (hand-added and disconnected items have nothing to sync).
const hasLinkedItems = () => !isDemo()
  && db.prepare("SELECT COUNT(*) AS n FROM items WHERE is_demo = 0 AND is_manual = 0 AND access_token IS NOT NULL AND status != 'disconnected'").get().n > 0;

const summarise = (r, auto) => {
  const errors = r.results.filter((x) => !x.ok);
  return { at: new Date().toISOString(), auto, ok: !errors.length, synced: r.results.length - errors.length, errors };
};

// Two jobs share the minute tick. The daily run syncs everything once the
// scheduled time has passed; between daily runs, an institution whose last
// attempt failed for a passing reason (the network, the bank's maintenance
// window) is retried on its own backoff. The schedule is marked covered by the
// daily run whatever happened to each institution — a failed one carries its
// own retry time, so one bad bank never makes the others sync every minute.
export async function tick(now = new Date()) {
  const cfg = autoSyncConfig();
  if (!cfg.enabled || running || !hasLinkedItems()) return null;

  const due = lastDue(now, cfg);
  const last = getSetting('auto_sync_last');
  const scheduled = !last || new Date(last) < due;
  const retry = scheduled ? [] : itemsDueForRetry(now);
  if (!scheduled && !retry.length) return null;

  running = true;
  try {
    const r = await syncAll(scheduled ? { auto: true } : { auto: true, only: retry });
    const summary = summarise(r, true);
    if (scheduled) markSynced(summary);
    else setSetting('auto_sync_result', JSON.stringify({ ...summary, retry: true }));
    console.log(`[FinStore] ${scheduled ? 'auto-sync' : 'retry'}: ${summary.synced}/${r.results.length} institutions ok`);
    return r;
  } catch (e) {
    // Something outside any one institution broke (the database, a bug). Not
    // marked covered, so the next tick tries again.
    setSetting('auto_sync_result', JSON.stringify({ at: new Date().toISOString(), auto: true, ok: false, error: e.message }));
    console.error(`[FinStore] auto-sync failed: ${e.message}`);
    return null;
  } finally {
    running = false;
  }
}

// One copy of the real database a day while the server runs. Demo data is
// regenerated, not precious.
export function nightlyBackup(now = new Date()) {
  const mode = activeDbMode();
  if (mode === 'demo' || !needsNightly(mode, { now })) return null;
  // A failure (full disk, permissions) is retried hourly, not every minute.
  try {
    const last = JSON.parse(getSetting('backup_last') || 'null');
    if (last && !last.ok && now - new Date(last.at) < 3600_000) return null;
  } catch { /* unreadable: try now */ }
  try {
    const file = backupActive('nightly');
    setSetting('backup_last', JSON.stringify({ at: now.toISOString(), ok: true }));
    return file;
  } catch (e) {
    setSetting('backup_last', JSON.stringify({ at: now.toISOString(), ok: false, error: e.message }));
    console.error(`[FinStore] nightly backup failed: ${e.message}`);
    return null;
  }
}

export function autoSyncStatus() {
  const cfg = autoSyncConfig();
  const lastRun = getSetting('auto_sync_last') || null;
  let lastResult = null;
  try { lastResult = JSON.parse(getSetting('auto_sync_result') || 'null'); } catch { /* ignore */ }
  const due = lastDue(new Date(), cfg);
  const covered = lastRun && new Date(lastRun) >= due;
  const next = new Date(due);
  if (covered) next.setDate(next.getDate() + 1);
  // Overdue only means something when tick() would act on it. In demo mode, or
  // with nothing linked, it never will, and Settings used to say "within a
  // minute — catching up" forever.
  return { ...cfg, lastRun, lastResult, overdue: cfg.enabled && !covered && hasLinkedItems(), nextRun: cfg.enabled ? next.toISOString() : null };
}

export function startAutoSync() {
  setInterval(() => {
    nightlyBackup();
    tick().catch((e) => console.error('[FinStore] auto-sync tick:', e.message));
  }, 60_000);
  // Catch-up shortly after boot rather than a minute later — but not instantly,
  // so startup (db open, plaid init) isn't racing a full sync.
  setTimeout(() => tick().catch((e) => console.error('[FinStore] auto-sync boot:', e.message)), 5_000);
}
