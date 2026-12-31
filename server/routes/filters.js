import express from 'express';
import db from '../db.js';
import { wrap } from '../http.js';
import { realDate } from '../compare.js';
import { KIND_LABELS } from '../classify.js';
import { badRequest, notFound } from '../errors.js';
import { onlyKeys, isPlainObject, hasKey } from '../validate.js';

// Saved filters on Transactions: a name and a set of filter values, kept in
// `saved_filters` (migration 9) so they follow the ledger, not the browser.
//
//   GET    /api/filters        every saved filter, oldest first
//   POST   /api/filters        { name, filter } → the saved filter; Undo of
//                               a delete also sends the deleted filter's
//                               { id, created_at }, so it comes back in its
//                               old place (the list is in id order)
//   DELETE /api/filters/:id    → the deleted filter, so the page can undo
//
// The filter is the same vocabulary /api/transactions reads, checked value by
// value: a saved filter is applied with one click, and a value the list can't
// read would apply as "nothing matches" with no way to tell why.

export const MAX_FILTERS = 50;
export const NAME_MAX = 60;

const isMonth = (v) => typeof v === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);
const isAmount = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1e9;

// Each key the list understands, and what its value must be.
export const FILTER_CHECKS = {
  q: [(v) => typeof v === 'string' && v.trim().length >= 1 && v.length <= 100, 'Search text is 1 to 100 characters.'],
  account_id: [(v) => Number.isInteger(v) && v > 0 && v <= 2 ** 31 - 1, 'An account is a whole-number id.'],
  category: [(v) => typeof v === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(v), 'A category is a category key, like FOOD_AND_DRINK.'],
  kind: [(v) => typeof v === 'string' && hasKey(KIND_LABELS, v), `A kind is one of ${Object.keys(KIND_LABELS).join(', ')}.`],
  currency: [(v) => typeof v === 'string' && /^[A-Z]{3}$/.test(v), 'A currency is a three-letter code, like USD.'],
  month: [isMonth, 'A month is written YYYY-MM.'],
  from: [realDate, 'A start date is a real date (YYYY-MM-DD).'],
  to: [realDate, 'An end date is a real date (YYYY-MM-DD).'],
  min: [isAmount, 'A smallest amount is a number from 0 to 1,000,000,000.'],
  max: [isAmount, 'A largest amount is a number from 0 to 1,000,000,000.'],
};
export const FILTER_KEYS = Object.keys(FILTER_CHECKS);

/** A filter set from a request, checked key by key and as a whole. */
export function checkFilter(filter) {
  if (!isPlainObject(filter)) throw badRequest('A filter is an object of filter values.');
  onlyKeys(filter, FILTER_KEYS, 'filter');
  const keys = Object.keys(filter);
  if (!keys.length) throw badRequest('Set at least one filter before saving it.');
  for (const k of keys) {
    const [ok, message] = FILTER_CHECKS[k];
    if (!ok(filter[k])) throw badRequest(message);
  }
  if (filter.month && (filter.from || filter.to)) throw badRequest('Pick a month or a date range, not both.');
  if (filter.from && filter.to && filter.from > filter.to) throw badRequest('The date range starts after it ends.');
  if (filter.min != null && filter.max != null && filter.min > filter.max) throw badRequest('The smallest amount is more than the largest.');
  // Stored in a fixed key order, so the same filter always reads the same.
  return Object.fromEntries(FILTER_KEYS.filter((k) => Object.hasOwn(filter, k)).map((k) => [k, filter[k]]));
}

function checkName(name) {
  if (typeof name !== 'string') throw badRequest('A saved filter needs a name.');
  const clean = name.trim().replace(/\s+/g, ' ');
  if (!clean) throw badRequest('A saved filter needs a name.');
  if (clean.length > NAME_MAX) throw badRequest(`A saved filter's name is at most ${NAME_MAX} characters.`);
  return clean;
}

const read = (r) => ({ id: r.id, name: r.name, filter: JSON.parse(r.filter), created_at: r.created_at });

export const listFilters = () => db.prepare('SELECT * FROM saved_filters ORDER BY id').all().map(read);

const validId = (v) => Number.isInteger(v) && v > 0 && v <= 2 ** 31 - 1;
const STAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

export function saveFilter(body) {
  onlyKeys(body, ['name', 'filter', 'id', 'created_at'], 'saved filter', 'Send the saved filter as an object.');
  const name = checkName(body.name);
  const filter = checkFilter(body.filter);
  if (body.id != null && !validId(body.id)) throw badRequest('Not a valid id.');
  if (body.created_at != null && !(typeof body.created_at === 'string' && STAMP.test(body.created_at))) {
    throw badRequest('created_at is a time, YYYY-MM-DD HH:MM:SS.');
  }
  return db.transaction(() => {
    if (db.prepare('SELECT COUNT(*) AS n FROM saved_filters').get().n >= MAX_FILTERS) {
      throw badRequest(`You can keep at most ${MAX_FILTERS} saved filters. Delete one first.`);
    }
    if (db.prepare('SELECT 1 FROM saved_filters WHERE name = ? COLLATE NOCASE').get(name)) {
      throw badRequest(`There is already a saved filter called "${name}".`);
    }
    // Put back where it was when its old id is still free; otherwise last.
    const back = body.id != null && !db.prepare('SELECT 1 FROM saved_filters WHERE id = ?').get(body.id);
    const id = db.prepare(`INSERT INTO saved_filters (id, name, filter, created_at)
      VALUES (?, ?, ?, COALESCE(?, datetime('now')))`)
      .run(back ? body.id : null, name, JSON.stringify(filter), back ? body.created_at ?? null : null).lastInsertRowid;
    return read(db.prepare('SELECT * FROM saved_filters WHERE id = ?').get(id));
  })();
}

export function deleteFilter(rawId) {
  const s = String(rawId ?? '');
  if (!/^[1-9]\d{0,9}$/.test(s) || Number(s) > 2 ** 31 - 1) throw badRequest('Not a valid id.');
  const row = db.prepare('SELECT * FROM saved_filters WHERE id = ?').get(Number(s));
  if (!row) throw notFound('No saved filter with that id.');
  db.prepare('DELETE FROM saved_filters WHERE id = ?').run(row.id);
  return read(row);
}

const router = express.Router();

router.get('/api/filters', wrap(async (req, res) => res.json({ filters: listFilters(), max: MAX_FILTERS })));
router.post('/api/filters', wrap(async (req, res) => res.json({ filter: saveFilter(req.body) })));
router.delete('/api/filters/:id', wrap(async (req, res) => res.json({ ok: true, filter: deleteFilter(req.params.id) })));

export default router;
