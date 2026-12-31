#!/usr/bin/env node
// Put a backup back in place of the live database.
//
//   node scripts/restore.js <backup.db> [--mode production|sandbox|demo]
//
// Stop FinStore first (systemctl stop finstore, or Ctrl-C the dev server): a
// running server holds the old file open and would keep writing to it. This
// script checks, and refuses while /api/health still answers.
//
// The database being replaced is copied first (reason "restore"), so a restore
// of the wrong file is itself one restore away from undone.
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { dbPath, DB_FILES, DATA_DIR } from '../server/config.js';
import { snapshotDatabase, parseArgs } from '../server/backup.js';
import { loopbackApi } from '../server/security.js';

const fail = (msg) => { console.error(msg); process.exit(1); };
let parsed;
try { parsed = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(2); }
const { flags, positional } = parsed;
const source = positional[0];
if (!source) fail('Usage: node scripts/restore.js <backup.db> [--mode production|sandbox|demo]');
if (!fs.existsSync(source)) fail(`No such file: ${source}`);

// The backup's own name says which environment it came from; --mode overrides.
const named = /^finstore-(production|sandbox|demo)-/.exec(path.basename(source))?.[1];
const mode = flags.mode || named;
if (!Object.hasOwn(DB_FILES, mode ?? '')) fail(`Say which database this replaces: --mode ${Object.keys(DB_FILES).join('|')}.`);

async function serverRunning() {
  try {
    const r = await fetch(`${loopbackApi()}/api/health`, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch {
    return false;
  }
}

if (await serverRunning()) fail('FinStore is running. Stop it first (sudo systemctl stop finstore), then run this again.');

// The file must be a whole, readable FinStore database before anything moves.
let check;
try {
  check = new Database(source, { readonly: true, fileMustExist: true });
  const ok = check.pragma('integrity_check', { simple: true });
  if (ok !== 'ok') fail(`${source} is damaged (${ok}); not restoring it.`);
  const hasItems = check.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'items'`).get().n;
  if (!hasItems) fail(`${source} isn't a FinStore database.`);
} catch (e) {
  fail(`Can't read ${source}: ${e.message}`);
} finally {
  check?.close();
}

const target = dbPath(mode);
fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
if (fs.existsSync(target)) {
  const live = new Database(target, { fileMustExist: true });
  try {
    // Folds any -wal into the copy, so the safety copy is complete.
    console.log(`Current ${mode} database saved to ${snapshotDatabase(live, mode, 'restore')}`);
  } finally {
    live.close();
  }
}
const tmp = `${target}.${process.pid}.restoring`;
try {
  fs.copyFileSync(source, tmp);
  fs.chmodSync(tmp, 0o600);
  // Leftover -wal/-shm belong to the file being replaced; next to the restored
  // one they would be replayed into it.
  for (const suffix of ['-wal', '-shm']) {
    try { fs.unlinkSync(target + suffix); } catch { /* absent */ }
  }
  fs.renameSync(tmp, target);
} catch (e) {
  fs.rmSync(tmp, { force: true });
  throw e;
}
console.log(`Restored ${source} → ${target}. Start FinStore again.`);
