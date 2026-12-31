import db, { activeDbMode } from './db.js';
import { badRequest, notFound } from './errors.js';
import { onlyKeys as checkKeys } from './validate.js';

// Categories, in one place. The server's labels, the web app's labels and the
// recategorise list used to be three copies; now the built-in set lives here
// and everything else (GET /api/categories, categoryLabel in analytics.js,
// categoryOptions in rules.js) reads it.
//
// Three kinds of category:
//   built-in   the bank feed's primary categories. Can't be renamed or deleted.
//   bank sub   the feed's detailed category (category_detail), shown under its
//              primary when a transaction uses it: FOOD_AND_DRINK_COFFEE is a
//              sub-category of FOOD_AND_DRINK. Read-only.
//   user       made by the person (user_categories, migration 5): a top-level
//              category of their own, or a sub-category under a built-in or a
//              top-level one of theirs. Keys are fixed when made; renaming
//              changes the label only.
//
// A transaction's `category` is always a top-level key, so every total by
// category keeps adding up; a sub-category rides in `subcategory`. A rule,
// split or hand-added row that names a sub-category files the row under its
// parent and the sub-category together (resolveCategory).

export const BUILTIN = [
  { key: 'FOOD_AND_DRINK', label: 'Food & drink' },
  { key: 'GENERAL_MERCHANDISE', label: 'Shopping' },
  { key: 'TRANSPORTATION', label: 'Transport' },
  { key: 'ENTERTAINMENT', label: 'Entertainment' },
  { key: 'TRAVEL', label: 'Travel' },
  { key: 'RENT_AND_UTILITIES', label: 'Rent & utilities' },
  { key: 'GENERAL_SERVICES', label: 'Services' },
  { key: 'PERSONAL_CARE', label: 'Personal care' },
  { key: 'MEDICAL', label: 'Medical' },
  { key: 'HOME_IMPROVEMENT', label: 'Home' },
  { key: 'GOVERNMENT_AND_NON_PROFIT', label: 'Gov & non-profit' },
  { key: 'BANK_FEES', label: 'Bank fees' },
  { key: 'LOAN_PAYMENTS', label: 'Loan payments' },
  { key: 'LOAN_DISBURSEMENTS', label: 'Loan disbursements' },
  { key: 'TRANSFER_IN', label: 'Transfers in' },
  { key: 'TRANSFER_OUT', label: 'Transfers out' },
  { key: 'INCOME', label: 'Income' },
  { key: 'OTHER', label: 'Other' },
];
const BUILTIN_LABEL = Object.fromEntries(BUILTIN.map((c) => [c.key, c.label]));
export const isBuiltin = (key) => Object.hasOwn(BUILTIN_LABEL, key);

const LABEL_MAX = 40;
const KEY_MAX = 64;

const pretty = (key) => {
  const s = String(key).replace(/_/g, ' ').toLowerCase().trim();
  return s ? s[0].toUpperCase() + s.slice(1) : 'Other';
};

const userRows = () => db.prepare('SELECT key, label, parent, created_at FROM user_categories ORDER BY label COLLATE NOCASE').all();

// The bank's detailed category under its primary: the part after the
// primary's key, or null when it doesn't sit under one.
function bankSubOf(detail) {
  if (!detail) return null;
  const parent = BUILTIN.find((c) => detail.startsWith(`${c.key}_`));
  return parent ? { key: detail, parent: parent.key, label: pretty(detail.slice(parent.key.length + 1)) } : null;
}

// Labels are read for every row of every report, so the user's few are cached,
// per database (login and logout swap it), and dropped on every write here.
let labelCache = null;
const userLabels = () => {
  const mode = activeDbMode();
  if (!labelCache || labelCache.mode !== mode) labelCache = { mode, map: new Map(userRows().map((r) => [r.key, r])) };
  return labelCache.map;
};
const invalidate = () => { labelCache = null; };

export function categoryLabel(key) {
  if (!key) return 'Other';
  if (isBuiltin(key)) return BUILTIN_LABEL[key];
  const mine = userLabels().get(key);
  if (mine) return mine.label;
  const sub = bankSubOf(key);
  return sub ? sub.label : pretty(key);
}

// A key named by a rule, a split or a hand-added row, as what goes on the
// transaction: { category: the top-level key, subcategory: the sub or null }.
// A key FinStore doesn't know is kept as a top-level category, as before.
export function resolveCategory(key) {
  if (key == null || key === '') return { category: null, subcategory: null };
  const mine = userLabels().get(key);
  if (mine?.parent) return { category: mine.parent, subcategory: key };
  if (mine || isBuiltin(key)) return { category: key, subcategory: null };
  const sub = bankSubOf(key);
  if (sub) return { category: sub.parent, subcategory: key };
  return { category: key, subcategory: null };
}

// The whole tree, for every picker and the settings card:
//   [{ key, label, source: 'builtin'|'user'|'data', parent: null,
//      subcategories: [{ key, label, source: 'bank'|'user', parent }] }]
// 'data' is a category some row carries that is neither built in nor made
// here (an old import, a rule from before); it is listed so it can be picked.
export function listCategories() {
  const users = userRows();
  const top = new Map();
  for (const c of BUILTIN) top.set(c.key, { key: c.key, label: c.label, source: 'builtin', parent: null, subcategories: [] });
  for (const u of users.filter((r) => !r.parent)) top.set(u.key, { key: u.key, label: u.label, source: 'user', parent: null, subcategories: [] });
  const used = db.prepare('SELECT DISTINCT category FROM transactions WHERE category IS NOT NULL').all().map((r) => r.category);
  const userKeys = new Set(users.map((u) => u.key));
  for (const k of used) {
    if (!top.has(k) && !userKeys.has(k)) top.set(k, { key: k, label: categoryLabel(k), source: 'data', parent: null, subcategories: [] });
  }
  const details = db.prepare('SELECT DISTINCT category_detail AS d FROM transactions WHERE category_detail IS NOT NULL').all();
  for (const { d } of details) {
    const sub = bankSubOf(d);
    if (sub && top.has(sub.parent)) top.get(sub.parent).subcategories.push({ ...sub, source: 'bank' });
  }
  for (const u of users.filter((r) => r.parent)) {
    if (top.has(u.parent)) top.get(u.parent).subcategories.push({ key: u.key, label: u.label, source: 'user', parent: u.parent });
  }
  const byLabel = (a, b) => a.label.localeCompare(b.label);
  return [...top.values()].sort(byLabel).map((c) => ({ ...c, subcategories: c.subcategories.sort(byLabel) }));
}

// Every top-level key: what categoryOptions() has always returned.
export const topLevelKeys = () => listCategories().map((c) => c.key).sort();

const cleanLabel = (label) => {
  if (typeof label !== 'string') throw badRequest('A category name is text.');
  const clean = label.trim().replace(/\s+/g, ' ');
  if (!clean) throw badRequest('A category needs a name.');
  if (clean.length > LABEL_MAX) throw badRequest(`A category name is at most ${LABEL_MAX} characters.`);
  return clean;
};

// No two categories side by side with the same name: a picker couldn't tell
// them apart.
function assertFreeLabel(label, parent, exceptKey = null) {
  const siblings = parent
    ? listCategories().find((c) => c.key === parent)?.subcategories || []
    : listCategories();
  const taken = siblings.find((c) => c.key !== exceptKey && c.label.toLowerCase() === label.toLowerCase());
  if (taken) throw badRequest(`There is already a category called "${taken.label}" there.`);
}

const newKey = (label) => {
  const slug = label.toUpperCase().normalize('NFKD').replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, KEY_MAX - 12) || 'CATEGORY';
  const base = `USER_${slug}`;
  let key = base;
  for (let n = 2; isBuiltin(key) || db.prepare('SELECT 1 FROM user_categories WHERE key = ?').get(key)
    || db.prepare('SELECT 1 FROM transactions WHERE category = ? OR subcategory = ? LIMIT 1').get(key, key); n++) key = `${base}_${n}`;
  return key;
};

const ALLOWED = { create: ['label', 'parent'], update: ['label'] };
const onlyKeys = (body, allowed) => checkKeys(body, allowed, null, 'Send the category as an object.');

export function createCategory(body) {
  onlyKeys(body, ALLOWED.create);
  const label = cleanLabel(body.label);
  let parent = body.parent ?? null;
  if (parent !== null) {
    if (typeof parent !== 'string') throw badRequest('A parent is a category key.');
    const p = userLabels().get(parent);
    if (!isBuiltin(parent) && !p) throw badRequest(`No category "${parent}" to put this under.`);
    if (p?.parent) throw badRequest('Sub-categories go one level deep: pick a top-level category as the parent.');
  }
  assertFreeLabel(label, parent);
  const key = newKey(label);
  db.prepare('INSERT INTO user_categories (key, label, parent) VALUES (?, ?, ?)').run(key, label, parent);
  invalidate();
  return { key, label, parent, source: 'user' };
}

const userCategory = (key) => {
  const row = db.prepare('SELECT * FROM user_categories WHERE key = ?').get(key);
  if (row) return row;
  if (isBuiltin(key) || bankSubOf(key)) throw badRequest('Built-in categories can’t be changed or deleted.');
  throw notFound('No such category.');
};

export function renameCategory(key, body) {
  onlyKeys(body, ALLOWED.update);
  const row = userCategory(key);
  const label = cleanLabel(body.label);
  assertFreeLabel(label, row.parent, key);
  db.prepare('UPDATE user_categories SET label = ? WHERE key = ?').run(label, key);
  invalidate();
  return { key, label, parent: row.parent, source: 'user' };
}

// Deleting a category files what was under it one level up: a sub-category's
// rows and rules go to its parent; a top-level category's rules stop setting a
// category (and a rule left with nothing to do goes), and rows filed under it
// by hand go to Other. Its sub-categories go with it, and with their parent
// gone there is no level up to file them under: they are treated as top-level
// ones, so their rules stop setting a category too (never one pointing at the
// deleted parent, which would bring it back as a category nobody can delete).
// Budgets for any of them go.
// `reapply` re-runs the rules (rules.js passes applyAllRules, so this module
// needn't import it).
export function deleteCategory(key, { reapply } = {}) {
  const row = userCategory(key);
  const gone = [row, ...db.prepare('SELECT * FROM user_categories WHERE parent = ?').all(key)];
  const goneKeys = new Set(gone.map((c) => c.key));
  db.transaction(() => {
    for (const c of gone) {
      // A sub-category whose parent stays: one level up is the parent.
      if (c.parent && !goneKeys.has(c.parent)) {
        db.prepare('UPDATE category_rules SET category = ? WHERE category = ?').run(c.parent, c.key);
        db.prepare('UPDATE transactions SET subcategory = NULL WHERE subcategory = ?').run(c.key);
      } else {
        db.prepare('UPDATE category_rules SET category = NULL WHERE category = ?').run(c.key);
        db.prepare('DELETE FROM category_rules WHERE category IS NULL AND set_kind IS NULL AND set_name IS NULL').run();
        db.prepare(`UPDATE transactions SET category = 'OTHER', subcategory = NULL WHERE category = ? AND (category_source IS NULL OR category_source = 'reversal')`).run(c.key);
        // Where a rule's undo would put the row back: not a category that's gone.
        db.prepare(`UPDATE transactions SET category_original = 'OTHER' WHERE category_original = ?`).run(c.key);
        db.prepare('UPDATE transactions SET subcategory = NULL WHERE subcategory = ?').run(c.key);
      }
      db.prepare('DELETE FROM budgets WHERE category = ?').run(c.key);
      db.prepare('DELETE FROM user_categories WHERE key = ?').run(c.key);
    }
  })();
  invalidate();
  if (reapply) reapply();
  return { deleted: gone.map((c) => c.key) };
}
