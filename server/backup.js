import fs from 'fs';
import path from 'path';
import { BACKUP_DIR } from './config.js';

// Copies of the database, taken while it is open. VACUUM INTO writes a
// consistent, compacted copy in one statement — no pausing writers, no second
// tool — and the copy is a normal SQLite file that opens on its own.
//
// Copies carry bank access tokens, so the directory is 0700 and each file 0600.
// They are the only thing that survives a dead SD card once something pulls
// them off the machine (see scripts/pull-backups.sh).

const KEEP = { nightly: 14, migrate: 5, deploy: 10, manual: 10, restore: 5 };
const NAME = /^finstore-(production|sandbox|demo)-(\d{8}-\d{6})-([a-z]+)\.db$/;

const stampOf = (d = new Date()) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '').replace('T', '-');

export function snapshotDatabase(conn, mode, reason = 'manual', { dir = BACKUP_DIR, now = new Date() } = {}) {
  if (!Object.hasOwn(KEEP, reason)) throw new Error(`unknown backup reason: ${reason}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let file = path.join(dir, `finstore-${mode}-${stampOf(now)}-${reason}.db`);
  // Two copies in the same second (a deploy right after a migration) must not
  // collide: VACUUM INTO refuses to overwrite.
  for (let n = 1; fs.existsSync(file); n++) file = path.join(dir, `finstore-${mode}-${stampOf(new Date(now.getTime() + n * 1000))}-${reason}.db`);
  // Written under a PID-scoped name and renamed when whole, so concurrent
  // processes never clobber each other and a copy cut short never looks whole.
  const partial = `${file}.${process.pid}.partial`;
  sweepPartials(dir, new Date());
  fs.rmSync(partial, { force: true });
  try {
    conn.prepare('VACUUM INTO ?').run(partial);
    fs.chmodSync(partial, 0o600);
    fs.renameSync(partial, file);
  } catch (e) {
    fs.rmSync(partial, { force: true });
    throw e;
  }
  prune(mode, reason, dir);
  return file;
}

// A .partial left by a power cut never becomes a backup; clear any over an
// hour old (a copy in progress elsewhere is younger than that).
function sweepPartials(dir, now) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const n of names) {
    if (!n.endsWith('.partial')) continue;
    const f = path.join(dir, n);
    try { if (now.getTime() - fs.statSync(f).mtimeMs > 3600_000) fs.rmSync(f, { force: true }); } catch { /* gone */ }
  }
}

export function listBackups({ dir = BACKUP_DIR, mode = null } = {}) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names
    .map((name) => {
      const m = NAME.exec(name);
      if (!m || (mode && m[1] !== mode)) return null;
      const s = m[2];
      const at = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}Z`;
      const file = path.join(dir, name);
      let bytes;
      try { bytes = fs.statSync(file).size; } catch { return null; }
      return { file, name, mode: m[1], at, reason: m[3], bytes };
    })
    .filter(Boolean)
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}

// Erase means erase: copies of an erased ledger would still hold its bank
// tokens and every transaction. Copies already pulled off the machine are the
// person's to delete.
export function deleteBackups(mode, { dir = BACKUP_DIR } = {}) {
  let n = 0;
  for (const b of listBackups({ dir, mode })) {
    try { fs.unlinkSync(b.file); n++; } catch { /* already gone */ }
  }
  return n;
}

function prune(mode, reason, dir) {
  const same = listBackups({ dir, mode }).filter((b) => b.reason === reason);
  for (const b of same.slice(KEEP[reason])) {
    try { fs.unlinkSync(b.file); } catch { /* already gone */ }
  }
}

// When the backups last left this machine. scripts/pull-backups.sh writes
// OFFSITE_MARKER here (as the finstore user) after copies reach the Mac and
// pass an integrity check: its time is the pull, its text the newest copy
// pulled. Until that happens there is no off-machine copy at all.
export const OFFSITE_MARKER = '.offsite';
export function offsiteCopy({ dir = BACKUP_DIR } = {}) {
  const file = path.join(dir, OFFSITE_MARKER);
  try {
    const at = fs.statSync(file).mtime.toISOString();
    const newest = fs.readFileSync(file, 'utf8').split('\n')[0].trim();
    return { at, newest: NAME.test(newest) ? newest : null };
  } catch {
    return null;
  }
}

// What the status line says about copies, from one directory listing.
// Overdue looks at nightly copies only: a deploy or manual copy doesn't mean
// the nightly job still runs.
const DAY_AND_A_HALF = 36 * 3600_000;
const OFFSITE_LIMIT = 3 * 24 * 3600_000;
export function backupStatus(mode, { dir = BACKUP_DIR, now = Date.now(), hosted = false, realData = false } = {}) {
  const list = listBackups({ dir, mode });
  const nightly = list.find((b) => b.reason === 'nightly');
  const offsite = hosted ? offsiteCopy({ dir }) : null;
  return {
    lastBackup: list[0]?.at || null,
    backupOverdue: realData && (!nightly || now - Date.parse(nightly.at) > DAY_AND_A_HALF),
    // Hosted only: on a laptop the copies already sit on the machine the
    // person backs up.
    offsite,
    offsiteOverdue: hosted && realData && (!offsite || now - Date.parse(offsite.at) > OFFSITE_LIMIT),
  };
}

// One nightly copy per calendar day (UTC date of the stamp is close enough:
// the point is "at most one a day, at least one a day while running").
export function needsNightly(mode, { dir = BACKUP_DIR, now = new Date() } = {}) {
  const last = listBackups({ dir, mode }).find((b) => b.reason === 'nightly');
  return !last || last.at.slice(0, 10) < now.toISOString().slice(0, 10);
}

// `--name value` flags and bare words, for the two scripts that wrap this
// module. A flag with no value is an error rather than eating the next word.
export function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { positional.push(a); continue; }
    const v = argv[i + 1];
    if (v == null || v.startsWith('--')) throw new Error(`${a} needs a value`);
    flags[a.slice(2)] = v;
    i++;
  }
  return { flags, positional };
}
