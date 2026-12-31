import db, { getSetting, setSetting } from './db.js';
import { round2 } from './analytics.js';
import { badRequest } from './errors.js';

// The cash buffer: what the person wants left in the account at the low point
// before payday (forecast.js safeToSpend). On its own so the profile
// (profile.js) can read and set it without loading the forecast.
// One figure, kept in settings, applied in every currency. Unset, it is the old
// default, and the page says it's a default.
export const DEFAULT_BUFFER = 500;
export const MAX_BUFFER = 10_000_000;

export function cashBuffer() {
  const raw = getSetting('cash_buffer');
  const n = raw == null || raw === '' ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= MAX_BUFFER
    ? { amount: n, isDefault: false }
    : { amount: DEFAULT_BUFFER, isDefault: true };
}

// null puts the default back.
export function setCashBuffer(amount) {
  if (amount === null) {
    db.prepare(`DELETE FROM settings WHERE key = 'cash_buffer'`).run();
    return cashBuffer();
  }
  if (typeof amount !== 'number' || !Number.isFinite(amount)) throw badRequest('The buffer must be a number.');
  if (amount < 0 || amount > MAX_BUFFER) throw badRequest('The buffer must be between 0 and 10,000,000.');
  setSetting('cash_buffer', round2(amount));
  return cashBuffer();
}
