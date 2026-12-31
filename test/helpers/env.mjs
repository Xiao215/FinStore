// Shared isolated test environment setup.
//
// Creates a dedicated temp directory for SQLite databases and key files so
// tests never touch the workspace's data/ or .env, and cleans up on exit.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function setupTestEnv({ prefix = 'finstore-test-' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  process.env.FINSTORE_DB_DIR = dir;
  process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
  process.env.PLAID_CLIENT_ID = '';
  process.env.PLAID_SECRET = '';
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  process.on('exit', cleanup);
  return { dir, cleanup };
}
