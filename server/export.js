import db from './db.js';
import { notFound } from './errors.js';

// Getting your data back out.
//
// FinStore's whole premise is that the data is yours and sits on your machine.
// That's only true if you can take it somewhere else without a database client,
// so every table that took effort to accumulate — transactions, the balance
// history rebuilt from them, holdings — is one click from a plain file.

// RFC 4180: quote when the value contains a comma, quote, or newline; double any
// embedded quotes. A finance export is exactly where "St. John's, NL" and
// "AMAZON MKTPL*2G4H1" go wrong if this is done by hand.
//
// Text that starts like a formula (= + - @, or a tab or CR before one) gets a
// leading apostrophe: merchant names and transfer memos are written by other
// people, and a spreadsheet would otherwise run `=HYPERLINK(...)` on open.
// Numbers, and text that is only a number, are left as they are.
const FORMULA = /^[=+\-@\t\r]/;
const PLAIN_NUMBER = /^[-+]?\d[\d,]*(\.\d+)?$/;
const cell = (v) => {
  if (v == null) return '';
  let s = String(v);
  if (typeof v === 'string' && FORMULA.test(s) && !PLAIN_NUMBER.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export const toCsv = (rows) => {
  if (!rows.length) return '';
  const cols = Object.keys(rows[0]);
  return [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\n') + '\n';
};

const QUERIES = {
  transactions: `
    SELECT t.date, t.name, t.merchant, t.display_name AS your_name, t.amount, t.currency, t.category, t.subcategory, t.category_detail,
           t.kind, t.excluded AS left_out, t.split_of AS part_of, t.note,
           t.pending, a.name AS account, a.mask, a.type AS account_type, i.institution_name AS institution
    FROM transactions t JOIN accounts a ON a.id = t.account_id JOIN items i ON i.id = a.item_id
    ORDER BY t.date DESC, t.id DESC`,
  accounts: `
    SELECT i.institution_name AS institution, a.name, a.official_name, a.mask, a.type, a.subtype,
           a.currency, a.balance_current, a.balance_available, a.credit_limit, a.updated_at,
           a.manual_kind, a.manual_note, a.apr, a.apr_source, a.minimum_payment, a.minimum_source,
           a.next_due_date, a.next_due_source
    FROM accounts a JOIN items i ON i.id = a.item_id
    ORDER BY i.institution_name, a.name`,
  holdings: `
    SELECT i.institution_name AS institution, a.name AS account, s.ticker, s.name AS security,
           s.type AS security_type, h.quantity, h.value, h.cost_basis, h.currency
    FROM holdings h JOIN securities s ON s.id = h.security_id
    JOIN accounts a ON a.id = h.account_id JOIN items i ON i.id = a.item_id
    ORDER BY h.value DESC`,
  balances: `
    SELECT b.date, i.institution_name AS institution, a.name AS account, a.type, a.currency,
           b.balance, b.source
    FROM balance_snapshots b JOIN accounts a ON a.id = b.account_id JOIN items i ON i.id = a.item_id
    ORDER BY b.date DESC, i.institution_name`,
  investment_transactions: `
    SELECT it.date, i.institution_name AS institution, a.name AS account, s.ticker, s.name AS security,
           it.type, it.subtype, it.quantity, it.price, it.amount, it.fees, it.name AS description, it.currency
    FROM investment_transactions it JOIN accounts a ON a.id = it.account_id
    JOIN items i ON i.id = a.item_id LEFT JOIN securities s ON s.id = it.security_id
    ORDER BY it.date DESC`,
};

export const exportable = Object.keys(QUERIES);

export function exportTable(name) {
  const sql = Object.hasOwn(QUERIES, name) ? QUERIES[name] : null;
  if (!sql) throw notFound(`Nothing exportable called "${name}".`);
  return db.prepare(sql).all();
}

// Everything at once, for an actual backup rather than a spreadsheet. Access
// tokens are deliberately NOT included: they're credentials, not data, and a
// backup file that carries them turns a lost download into a lost bank
// connection.
export function exportAll() {
  const out = { exported_at: new Date().toISOString(), app: 'FinStore' };
  for (const name of exportable) out[name] = exportTable(name);
  out.budgets = db.prepare('SELECT * FROM budgets').all();
  out.goals = db.prepare('SELECT * FROM goals').all();
  // Typed by hand and fetched from nowhere, so a backup must carry them.
  out.equity_grants = db.prepare('SELECT label, security, grant_date, total_shares, schedule, created_at, updated_at FROM equity_grants ORDER BY grant_date').all();
  out.institutions = db.prepare('SELECT institution_name, institution_id, status, last_sync, created_at FROM items').all();
  return out;
}
