import { badRequest } from './errors.js';

// Small checks every module that takes a request body needs, kept in one place
// so each one doesn't grow its own slightly different copy.

// The tax countries FinStore knows: the profile's tax residence, the limits
// files and the tax helper all mean the same two.
export const COUNTRIES = ['US', 'CA'];

export const isPlainObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v);

/**
 * Whether `key` is one of `table`'s own entries. An allow-list kept as an
 * object must be asked this way: `table[key]` is truthy for "constructor",
 * "toString" and "__proto__" on every object.
 */
export const hasKey = (table, key) => table != null && (typeof key === 'string' || typeof key === 'number') && Object.hasOwn(table, key);

/**
 * Refuse a body that isn't an object, or that names a field outside `allowed`.
 * `what` names the thing in the message ("Unknown profile field …").
 */
export function onlyKeys(obj, allowed, what = null, notObject = 'Send an object.') {
  if (!isPlainObject(obj)) throw badRequest(notObject);
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) throw badRequest(what ? `Unknown ${what} field "${k}".` : `Unknown field "${k}".`);
  }
  return obj;
}

// Names that mean something to every JavaScript object. A key taken from a
// request and used to index a stored object must never be one of them.
const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);
export const isReservedKey = (k) => RESERVED.has(String(k));

/**
 * Parse a strict positive integer ID from route params or body.
 */
export function parsePositiveInt(raw, label = 'id') {
  if (typeof raw === 'number') {
    if (Number.isSafeInteger(raw) && raw > 0) return raw;
    throw badRequest(`Invalid ${label}.`);
  }
  if (typeof raw === 'string' && /^[1-9]\d*$/.test(raw.trim())) {
    const n = Number(raw.trim());
    if (Number.isSafeInteger(n)) return n;
  }
  throw badRequest(`Invalid ${label}.`);
}

/**
 * Strict finite number parser: rejects booleans, arrays, objects, and blank
 * strings (unlike raw `Number(v)` where `Number([]) === 0` and `Number(true) === 1`).
 */
export function strictNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

/**
 * A currency from a request: three capital letters, or `fallback()` when the
 * request names none. A repeated parameter (an array), a lowercase code or
 * anything else is refused rather than passed on to a query.
 */
export function parseCurrency(c, fallback) {
  if (c == null || c === '') return fallback();
  if (typeof c !== 'string' || !/^[A-Z]{3}$/.test(c)) throw badRequest('A currency is a three-letter code, like USD.');
  return c;
}

/**
 * Every /api query value is one plain string. A repeated parameter arrives as
 * an array (?month=a&month=b) and a bracketed one as an object (?a[b]=1); passed
 * on, either reaches SQL as extra bind values and fails as a 500. `month` and
 * `currency` mean the same thing on every route that takes them, so they are
 * checked here once.
 */
export function queryGuard(req, res, next) {
  const refuse = (error) => res.status(400).json({ error });
  for (const [k, v] of Object.entries(req.query || {})) {
    if (typeof v !== 'string') return refuse(`"${k}" must be given once, as plain text.`);
  }
  const { month, currency } = req.query || {};
  if (month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return refuse('month is a month like 2026-11.');
  if (currency && !/^[A-Z]{3}$/.test(currency)) return refuse('A currency is a three-letter code, like USD.');
  next();
}
