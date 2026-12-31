import db from './db.js';
import { SPEND_FILTER, addDays, today } from './analytics.js';

// What the command palette asks the ledger.
//
// One box has to reach four different kinds of thing — an account, a merchant, a
// category, a single charge — and it is asked again on every keystroke. So each
// group gets one pass over its table, ranks inside SQL and stops at LIMIT;
// nothing comes back to JS to be sorted or trimmed.
//
// The typed text is bound as a parameter, always. The only strings this file
// interpolates into SQL are the constants declared below.

// Bank descriptors are written for reconciliation, not for typing: "AMAZON*MKTPL"
// hides the start of a word from LIKE, and a Montréal café keeps its accent while
// the person hunting for it will not. Flattening both sides — accents down to
// plain letters, separators up to spaces — is what lets "cafe" and "mktpl" land.
const ACCENTS = [
  ['à', 'a'], ['á', 'a'], ['â', 'a'], ['ã', 'a'], ['ä', 'a'], ['å', 'a'], ['ç', 'c'],
  ['è', 'e'], ['é', 'e'], ['ê', 'e'], ['ë', 'e'], ['ì', 'i'], ['í', 'i'], ['î', 'i'], ['ï', 'i'],
  ['ñ', 'n'], ['ò', 'o'], ['ó', 'o'], ['ô', 'o'], ['õ', 'o'], ['ö', 'o'],
  ['ù', 'u'], ['ú', 'u'], ['û', 'u'], ['ü', 'u'], ['ý', 'y'],
];
// Underscore is deliberately absent: it is a LIKE wildcard, and someone typing
// one means the character.
const SEPARATORS = ['*', '-', '.', ',', '/', '#'];

// SQLite brings no folding function of its own, and this has to happen inside the
// query — the ranking and the LIMIT both depend on it, and doing either in JS
// would mean dragging the whole table back on every keystroke.
function folded(expr) {
  let sql = `lower(${expr})`;
  // SQLite's lower() only folds ASCII, so an uppercase "É" — which is how bank
  // descriptors usually arrive — is still uppercase here and needs its own pair.
  for (const [from, to] of ACCENTS) sql = `replace(replace(${sql}, '${from}', '${to}'), '${from.toUpperCase()}', '${to}')`;
  for (const sep of SEPARATORS) sql = `replace(${sql}, '${sep}', ' ')`;
  return sql;
}

// The JS half of the same fold. It stays one character in, one character out, so
// the two halves can be compared — and so the front end can highlight the match
// at the offset it finds here.
function normalize(value) {
  let s = String(value ?? '').toLowerCase();
  for (const [from, to] of ACCENTS) s = s.split(from).join(to);
  for (const sep of SEPARATORS) s = s.split(sep).join(' ');
  return s.trim();
}

// A search for "50%" or "credit_card" is a search for those characters. The
// backslash has to be replaced first, or it would go on to escape the escapes.
const escapeLike = (s) => s.replace(/[\\%_]/g, '\\$&');

// Every query below selects its searchable text as `h`, so these two read the
// same everywhere: does it match, and how squarely.
//
// A word start beats a match buried mid-string — typing "star" should reach
// Starbucks before Northstar Gas. Fields are joined with spaces, which is what
// makes tier 1 catch the beginning of every field after the first.
const MATCH = `h LIKE '%' || @p || '%' ESCAPE '\\'`;
const RANK = `CASE
      WHEN h LIKE @p || '%' ESCAPE '\\' THEN 0
      WHEN h LIKE '% ' || @p || '%' ESCAPE '\\' THEN 1
      ELSE 2
    END`;

// Categories are searched by the words a person would type — the labels the UI
// shows — not by Plaid's enum, so "shopping" has to reach GENERAL_MERCHANDISE.
// The labels themselves stay in web/src/api.js: copying that map here would give
// a category two names to keep in step. Instead each enum carries only the words
// its own name is missing, and the enum text supplies the rest.
const CATEGORY_ALIASES = {
  FOOD_AND_DRINK: 'restaurants groceries coffee eating out',
  GENERAL_MERCHANDISE: 'shopping shops retail',
  TRANSPORTATION: 'transport transit gas parking commute',
  ENTERTAINMENT: 'streaming subscriptions',
  TRAVEL: 'flights hotels trips',
  RENT_AND_UTILITIES: 'bills housing internet phone hydro',
  GENERAL_SERVICES: 'services',
  PERSONAL_CARE: 'haircut gym',
  MEDICAL: 'health doctor dentist pharmacy',
  LOAN_PAYMENTS: 'debt repayments mortgage',
  TRANSFER_OUT: 'transfers moved money',
  TRANSFER_IN: 'transfers deposits',
  INCOME: 'pay salary earnings',
  BANK_FEES: 'fees charges',
  HOME_IMPROVEMENT: 'house renovation furniture',
  GOVERNMENT_AND_NON_PROFIT: 'gov tax charity donations',
  OTHER: 'uncategorised',
};
const CATEGORY_TERMS = Object.entries(CATEGORY_ALIASES)
  .map(([category, aliases]) => [category, normalize(`${category.replace(/_/g, ' ')} ${aliases}`)]);

function searchAccounts(p, limit) {
  const hay = folded(`COALESCE(a.alias, '') || ' ' || a.name || ' ' || COALESCE(a.official_name, '') || ' ' || COALESCE(a.mask, '') || ' ' || i.institution_name`);
  return db.prepare(`
    SELECT id, name, alias, official_name, mask, type, subtype, currency, balance, manual_kind, institution
    FROM (
      SELECT a.id, a.name, a.alias, a.official_name, a.mask, a.type, a.subtype, a.currency,
             a.balance_current AS balance, a.manual_kind, i.institution_name AS institution,
             ${hay} AS h
      FROM accounts a JOIN items i ON i.id = a.item_id
    )
    WHERE ${MATCH}
    ORDER BY ${RANK}, ABS(balance) DESC
    LIMIT @limit`).all({ p, limit });
}

// Twelve months, because a merchant you stopped using in 2023 is history rather
// than a destination, and the window is what makes `idx_tx_date` worth having.
function searchMerchants(p, limit) {
  const hay = folded(`COALESCE(display_name, merchant, name)`);
  const spendCurrencies = `group_concat(DISTINCT CASE WHEN ${SPEND_FILTER} THEN currency END)`;
  // MAX(date) is the only min/max aggregate in the list below, which is what
  // makes the bare `merchant` and `currency` columns come from the most recent
  // charge — the spelling the bank uses now, not the one it used a year ago.
  //
  // A merchant is one row whatever it bills you in, because the palette shows one
  // row per name and reaching a merchant is what the row is for. The total is the
  // part that cannot survive that: adding a C$40 coffee to a $592 year and
  // labelling the sum with whichever currency was charged last is a number that
  // is wrong in both currencies. So the total is stated only when every charge
  // behind it is in the currency the row is labelled with, and withheld
  // otherwise — the count and the last date are still true either way, and a row
  // with no figure is a row that reaches the merchant without lying about them.
  // `group_concat` over the distinct spend currencies is one string that answers
  // both halves at once: two currencies never equal a three-letter code, and a
  // merchant with no spending at all coalesces to the label and keeps its zero.
  return db.prepare(`
    SELECT COALESCE(display_name, merchant, name) AS merchant,
           COUNT(*) AS count,
           CASE WHEN COALESCE(${spendCurrencies}, currency) = currency
                THEN ROUND(SUM(CASE WHEN ${SPEND_FILTER} THEN amount ELSE 0 END), 2) END AS spent,
           MAX(date) AS last_date,
           currency
    FROM (SELECT *, ${hay} AS h FROM transactions WHERE date >= @since)
    WHERE ${MATCH}
    GROUP BY h
    ORDER BY ${RANK}, spent DESC, count DESC
    LIMIT @limit`).all({ p, limit, since: addDays(today(), -365) });
}

function searchCategories(p, limit) {
  const values = CATEGORY_TERMS.map((_, i) => `(@c${i}, @t${i})`).join(', ');
  const params = { p, limit };
  CATEGORY_TERMS.forEach(([category, terms], i) => {
    params[`c${i}`] = category;
    params[`t${i}`] = terms;
  });
  // Joined, not left-joined: a category nothing has ever been filed under is a
  // link to an empty page, which is worse than one fewer result.
  return db.prepare(`
    WITH terms(category, h) AS (VALUES ${values})
    SELECT terms.category, used.n AS count
    FROM terms
    JOIN (SELECT category, COUNT(*) AS n FROM transactions WHERE category IS NOT NULL GROUP BY category) used
      ON used.category = terms.category
    WHERE ${MATCH}
    ORDER BY ${RANK}, count DESC
    LIMIT @limit`).all(params);
}

function searchTransactions(p, limit) {
  const hay = folded(`COALESCE(t.display_name, '') || ' ' || COALESCE(t.merchant, '') || ' ' || t.name`);
  return db.prepare(`
    SELECT id, date, name, merchant, display_name, amount, currency, category, account_id, account_name, institution
    FROM (
      SELECT t.id, t.date, t.name, t.merchant, t.display_name, t.amount, t.currency, t.category, t.account_id,
             a.name AS account_name, i.institution_name AS institution,
             ${hay} AS h
      FROM transactions t
      JOIN accounts a ON a.id = t.account_id
      JOIN items i ON i.id = a.item_id
    )
    WHERE ${MATCH}
    ORDER BY ${RANK}, date DESC, id DESC
    LIMIT @limit`).all({ p, limit });
}

/**
 * Grouped results for one typed query.
 *
 * An empty query returns `{}` rather than everything — the palette has its own
 * default list for that, and a query this file can't rank is a query it should
 * not be answering. Groups that found nothing are left out, so "no results" and
 * "nothing typed" arrive in the same shape.
 */
export function search(query, { limit = 8 } = {}) {
  const needle = normalize(query);
  if (!needle) return {};
  // A limit off a URL is user input like any other: it decides how much work the
  // database does, so it gets clamped before it gets there.
  const cap = Math.min(Math.max(Math.trunc(Number(limit)) || 8, 1), 25);
  const p = escapeLike(needle);

  const out = {};
  const groups = {
    accounts: searchAccounts(p, cap),
    merchants: searchMerchants(p, cap),
    categories: searchCategories(p, cap),
    transactions: searchTransactions(p, cap),
  };
  for (const [name, rows] of Object.entries(groups)) if (rows.length) out[name] = rows;
  return out;
}
