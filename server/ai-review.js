import db from './db.js';
import { badRequest } from './errors.js';
import { onlyKeys } from './validate.js';
import { KINDS, REVIEW_REASONS } from './classify.js';
import { listCategories } from './categories.js';
import { safeLabel, accountKind } from './ai-redact.js';

// Suggestions for the review queue: for rows FinStore wasn't sure of, the
// model proposes what the row is (a kind) and a category, with a one-line
// reason. It sees only the row as the scrubber leaves it — a merchant
// description, which way the money went, the amount, what kind of account,
// FinStore's current reading and why the row was flagged — and the person's own
// category list. No dates, no ids (rows are numbered for the request), no
// account names.
//
// Nothing here writes. A suggestion is shown; the person accepts it, which goes
// through the ordinary ledger edits (PATCH /api/transactions/:id and
// POST /api/transactions/:id/category), or dismisses it. Whatever the model
// answers outside the lists it was given is dropped here, before anyone sees it.

export const REVIEW_BATCH_MAX = 20;
const REVIEW_TIMEOUT_MS = 90_000;
const REASON_MAX = 140;

const KIND_MEANINGS = {
  spend: 'money spent on goods or services',
  income: 'pay, interest or similar money earned',
  transfer: 'money moving between the person\'s own accounts',
  card_payment: 'paying off a credit card',
  refund: 'money back from a merchant for an earlier purchase',
  reimbursement: 'a person paying them back for something',
  investment: 'money into or out of an investment account',
  ignore: 'not counted anywhere',
};

// The person's categories: every top-level one and the sub-categories they
// made. The bank's own detailed categories stay out: there are dozens.
export function reviewCategories() {
  const out = [];
  for (const c of listCategories()) {
    out.push({ key: c.key, label: c.label });
    for (const s of c.subcategories) if (s.source === 'user') out.push({ key: s.key, label: `${c.label} › ${s.label}` });
  }
  return out;
}

// Rows still in the queue, in the order asked. A split that no longer adds up
// is answered by fixing the split, so it is never offered.
function queueRows(ids) {
  const get = db.prepare(`
    SELECT t.id, t.name, t.merchant, t.display_name, t.amount, t.currency, t.kind, t.category, t.subcategory,
           t.review_reason, a.type AS account_type, a.subtype AS account_subtype
    FROM transactions t JOIN accounts a ON a.id = t.account_id
    WHERE t.id = ? AND t.review_reason IS NOT NULL AND t.review_reason <> 'split_mismatch'
      AND t.pending = 0 AND t.excluded = 0`);
  return ids.map((id) => get.get(id)).filter(Boolean);
}

function parseBody(body) {
  onlyKeys(body ?? {}, ['ids', 'dryRun'], 'review suggestion');
  const { ids, dryRun = false } = body ?? {};
  if (!Array.isArray(ids) || !ids.length) throw badRequest('Send ids: the review-queue rows to suggest for.');
  if (ids.length > REVIEW_BATCH_MAX) throw badRequest(`At most ${REVIEW_BATCH_MAX} rows at once.`);
  if (!ids.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 200)) throw badRequest('Each id is a transaction id.');
  if (typeof dryRun !== 'boolean') throw badRequest('dryRun is true or false.');
  return { ids: [...new Set(ids)], dryRun };
}

export function reviewMessages(rows, categories = reviewCategories()) {
  return [
    {
      role: 'system',
      content: `You help a personal finance app sort transactions it wasn't sure about. For each row, say what it is (one kind) and which category it belongs in, using only the keys listed. Kinds: ${KINDS.map((k) => `${k} (${KIND_MEANINGS[k]})`).join('; ')}. Give one short reason per row, at most 12 words. Leave out any row you can't judge from what is given.`,
    },
    {
      role: 'user',
      content: JSON.stringify({
        categories,
        rows: rows.map((r, n) => ({
          row: n,
          description: safeLabel(r.display_name, r.merchant || r.name),
          direction: r.amount < 0 ? 'in' : 'out',
          amount: Math.abs(r.amount),
          currency: r.currency,
          account: accountKind({ type: r.account_type, subtype: r.account_subtype }),
          current_kind: r.kind || null,
          current_category: r.subcategory || r.category || null,
          flagged_because: REVIEW_REASONS[r.review_reason] || r.review_reason,
        })),
      }),
    },
  ];
}

const reviewSchema = (categories) => ({
  type: 'object',
  properties: {
    suggestions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          row: { type: 'integer' },
          kind: { type: 'string', enum: KINDS },
          category: { type: 'string', enum: categories.map((c) => c.key) },
          reason: { type: 'string' },
        },
        required: ['row', 'kind', 'category', 'reason'],
      },
    },
  },
  required: ['suggestions'],
});

const oneLine = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, REASON_MAX);

/**
 * Keeps only answers about a row that was asked for, once each, with a kind
 * FinStore has and a category from the list sent. Everything else is dropped
 * and counted.
 */
export function validateSuggestions(answer, rows, categories) {
  const allowed = new Set(categories.map((c) => c.key));
  const kinds = new Set(KINDS);
  const seen = new Set();
  const suggestions = [];
  const list = Array.isArray(answer?.suggestions) ? answer.suggestions : [];
  let dropped = 0;
  for (const s of list) {
    const row = s && Number.isInteger(s.row) ? rows[s.row] : null;
    if (!row || seen.has(s.row) || !kinds.has(s.kind) || !allowed.has(s.category)) { dropped++; continue; }
    seen.add(s.row);
    suggestions.push({ id: row.id, kind: s.kind, category: s.category, reason: oneLine(s.reason) });
  }
  return { suggestions, dropped };
}

/**
 * `deps.complete` and `deps.preview` are ai.js's: the one path out, with its
 * scrubbing and its log. The caller has already checked the feature is on.
 */
export async function suggestReview(body, { complete, preview }) {
  const { ids, dryRun } = parseBody(body);
  const rows = queueRows(ids);
  const categories = reviewCategories();
  if (!rows.length) return { suggestions: [], asked: 0, dropped: 0 };
  const messages = reviewMessages(rows, categories);
  if (dryRun) return preview(messages);
  const answer = await complete({ feature: 'review', messages, schema: reviewSchema(categories), timeoutMs: REVIEW_TIMEOUT_MS });
  return { ...validateSuggestions(answer, rows, categories), asked: rows.length };
}
