#!/usr/bin/env node
// Take a copy of a FinStore database now.
//
//   node scripts/backup.js [production|sandbox|demo] [--reason manual|deploy]
//
// Safe while the server runs: the file is opened read-only and copied with
// VACUUM INTO, which reads one consistent snapshot. The copy lands beside the
// nightly ones (FINSTORE_BACKUP_DIR) with the same naming and retention.
import fs from 'fs';
import Database from 'better-sqlite3';
import { dbPath, DB_FILES } from '../server/config.js';
import { snapshotDatabase, parseArgs } from '../server/backup.js';

let parsed;
try { parsed = parseArgs(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exit(2); }
const { flags, positional } = parsed;
const reason = flags.reason || 'manual';
const mode = positional[0] || 'production';

if (!DB_FILES[mode]) {
  console.error(`Unknown database "${mode}". One of: ${Object.keys(DB_FILES).join(', ')}.`);
  process.exit(2);
}
if (!['manual', 'deploy'].includes(reason)) {
  console.error('--reason must be manual or deploy.');
  process.exit(2);
}
const file = dbPath(mode);
if (!fs.existsSync(file)) {
  // Nothing to copy is not a failure for the deploy script: a first install has
  // no database yet.
  console.log(`No ${mode} database at ${file}; nothing to back up.`);
  process.exit(0);
}
const conn = new Database(file, { readonly: true, fileMustExist: true });
try {
  console.log(snapshotDatabase(conn, mode, reason));
} finally {
  conn.close();
}
