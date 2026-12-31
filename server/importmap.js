import db from './db.js';
import { badRequest, notFound } from './errors.js';

// The columns a person confirmed for an account's CSV files, kept so the next
// file from the same place reads the same way without being mapped again.
//
// importcsv.js guesses a file's layout from its headers, its contents and a
// list of known bank exports — but a guess is only a first draft. Once a
// person has imported a file into an account, what they confirmed (which
// column is the date, which way the money runs, day or month first) is the
// best evidence there is about the next file from that bank, better than any
// signature. So it is saved after every import into that account, and used
// before any guess the next time.
//
// Columns are saved by header name when the file has a header row: an export
// that gains or reorders a column still reads, and one whose columns have
// changed name is noticed (the saved mapping doesn't apply, and the file is
// guessed afresh) rather than read with the wrong columns. A file with no
// header row is saved by position, and applies only to files of the same
// width.
//
// Three kinds per account: `bank` (purchases and deposits), `investment`
// (buys, sells, dividends — activity) and `holdings` (what the account holds
// today). An investment account can have an activity and a holdings layout.

export const KINDS = ['bank', 'investment', 'holdings'];

// Every column a mapping can name. `description` and `activity` take a list
// (joined in order); the rest take one column.
export const LIST_FIELDS = ['description', 'activity'];
export const EMPTY_MAPPING = () => ({
  date: null, description: [], amount: null, debit: null, credit: null, direction: null,
  category: null, balance: null, currency: null, account: null, status: null,
  // Investment activity and holdings.
  activity: [], symbol: null, quantity: null, price: null, fees: null, value: null, cost: null,
});
export const FIELDS = Object.keys(EMPTY_MAPPING());

// Accents off ("Libellé" → "Libelle"): headers and names are compared without
// them. importcsv.js uses the same one.
export const deaccent = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '');
export const normHeader = (s) => deaccent(s).toLowerCase().replace(/[^a-z0-9$]+/g, ' ').trim();

const present = (v) => (Array.isArray(v) ? v.length > 0 : v != null);

/**
 * What a mapping is missing before a file can be read with it, as sentences.
 * Every kind needs a date (holdings excepted) and the money; bank rows need a
 * description, while an investment row can be named by what it did and which
 * security.
 */
export function mappingProblems(m, kind = 'bank') {
  const out = [];
  if (kind === 'holdings') {
    if (!present(m.symbol) && !present(m.description)) out.push('Choose the column with each holding’s symbol or name.');
    if (!present(m.value) && !(present(m.quantity) && present(m.price))) {
      out.push('Choose the market value column, or the quantity and price columns.');
    }
    return out;
  }
  if (!present(m.date)) out.push('Choose the column that holds the date.');
  if (kind === 'investment') {
    if (!present(m.description) && !present(m.activity) && !present(m.symbol)) {
      out.push('Choose the column that says what each row was (a buy, a dividend…), or a description.');
    }
  } else if (!present(m.description)) out.push('Choose the column that describes each transaction.');
  if (!present(m.amount) && !present(m.debit) && !present(m.credit)) out.push('Choose the amount column, or the money-out and money-in columns.');
  return out;
}

const kindOf = (kind) => {
  if (!KINDS.includes(kind)) throw badRequest(`A mapping is for ${KINDS.join(', ')} files.`);
  return kind;
};

/**
 * A mapping by column index (as importcsv.js works) turned into the form that
 * is saved: header names where the file has them, positions where it doesn't.
 */
export function toStored(mapping, file) {
  const ref = (i) => (file.hasHeader && file.norm?.[i] ? file.norm[i] : i);
  const out = {};
  for (const f of FIELDS) {
    const v = mapping[f];
    if (LIST_FIELDS.includes(f)) {
      if (Array.isArray(v) && v.length) out[f] = v.map(ref);
    } else if (v != null) out[f] = ref(v);
  }
  return out;
}

/**
 * The saved form read against a new file: column indexes, or null when the
 * file doesn't have a column the mapping names (it is a different layout, and
 * reading it with these columns would be reading it wrong).
 */
export function fromStored(stored, file, { nCols = null } = {}) {
  // Positions only mean the same columns in a file of the same width.
  const positional = Object.values(stored || {}).flat().some((v) => typeof v === 'number');
  if (positional && nCols != null && nCols !== file.nCols) return null;
  const at = (v) => {
    if (typeof v === 'number') return Number.isInteger(v) && v >= 0 && v < file.nCols ? v : -1;
    if (!file.hasHeader || !file.norm) return -1;
    return file.norm.indexOf(normHeader(v));
  };
  const out = EMPTY_MAPPING();
  for (const f of FIELDS) {
    const v = stored?.[f];
    if (v == null) continue;
    if (LIST_FIELDS.includes(f)) {
      const list = (Array.isArray(v) ? v : [v]).map(at);
      if (list.some((i) => i < 0)) return null;
      out[f] = list;
    } else {
      const i = at(v);
      if (i < 0) return null;
      out[f] = i;
    }
  }
  return out;
}

const shape = (r) => (r ? {
  accountId: r.account_id,
  kind: r.kind,
  mapping: JSON.parse(r.mapping),
  hasHeader: !!r.has_header,
  nCols: r.n_cols,
  delimiter: r.delimiter,
  dateOrder: r.date_order,
  flipSign: r.flip_sign == null ? null : !!r.flip_sign,
  format: r.format,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
} : null);

export function getMapping(accountId, kind) {
  return shape(db.prepare('SELECT * FROM import_mappings WHERE account_id = ? AND kind = ?').get(accountId, kind));
}

export function listMappings() {
  return db.prepare(`
    SELECT m.*, a.name AS account_name FROM import_mappings m JOIN accounts a ON a.id = m.account_id
    ORDER BY a.name, m.kind`).all().map((r) => ({ ...shape(r), accountName: r.account_name }));
}

function write(accountId, kind, { stored, hasHeader, nCols, delimiter, dateOrder, flipSign, format }) {
  db.prepare(`
    INSERT INTO import_mappings (account_id, kind, mapping, has_header, n_cols, delimiter, date_order, flip_sign, format)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(account_id, kind) DO UPDATE SET
      mapping = excluded.mapping, has_header = excluded.has_header, n_cols = excluded.n_cols,
      delimiter = excluded.delimiter, date_order = excluded.date_order, flip_sign = excluded.flip_sign,
      format = COALESCE(excluded.format, import_mappings.format), updated_at = datetime('now')`)
    .run(accountId, kind, JSON.stringify(stored), hasHeader ? 1 : 0, nCols ?? null,
      [',', ';', '\t', '|'].includes(delimiter) ? delimiter : null,
      ['mdy', 'dmy'].includes(dateOrder) ? dateOrder : null,
      typeof flipSign === 'boolean' ? (flipSign ? 1 : 0) : null, format || null);
  return getMapping(accountId, kind);
}

/** After an import: what was confirmed for this file becomes the account's layout. */
export function rememberMapping(accountId, kind, { mapping, file, dateOrder, flipSign, format }) {
  return write(accountId, kindOf(kind), {
    stored: toStored(mapping, file),
    hasHeader: file.hasHeader,
    nCols: file.nCols,
    delimiter: file.delimiter,
    dateOrder,
    flipSign,
    format,
  });
}

const accountExists = (id) => !!db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(id);

/**
 * Set an account's layout by hand: `columns` maps each field to a header name
 * (or a 0-based position for a file with no header row). Refused with a 400
 * when it can't read a file — no date, or no money column.
 */
export function putMapping(accountId, { kind = 'bank', columns, hasHeader = true, dateOrder = null, flipSign = null, delimiter = null } = {}) {
  const id = Number(accountId);
  if (!Number.isInteger(id) || !accountExists(id)) throw notFound('That account no longer exists.');
  kindOf(kind);
  if (!columns || typeof columns !== 'object' || Array.isArray(columns)) throw badRequest('Say which column holds each field.');
  const stored = {};
  for (const [f, raw] of Object.entries(columns)) {
    if (!FIELDS.includes(f)) throw badRequest(`"${f}" isn't a column FinStore reads. Use one of: ${FIELDS.join(', ')}.`);
    const list = Array.isArray(raw) ? raw : [raw];
    const clean = list.filter((v) => v != null && v !== '').map((v) => {
      if (typeof v === 'number') {
        if (!Number.isInteger(v) || v < 0) throw badRequest('A column position is a whole number from 0.');
        return v;
      }
      const name = normHeader(v);
      if (!name) throw badRequest(`"${v}" isn't a column name.`);
      return name;
    });
    if (!clean.length) continue;
    if (LIST_FIELDS.includes(f)) stored[f] = clean;
    else if (clean.length > 1) throw badRequest(`${f} is one column.`);
    else stored[f] = clean[0];
  }
  const problems = mappingProblems(stored, kind);
  if (problems.length) throw badRequest(problems.join(' '));
  if (dateOrder != null && !['mdy', 'dmy'].includes(dateOrder)) throw badRequest('Dates are month first (mdy) or day first (dmy).');
  return write(id, kind, { stored, hasHeader: !!hasHeader, nCols: null, delimiter, dateOrder, flipSign, format: null });
}

export function deleteMapping(accountId, kind) {
  const n = db.prepare('DELETE FROM import_mappings WHERE account_id = ? AND kind = ?').run(Number(accountId), kindOf(kind)).changes;
  if (!n) throw notFound('There is no saved layout for that account.');
  return { ok: true };
}
