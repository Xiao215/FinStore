import express from 'express';
import db from '../db.js';
import { wrap } from '../http.js';
import { today, monthOf, primaryCurrency } from '../analytics.js';
import { badRequest } from '../errors.js';
import { realDate } from '../compare.js';
import { onlyKeys } from '../validate.js';
import { spendingMonth, spendingByMonth, comparePeriods, spendingYear, parseCurrency } from '../spending.js';
import { listRules, addRule, updateRule, deleteRule, categoryOptions, ruleTargetFor, RULE_EDIT } from '../rules.js';
import { search } from '../search.js';
import {
  updateTransaction, renameTransaction, splitTransaction, unsplitTransaction,
  addManualTransaction, deleteManualTransaction, reviewQueue, updateAccountMeta,
} from '../ledger.js';
import { KIND_LABELS } from '../classify.js';

// Spending, the transaction list, the corrections made to it, and search.

const router = express.Router();

// ---------- spending ----------
router.get('/api/spending/months', wrap(async (req, res) => {
  // At least one month: n=0 or n=-3 used to build "--4 months" into the SQL.
  const n = Math.min(Math.max(1, Math.floor(Number(req.query.n)) || 12), 24);
  res.json(spendingByMonth(n));
}));

router.get('/api/spending', wrap(async (req, res) => {
  res.json(spendingMonth(req.query.month || monthOf(today())));
}));

// Any period against another, by category (spending.js comparePeriods):
// ?from&to, then either ?vs=previous|year (like-for-like days, worked out
// here) or ?vsFrom&vsTo. Ranges are real dates, from ≤ to, three years at most.
router.get('/api/spending/compare', wrap(async (req, res) => {
  const { from, to, vs, vsFrom, vsTo } = req.query;
  res.json(comparePeriods({
    currency: parseCurrency(req.query.currency, primaryCurrency),
    from, to, vs: vs || 'previous', vsFrom, vsTo,
  }));
}));

// One year by month: ?year=2026, categories down and months across.
router.get('/api/spending/year', wrap(async (req, res) => {
  res.json(spendingYear({
    currency: parseCurrency(req.query.currency, primaryCurrency),
    year: req.query.year ?? today().slice(0, 4),
  }));
}));

// ---------- transactions ----------
router.get('/api/transactions', wrap(async (req, res) => {
  const { month, q, category, currency, account_id, kind } = req.query;
  // Clamped both ways: SQLite reads LIMIT -1 as "no limit at all".
  const limit = Math.min(Math.max(1, Math.floor(Number(req.query.limit)) || 100), 500);
  const offset = Math.min(Math.max(0, Math.floor(Number(req.query.offset)) || 0), Number.MAX_SAFE_INTEGER);
  const where = ['1=1'];
  const args = [];
  if (month) { where.push('substr(t.date, 1, 7) = ?'); args.push(month); }
  // Typed text, matched as typed: "100%" and "_" are not wildcards.
  if (q) {
    const p = `%${String(q).replace(/[\\%_]/g, '\\$&')}%`;
    where.push(`(t.name LIKE ? ESCAPE '\\' OR t.merchant LIKE ? ESCAPE '\\' OR t.display_name LIKE ? ESCAPE '\\' OR t.note LIKE ? ESCAPE '\\')`);
    args.push(p, p, p, p);
  }
  if (kind) { where.push('t.kind = ?'); args.push(String(kind)); }
  // A sub-category: the person's (subcategory) or the bank's detail under the
  // same primary, unless the person has filed the row under another sub.
  if (category) {
    // Other also holds rows with no category at all, as every spending view
    // files them (COALESCE(category, 'OTHER')), so its drill-down shows them.
    where.push(`(t.category = ? OR (? = 'OTHER' AND t.category IS NULL) OR t.subcategory = ? OR (t.subcategory IS NULL AND t.category_detail = ? AND substr(t.category_detail, 1, length(t.category) + 1) = t.category || '_'))`);
    args.push(category, category, category, category);
  }
  if (currency) { where.push('t.currency = ?'); args.push(currency); }
  if (account_id) { where.push('t.account_id = ?'); args.push(account_id); }
  // A date range and an amount range (the size of the row, in or out). Checked
  // rather than ignored: a typo here would quietly answer a wider question.
  const { from, to, min, max } = req.query;
  for (const [v, sql, label] of [[from, 't.date >= ?', 'from'], [to, 't.date <= ?', 'to']]) {
    if (v == null || v === '') continue;
    if (!realDate(v)) throw badRequest(`"${label}" must be a real date (YYYY-MM-DD).`);
    where.push(sql);
    args.push(String(v));
  }
  for (const [v, sql, label] of [[min, 'ABS(t.amount) >= ?', 'min'], [max, 'ABS(t.amount) <= ?', 'max']]) {
    if (v == null || v === '') continue;
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) throw badRequest(`"${label}" must be an amount of 0 or more.`);
    where.push(sql);
    args.push(n);
  }
  const rows = db.prepare(`
    SELECT t.*, COALESCE(a.alias, a.name) AS account_name, i.institution_name, i.is_manual AS account_is_manual,
      EXISTS (SELECT 1 FROM transactions c WHERE c.split_of = t.id) AS has_parts
    FROM transactions t JOIN accounts a ON a.id = t.account_id JOIN items i ON i.id = a.item_id
    WHERE ${where.join(' AND ')} ORDER BY t.date DESC, t.id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset);
  const total = db.prepare(`SELECT COUNT(*) AS n FROM transactions t WHERE ${where.join(' AND ')}`).get(...args).n;
  // What the whole filter adds up to, not just the page shown — per currency,
  // because "34 charges · $1,240" is the sentence a drill-down owes the figure
  // that was clicked, and a USD and a CAD row never share a total. Pending rows
  // are listed but not added, as in every total they could have been clicked
  // from: a charge still pending isn't counted until it posts.
  const sums = db.prepare(`
    SELECT t.currency, ROUND(SUM(t.amount), 2) AS net, COUNT(*) AS n
    FROM transactions t WHERE ${where.join(' AND ')} AND t.excluded = 0 AND t.pending = 0 GROUP BY t.currency`).all(...args);
  const categories = db.prepare(`SELECT DISTINCT category FROM transactions WHERE category IS NOT NULL ORDER BY category`).all().map((r) => r.category);
  res.json({ rows, total, sums, categories, kinds: KIND_LABELS });
}));

// ---------- categorisation rules ----------
router.get('/api/rules', wrap(async (req, res) => {
  res.json({
    rules: listRules(),
    categories: categoryOptions(),
    // Refunds matched to the charge they cancel — not rules, but the same kind
    // of correction, and the user should be able to see and undo them.
    reversals: db.prepare(`
      SELECT t.id, t.date, COALESCE(t.display_name, t.merchant, t.name) AS name, t.amount, t.currency, t.category, t.category_original
      FROM transactions t WHERE t.category_source = 'reversal' ORDER BY t.date DESC LIMIT 25`).all(),
  });
}));

// Recategorise from a transaction: `scope` decides whether this is a correction
// to one row or to a merchant that will keep arriving.
router.post('/api/transactions/:id/category', wrap(async (req, res) => {
  const { category, scope = 'merchant' } = req.body || {};
  if (!category) return res.status(400).json({ error: 'category is required' });
  // "transaction" is the older name for "one".
  if (!['one', 'transaction', 'merchant'].includes(scope)) return res.status(400).json({ error: 'Scope is "one" or "merchant".' });
  const target = ruleTargetFor(req.params.id);
  if (scope === 'merchant' && !target.merchantKey) {
    return res.status(400).json({ error: "This merchant's description has nothing stable to match on — recategorise just this transaction instead." });
  }
  const { rule, updated } = addRule(scope === 'merchant'
    ? { match_type: 'merchant', pattern: target.merchantKey, label: target.label, category }
    : { match_type: 'transaction', pattern: target.transactionId, label: target.label, category });
  res.json({ ok: true, rule, updated });
}));

// ---------- the person's edits ----------
router.patch('/api/transactions/:id', wrap(async (req, res) => {
  res.json(updateTransaction(req.params.id, req.body || {}));
}));
router.post('/api/transactions/:id/rename', wrap(async (req, res) => {
  res.json(renameTransaction(req.params.id, req.body || {}));
}));
router.post('/api/transactions/:id/split', wrap(async (req, res) => {
  res.json(splitTransaction(req.params.id, req.body || {}));
}));
router.delete('/api/transactions/:id/split', wrap(async (req, res) => {
  res.json(unsplitTransaction(req.params.id));
}));
router.post('/api/transactions', wrap(async (req, res) => {
  res.json(addManualTransaction(req.body || {}));
}));
router.delete('/api/transactions/:id', wrap(async (req, res) => {
  res.json(deleteManualTransaction(req.params.id));
}));
router.get('/api/review-queue', wrap(async (req, res) => {
  res.json(reviewQueue({ limit: Number(req.query.limit) || 100 }));
}));
// Nickname, role, and whether the account counts toward net worth and every
// balance total (`include_in_net_worth`, strictly true or false).
router.patch('/api/accounts/:id', wrap(async (req, res) => {
  const { alias, role, include_in_net_worth } = req.body || {};
  res.json(updateAccountMeta(Number(req.params.id), { alias, role, include_in_net_worth }));
}));

router.post('/api/rules', wrap(async (req, res) => {
  const { match_type, pattern, label, category, set_kind, set_name, amount_min, amount_max, account_id, direction } = req.body || {};
  res.json({ ok: true, ...addRule({ match_type, pattern, label, category, set_kind, set_name, amount_min, amount_max, account_id, direction }) });
}));

// Edit a rule in place (rules.js updateRule): its id, and so its place in
// the order rules run, stay.
router.put('/api/rules/:id', wrap(async (req, res) => {
  const body = onlyKeys(req.body, RULE_EDIT, 'rule', 'Send the rule as an object.');
  const id = String(req.params.id);
  if (!/^[1-9]\d{0,9}$/.test(id)) throw badRequest('Not a valid id.');
  res.json({ ok: true, ...updateRule(Number(id), body) });
}));

router.delete('/api/rules/:id', wrap(async (req, res) => {
  res.json({ ok: true, ...deleteRule(Number(req.params.id)) });
}));

// ---------- search ----------
router.get('/api/search', wrap(async (req, res) => {
  res.json(search(String(req.query.q || ''), { limit: Number(req.query.limit) || 8 }));
}));

export default router;
