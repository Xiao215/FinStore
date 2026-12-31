import crypto from 'node:crypto';
import db from './db.js';
import { round2, today, addDays, daysBetween, isIsoDate } from './analytics.js';
import { merchantKey, prettyName } from './recurring.js';
import { applyAllRules } from './rules.js';
import { manualItemId, setValuation, rebuildSeries } from './manual.js';
import { backfillBalanceHistory } from './sync.js';
import { retireTransaction } from './relink.js';
import { badRequest, notFound } from './errors.js';
import {
  EMPTY_MAPPING, LIST_FIELDS, normHeader, mappingProblems, getMapping, fromStored, rememberMapping, deaccent,
} from './importmap.js';
import { seedSecuritiesMaster } from './securities.js';
import { rateOn } from './fx.js';
import { hasKey } from './validate.js';

// CSV import: the way in for every account Plaid can't reach.
//
// Plaid's Canadian coverage is patchy — Wealthsimple, Questrade, EQ Bank,
// Tangerine and most credit unions either aren't there or break often — and some
// US banks fail too. Without a way in for those, "every account in one place"
// stops being true for exactly the people who'd notice. Every bank offers a CSV
// download, so that's the format.
//
// The hard part isn't reading the file, it's reading it RIGHT. Banks disagree on
// everything that matters: whether spending is a positive or negative number,
// whether 03/04 is March or April, whether there's a header row at all. A wrong
// guess on any of them doesn't fail loudly — it files every purchase as income,
// or puts a month's spending in the wrong month. So this module guesses, says
// what it guessed and why, and refuses to proceed where the file genuinely
// can't settle a question (an ambiguous date column) until the person answers.
//
// Re-importing must be safe, because people will download overlapping
// statements. Transaction ids are derived from the row itself, so the same row
// imported twice is the same id; and rows a bank feed already delivered are
// recognised and skipped rather than doubled — and when the feed delivers a
// row after the import did, the feed's copy replaces the imported one (sync.js
// calls replaceImportedTwins).

// ---------- parsing ----------

// Bank exports run to a few MB at most; anything far beyond that is not a
// statement and would only make the request hang.
const MAX_CHARS = 20 * 1024 * 1024;
const stripBom = (s) => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);

/**
 * RFC 4180, leniently. Quoted fields may hold the delimiter, doubled quotes and
 * line breaks; CRLF, LF and lone CR all end a record. A quote in the middle of
 * an unquoted field is kept as a character rather than treated as an error —
 * real exports contain `12" pizza` more often than they contain valid RFC 4180.
 * Each record remembers the line it started on, so a problem can be reported
 * as "line 14" — the line the person sees if they open the file.
 */
export function parseCsv(text, delimiter = ',') {
  const s = stripBom(String(text));
  const records = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let line = 1;
  let rowLine = 1;
  let i = 0;
  const endRow = () => {
    row.push(field);
    records.push({ line: rowLine, cells: row });
    row = [];
    field = '';
  };
  while (i < s.length) {
    const c = s[i];
    if (inQuotes) {
      if (c === '"') {
        if (s[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i++; continue;
      }
      if (c === '\r' && s[i + 1] === '\n') { i++; continue; }
      if (c === '\n' || c === '\r') line++;
      field += c === '\r' ? '\n' : c;
      i++;
      continue;
    }
    if (c === '"' && field.trim() === '') { field = ''; inQuotes = true; i++; continue; }
    if (c === delimiter) { row.push(field); field = ''; i++; continue; }
    if (c === '\n' || c === '\r') {
      endRow();
      if (c === '\r' && s[i + 1] === '\n') i++;
      i++;
      line++;
      rowLine = line;
      continue;
    }
    field += c;
    i++;
  }
  if (field !== '' || row.length) endRow();
  // Blank lines carry nothing and would otherwise count as unreadable rows.
  return records.filter((r) => r.cells.some((c) => c.trim() !== ''));
}

const modeOf = (xs) => {
  const counts = new Map();
  for (const x of xs) counts.set(x, (counts.get(x) || 0) + 1);
  let best = null;
  let n = 0;
  for (const [k, v] of counts) if (v > n || (v === n && k > best)) { best = k; n = v; }
  return { value: best, count: n };
};

/**
 * Comma, semicolon, tab or pipe — whichever splits the most lines into the same
 * number of fields. Consistency rather than raw frequency, because a comma
 * appears in every description and every thousands separator of a
 * semicolon-delimited file, while only the real delimiter gives every row the
 * same width. Bank preambles ("Account: 1234, as of ...") are a minority of
 * lines, so they don't sway the vote.
 */
export function detectDelimiter(text) {
  const head = stripBom(String(text)).slice(0, 64 * 1024);
  let best = { d: ',', score: -1 };
  for (const d of [',', ';', '\t', '|']) {
    const recs = parseCsv(head, d).slice(0, 80);
    if (!recs.length) continue;
    const { value: width, count } = modeOf(recs.map((r) => r.cells.length));
    if (width < 2) continue;
    const score = count * 10 + Math.min(width, 9);
    if (score > best.score) best = { d, score };
  }
  return best.d;
}

const cleanText = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

// ---------- amounts ----------

/**
 * A money cell as banks write it: "$1,234.56", "-54.20", "(54.20)", "54.20-",
 * "54.20 CR", "CAD 12.00", "1 234,56". Returns the number with the sign as
 * written (CR counts as negative, DR as positive — on a statement CR is money
 * coming back), or null when the cell is blank or isn't a number at all.
 * Strict on purpose: "E3" in a description column is not three dollars.
 */
export function parseAmount(raw, decimalComma = false) {
  if (raw == null) return null;
  let s = String(raw).replace(/[  ]/g, ' ').trim();
  // A typeset minus sign (U+2212, and the dashes spreadsheets swap in) is a minus.
  s = s.replace(/[\u2212\u2012\u2013\uFE63\uFF0D]/g, '-');
  if (!s) return null;
  let neg = false;
  const flip = () => { neg = !neg; };
  if (/^\(.*\)$/.test(s)) { flip(); s = s.slice(1, -1).trim(); }
  // "12.34CR" as often as "12.34 CR": no word boundary between digit and letters.
  const crdr = s.match(/\s*(CR|DR)\.?$/i);
  if (crdr) { if (crdr[1].toUpperCase() === 'CR') flip(); s = s.slice(0, crdr.index).trim(); }
  s = s.replace(/^[A-Z]{3}\s+/i, '').replace(/\s+[A-Z]{3}$/i, '');
  if (/^[+-]/.test(s)) { if (s[0] === '-') flip(); s = s.slice(1).trim(); }
  s = s.replace(/^(?:[A-Z]{1,3})?[$€£¥]\s*/i, '');
  if (/^[+-]/.test(s)) { if (s[0] === '-') flip(); s = s.slice(1).trim(); }
  if (/-$/.test(s)) { flip(); s = s.slice(0, -1).trim(); }
  s = s.replace(/[$€£¥]$/, '').trim();
  if (!/^(\d[\d.,' ]*|[.,]\d+)$/.test(s)) return null;
  s = s.replace(/[' ]/g, '');
  if (decimalComma) s = s.replace(/\./g, '').replace(',', '.');
  else s = s.replace(/,/g, '');
  if (!/^(\d+(\.\d*)?|\.\d+)$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  return neg ? -n : n;
}

// "54,20" is fifty-four dollars and twenty cents in a French-Canadian export and
// five thousand four hundred and twenty in an English one. Decided per column:
// a decimal comma only when no value in it uses a decimal point.
function detectDecimalComma(values) {
  let comma = 0;
  let dot = 0;
  for (const v of values) {
    const s = String(v ?? '').trim();
    if (/\d\.\d{1,2}(?!\d)/.test(s) && !/\d,\d{1,2}$/.test(s)) dot++;
    else if (/\d,\d{1,2}(\s*[A-Z€$]*\)?-?)$/i.test(s)) comma++;
  }
  return comma > 0 && dot === 0;
}

// ---------- dates ----------

const MONTHS = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
  // French, which Canadian exports use as often as English.
  janv: 1, fev: 2, fevr: 2, mars: 3, avr: 4, avri: 4, mai: 5, juin: 6, juil: 7, aou: 8, aout: 8,
};
function monthNumber(word) {
  const w = deaccent(word).toLowerCase().replace(/\./g, '');
  return MONTHS[w] || MONTHS[w.slice(0, 4)] || MONTHS[w.slice(0, 3)] || null;
}
const fullYear = (y) => {
  const n = Number(y);
  if (y.length === 4) return n;
  return n < 70 ? 2000 + n : 1900 + n;
};

/**
 * The shape of one date cell, before deciding what it means. Year-first and
 * month-name dates are unambiguous on their own; "03/04/2026" is not — it comes
 * back as {a, b, y} and the whole column decides which of a and b is the month.
 */
export function dateShape(raw) {
  let s = deaccent(raw).trim().toLowerCase();
  if (!s) return null;
  s = s.replace(/^(mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?,?\s+/, '');
  s = s.replace(/(?:t|\s+)\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\s*(?:am|pm)?\s*(?:z|[+-]\d{2}:?\d{2}|[a-z]{2,5})?$/, '');
  let m;
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/))) return { y: +m[1], m: +m[2], d: +m[3] };
  if ((m = s.match(/^(\d{4})(\d{2})(\d{2})$/)) && +m[1] > 1900 && +m[1] < 2100) return { y: +m[1], m: +m[2], d: +m[3] };
  if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})$/))) return { a: +m[1], b: +m[2], y: fullYear(m[3]) };
  if ((m = s.match(/^(\d{1,2})(?:st|nd|rd|th|er)?[\s\-/.]+([a-z]{3,9})\.?[\s\-/.,]+(\d{4}|\d{2})$/))) {
    const mo = monthNumber(m[2]);
    return mo ? { y: fullYear(m[3]), m: mo, d: +m[1] } : null;
  }
  if ((m = s.match(/^([a-z]{3,9})\.?[\s\-/.]+(\d{1,2})(?:st|nd|rd|th)?,?[\s\-/.]+(\d{4}|\d{2})$/))) {
    const mo = monthNumber(m[1]);
    return mo ? { y: fullYear(m[3]), m: mo, d: +m[2] } : null;
  }
  if ((m = s.match(/^(\d{4})[\s\-/.]+([a-z]{3,9})\.?[\s\-/.]+(\d{1,2})$/))) {
    const mo = monthNumber(m[2]);
    return mo ? { y: +m[1], m: mo, d: +m[3] } : null;
  }
  return null;
}

const iso = (y, m, d) => {
  const s = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  return isIsoDate(s) ? s : null;
};

/** One cell to YYYY-MM-DD under a column-wide day/month order ('mdy' | 'dmy'). */
export function toIsoDate(raw, order = 'mdy') {
  const sh = dateShape(raw);
  if (!sh) return null;
  if (sh.a == null) return iso(sh.y, sh.m, sh.d);
  if (order === 'dmy') return iso(sh.y, sh.b, sh.a);
  if (order === 'mdy') return iso(sh.y, sh.a, sh.b);
  return null;
}

/**
 * Decide day/month order from the whole column, never from one value: a single
 * 13 or higher in the first position settles it as day-first, in the second as
 * month-first. If nothing above 12 ever appears — a statement from the first
 * twelve days of a month, or a short file — the column really is ambiguous, and
 * the answer is returned as a question for the person rather than a guess.
 *
 * `suggested` is what to pre-select when asking: the bank's known order if the
 * layout was recognised, else whichever reading puts consecutive rows closer
 * together (statements are in date order, a few days apart; read the wrong
 * way round they jump by months).
 */
export function analyzeDates(values, hint = null) {
  let maxA = 0;
  let maxB = 0;
  let slashed = 0;
  let fixed = 0;
  let unreadable = 0;
  const shapes = [];
  for (const v of values) {
    if (!String(v ?? '').trim()) continue;
    const sh = dateShape(v);
    if (!sh) { unreadable++; continue; }
    shapes.push({ ...sh, raw: String(v).trim() });
    if (sh.a != null) { slashed++; maxA = Math.max(maxA, sh.a); maxB = Math.max(maxB, sh.b); } else fixed++;
  }
  const kind = slashed > fixed ? 'slashed' : fixed ? 'fixed' : 'none';
  if (!slashed) return { order: 'ymd', ambiguous: false, suggested: null, kind, unreadable };
  if (maxA > 12 && maxB > 12) {
    return { order: null, ambiguous: false, suggested: null, kind, unreadable, conflict: true };
  }
  if (maxA > 12) return { order: 'dmy', ambiguous: false, suggested: null, kind, unreadable, settledBy: 'a day above 12 in the first position' };
  if (maxB > 12) return { order: 'mdy', ambiguous: false, suggested: null, kind, unreadable, settledBy: 'a day above 12 in the second position' };

  let suggested = hint;
  if (!suggested) {
    const spread = (order) => {
      const ds = shapes.filter((s) => s.a != null).map((s) => (order === 'dmy' ? iso(s.y, s.b, s.a) : iso(s.y, s.a, s.b))).filter(Boolean);
      const gaps = [];
      for (let i = 1; i < ds.length; i++) gaps.push(Math.abs(daysBetween(ds[i - 1], ds[i])));
      return gaps.reduce((t, g) => t + g, 0);
    };
    suggested = spread('dmy') < spread('mdy') ? 'dmy' : 'mdy';
  }
  const example = shapes.find((s) => s.a != null && s.a !== s.b) || shapes.find((s) => s.a != null);
  return {
    order: null, ambiguous: true, suggested, kind, unreadable,
    example: example ? { raw: example.raw, mdy: iso(example.y, example.a, example.b), dmy: iso(example.y, example.b, example.a) } : null,
  };
}

// ---------- recognising the export ----------

// Header vocabulary per field, best match first. A column is claimed by the
// field whose earliest pattern it matches, so "Transaction Date" beats "Posted
// Date" for the date: FinStore dates a transaction the way Plaid's
// authorized_date does — when you spent it, not when it cleared.
const FIELD_PATTERNS = {
  date: [/^(transaction|trans|txn) date$/, /^date (de )?(la )?transaction$/, /^date$/, /^transfer date$/,
    /^(posted|posting|post|settlement|value|booking) date$/, /^date (posted|processed)$/, /^date de (l operation|publication)$/],
  description: [/^description 1$/, /^(transaction )?description$/, /^payee$/, /^merchant( name)?$/, /^name$/,
    /^(transaction )?details$/, /^narrative$/, /^libelle$/, /^memo$/, /^original (description|statement)$/],
  amount: [/^(transaction )?amount$/, /^amount (cad|usd|eur|gbp)$/, /^(cad|usd)\$$/, /^montant$/, /^net cash amount$/, /^amt$/, /^value$/],
  debit: [/^debit( amount)?$/, /^debits$/, /^withdrawals?( amount)?$/, /^money out$/, /^paid out$/, /^outflow$/, /^retraits?$/, /^debit \$$/],
  credit: [/^credit( amount)?$/, /^credits$/, /^deposits?( amount)?$/, /^money in$/, /^paid in$/, /^inflow$/, /^depots?$/, /^credit \$$/],
  balance: [/^(running )?balance$/, /^running bal$/, /^balance (cad|usd)$/, /^solde$/, /^available balance$/],
  category: [/^category$/, /^categories$/, /^category group category$/, /^categorie$/, /^transaction category$/],
  currency: [/^currency( code)?$/, /^devise$/, /^ccy$/],
  direction: [/^type of transaction$/, /^transaction type$/, /^debit credit$/, /^dr cr$/, /^cr dr$/, /^details$/, /^type$/],
  account: [/^account( name)?$/, /^account number$/, /^account #$/],
  status: [/^status$/, /^statut$/],
};
const HEADER_WORD = /\b(date|description|amount|debit|credit|balance|payee|memo|category|transaction|name|merchant|details|withdrawals?|deposits?|reference|type|account|currency|status|notes?|cad\$|usd\$|outflow|inflow|posted|card|cheque|check|montant|solde|libelle)\b/;

// Investment columns, read only when the file is going into an investment
// account (or is a holdings list): in a bank export a "Type" or "Price" column
// means something else, and guessing these there would change how every bank
// file reads.
const INVEST_PATTERNS = {
  activity: [/^activity( type)?$/, /^action$/, /^transaction type$/, /^(trans(action)? )?(code|activity)$/, /^type$/],
  symbol: [/^(symbol|ticker)$/, /^(ticker|security|stock) symbol$/, /^symbol cusip$/, /^cusip$/],
  quantity: [/^(quantity|qty|shares|units)$/, /^(share|unit) quantity$/, /^number of (shares|units)$/, /^shares units$/],
  price: [/^(unit |share )?price$/, /^price per (share|unit)$/, /^(execution|trade) price$/, /^nav$/, /^last price$/],
  fees: [/^(fees?|commissions?)$/, /^fees and commissions$/, /^commission and fees$/],
  value: [/^(market|current|total|ending) value$/, /^value$/, /^market value (cad|usd)$/, /^marketvalue$/],
  cost: [/^(cost basis|book value|book cost|total cost|cost)$/, /^(adjusted )?cost basis( total)?$/],
};
const HOLDING_NAME = [/^(security|fund|investment|holding|asset) name$/, /^(security )?description$/, /^name$/, /^security$/, /^holding$/, /^investment$/];

function mappingFromHeaders(norm) {
  const m = EMPTY_MAPPING();
  const taken = new Set();
  // Fields in claiming order: the money and date columns first, so a column
  // called "Details" that is really DEBIT/CREDIT isn't taken as the description.
  for (const field of ['date', 'amount', 'debit', 'credit', 'balance', 'category', 'currency', 'account', 'status', 'description', 'direction']) {
    let best = null;
    norm.forEach((h, i) => {
      if (taken.has(i)) return;
      const rank = FIELD_PATTERNS[field].findIndex((re) => re.test(h));
      if (rank >= 0 && (!best || rank < best.rank)) best = { i, rank };
    });
    if (!best) continue;
    taken.add(best.i);
    if (field === 'description') m.description = [best.i];
    else m[field] = best.i;
  }
  return m;
}

// What each column looks like, for files with no header row (TD, CIBC, Wells
// Fargo) and for filling gaps a header didn't name.
function columnStats(data, nCols) {
  const sample = data.slice(0, 300);
  return Array.from({ length: nCols }, (_, c) => {
    let nonEmpty = 0, dates = 0, numbers = 0, len = 0, stars = 0, dashes = 0;
    const distinct = new Set();
    for (const r of sample) {
      const v = (r.cells[c] ?? '').trim();
      if (!v) continue;
      nonEmpty++;
      len += v.length;
      distinct.add(v);
      if (dateShape(v)) dates++;
      else if (parseAmount(v) != null || parseAmount(v, true) != null) numbers++;
      if (v === '*') stars++;
      if (v === '-') dashes++;
    }
    return { c, nonEmpty, dates, numbers, stars, dashes, avgLen: nonEmpty ? len / nonEmpty : 0, distinct: distinct.size, rows: sample.length };
  });
}

// With a header, only a missing amount is filled from content — a header that
// didn't name a balance means there isn't one, and an all-digits "Account
// Number" column must not become it.
function mappingFromContent(data, nCols, m = EMPTY_MAPPING(), headerless = true) {
  const stats = columnStats(data, nCols);
  const used = new Set(Object.values(m).flat().filter((v) => v != null));
  const dateCol = m.date ?? stats.find((s) => s.nonEmpty && s.dates / s.nonEmpty >= 0.9 && s.nonEmpty >= 0.8 * s.rows)?.c ?? null;
  if (m.date == null) m.date = dateCol;
  if (dateCol != null) used.add(dateCol);
  const numeric = stats.filter((s) => !used.has(s.c) && s.nonEmpty && s.numbers / s.nonEmpty >= 0.9);
  const exclusive = (a, b) => {
    let any = 0, one = 0, both = 0;
    for (const r of data.slice(0, 300)) {
      const x = (r.cells[a] ?? '').trim() !== '';
      const y = (r.cells[b] ?? '').trim() !== '';
      if (x || y) any++;
      if (x !== y) one++;
      if (x && y) both++;
    }
    return any > 0 && one / any >= 0.9 && both / any <= 0.05;
  };
  if (m.amount == null && m.debit == null && m.credit == null) {
    for (let i = 0; i + 1 < numeric.length; i++) {
      const [a, b] = [numeric[i], numeric[i + 1]];
      if (b.c === a.c + 1 && exclusive(a.c, b.c)) { m.debit = a.c; m.credit = b.c; break; }
    }
    if (m.debit == null) {
      const amt = numeric.find((s) => s.nonEmpty >= 0.8 * s.rows);
      if (amt) m.amount = amt.c;
    }
  }
  for (const k of ['amount', 'debit', 'credit']) if (m[k] != null) used.add(m[k]);
  if (m.balance == null && headerless) {
    const lastMoney = Math.max(...['amount', 'debit', 'credit'].map((k) => m[k] ?? -1));
    const bal = numeric.find((s) => !used.has(s.c) && s.c > lastMoney && s.nonEmpty >= 0.9 * s.rows);
    if (bal) { m.balance = bal.c; used.add(bal.c); }
  }
  if (!m.description.length) {
    const text = stats
      .filter((s) => !used.has(s.c) && s.nonEmpty && s.dates / s.nonEmpty < 0.5 && s.numbers / s.nonEmpty < 0.5 && s.avgLen >= 3)
      .sort((x, y) => y.avgLen * y.distinct - x.avgLen * x.distinct);
    if (text[0]) m.description = [text[0].c];
  }
  return { mapping: m, stats };
}

// Known exports, recognised by header signature (or, for the banks that write no
// header, by shape). Recognising one buys three things: the bank's sign
// convention as a strong prior, its date order as the suggestion when a column
// is ambiguous, and a sentence the person can check at a glance ("Looks like an
// RBC chequing export") — if that sentence is wrong, so is everything else, and
// they'll know to look closer.
//
// `sign` is how the bank writes spending: 'negative' means a purchase is -54.20,
// 'positive' means it is 54.20, 'columns' means money out and in have separate
// columns (or a debit/credit column), which needs no convention at all.
const SIGNATURES = [
  {
    id: 'rbc', bank: 'RBC', article: 'an', country: 'CA', sign: 'negative', dateOrder: 'mdy',
    test: ({ has }) => has('transaction date') && has('description 1') && (has('cad$') || has('usd$')),
    patch(m, { col, filled, first }) {
      m.description = [col('description 1'), col('description 2')].filter((c) => c != null);
      const cad = col('cad$');
      const usd = col('usd$');
      const useUsd = usd != null && filled(usd) > (cad != null ? filled(cad) : 0);
      m.amount = useUsd ? usd : cad;
      const type = first(col('account type')) || '';
      // RBC writes each row's amount in the column of its account's currency,
      // and one download can hold a CAD and a USD account. The busier column
      // is the amount; a row with only the other one filled is read from it,
      // in its own currency, rather than dropped as a row with no amount.
      const other = useUsd ? cad : usd;
      return {
        altAmount: other != null ? { primary: m.amount, col: other, currency: useUsd ? 'CAD' : 'USD' } : null,
        currency: useUsd ? 'USD' : 'CAD',
        product: /visa/i.test(type) ? 'Visa' : /master/i.test(type) ? 'Mastercard' : /saving/i.test(type) ? 'savings' : /chequ|check/i.test(type) ? 'chequing' : null,
        kind: /visa|master|card/i.test(type) ? 'card' : 'bank',
      };
    },
  },
  {
    id: 'scotiabank', bank: 'Scotiabank', article: 'a', country: 'CA', sign: null, dateOrder: 'mdy', kind: 'bank',
    test: ({ has }) => has('sub description') || has('type of transaction'),
    patch(m, { col }) {
      m.description = [col('description'), col('sub description')].filter((c) => c != null);
      if (col('type of transaction') != null) m.direction = col('type of transaction');
    },
  },
  {
    id: 'bmo', bank: 'BMO', article: 'a', country: 'CA', sign: 'negative', kind: 'bank', product: 'chequing',
    test: ({ has }) => has('first bank card') || (has('date posted') && has('transaction amount') && has('transaction type')),
    patch(m, { col }) { if (col('transaction type') != null) m.direction = col('transaction type'); },
  },
  {
    id: 'bmo_card', bank: 'BMO', article: 'a', country: 'CA', sign: 'positive', kind: 'card', product: 'Mastercard',
    test: ({ has }) => has('item') && has('card') && has('transaction amount'),
  },
  {
    id: 'tangerine', bank: 'Tangerine', article: 'a', country: 'CA', sign: 'negative', dateOrder: 'mdy',
    test: ({ has }) => has('transaction') && has('name') && has('memo') && has('amount') && (has('date') || has('transaction date')),
    patch(m, { col, has }) {
      m.description = [col('name')];
      m.direction = null;
      return has('transaction date') ? { kind: 'card', product: 'credit card' } : { kind: 'bank', product: null };
    },
  },
  {
    id: 'wealthsimple', bank: 'Wealthsimple', article: 'a', country: 'CA', sign: 'negative', kind: 'bank', product: 'cash account',
    test: ({ has, norm }) => norm.length === 5 && has('date') && has('transaction') && has('description') && has('amount') && has('balance'),
  },
  {
    id: 'wealthsimple_activity', bank: 'Wealthsimple', article: 'a', country: 'CA', sign: 'negative', kind: 'investment', product: 'activity',
    test: ({ has }) => has('activity type') && has('net cash amount'),
    patch(m, { col }) {
      m.description = [col('name') ?? col('description') ?? col('activity type'), col('activity type')].filter((c, i, a) => c != null && a.indexOf(c) === i);
      m.direction = null;
      m.date = col('transaction date') ?? m.date;
      // What each row did (a buy, a dividend, a deposit) and how many units:
      // read alongside the amount, since the row is an investment
      // transaction, not a purchase.
      m.activity = [col('activity type'), col('activity sub type'), col('direction')].filter((c) => c != null);
      m.quantity = col('quantity');
      m.price = col('unit price');
    },
  },
  {
    id: 'eq', bank: 'EQ Bank', article: 'an', country: 'CA', sign: 'negative', kind: 'bank', product: 'account',
    test: ({ has }) => has('transfer date'),
  },
  {
    id: 'amex', bank: 'Amex', article: 'an', sign: 'positive', kind: 'card', product: 'credit card',
    test: ({ has }) => has('card member') || has('cardmember') || has('appears on your statement as') || has('extended details') || has('date processed'),
    patch(m, { has }) { return { country: has('date processed') || has('foreign spend amount') ? 'CA' : 'US' }; },
  },
  {
    id: 'chase_card', bank: 'Chase', article: 'a', country: 'US', sign: 'negative', kind: 'card', product: 'credit card',
    test: ({ has }) => has('transaction date') && has('post date') && has('category') && has('type') && has('amount'),
    patch(m) { m.direction = null; },
  },
  {
    id: 'chase', bank: 'Chase', article: 'a', country: 'US', sign: 'negative', kind: 'bank', product: 'checking',
    test: ({ has }) => has('details') && has('posting date') && has('amount'),
    patch(m) { m.direction = null; },
  },
  {
    id: 'boa', bank: 'Bank of America', article: 'a', country: 'US', sign: 'negative', kind: 'bank', product: 'checking',
    test: ({ has }) => has('running bal'),
  },
  {
    id: 'boa_card', bank: 'Bank of America', article: 'a', country: 'US', sign: 'negative', kind: 'card', product: 'credit card',
    test: ({ has }) => has('posted date') && has('reference number') && has('payee'),
  },
  {
    id: 'capitalone_card', bank: 'Capital One', article: 'a', country: 'US', sign: 'columns', kind: 'card', product: 'credit card',
    test: ({ has }) => has('card no') && has('debit') && has('credit'),
  },
  {
    id: 'capitalone', bank: 'Capital One', article: 'a', country: 'US', sign: 'columns', kind: 'bank', product: '360 account',
    test: ({ has }) => has('transaction description') && has('transaction type') && has('transaction amount'),
    patch(m, { col }) { m.direction = col('transaction type'); m.description = [col('transaction description')]; m.account = null; },
  },
  {
    id: 'mint', bank: 'Mint', article: 'a', sign: 'columns', kind: 'aggregator',
    test: ({ has }) => has('original description') && has('transaction type') && has('account name'),
    patch(m, { col }) { m.direction = col('transaction type'); m.description = [col('description')]; },
  },
  {
    id: 'monarch', bank: 'Monarch', article: 'a', sign: 'negative', kind: 'aggregator',
    test: ({ has }) => has('merchant') && has('original statement') && has('account'),
    patch(m, { col }) { m.description = [col('merchant')]; },
  },
  {
    id: 'ynab', bank: 'YNAB', article: 'a', sign: 'columns', kind: 'aggregator',
    test: ({ has }) => has('outflow') && has('inflow') && has('payee'),
    patch(m, { col }) {
      m.description = [col('payee')];
      m.debit = col('outflow');
      m.credit = col('inflow');
      m.amount = null;
      m.category = col('category') ?? col('category group category') ?? m.category;
    },
  },
  // ---- no header row: recognised by shape ----
  {
    id: 'td', bank: 'TD', article: 'a', country: 'CA', sign: 'columns', dateOrder: 'mdy', headerless: true,
    test: ({ m, dateKind }) => m.date === 0 && m.debit === 2 && m.credit === 3 && m.balance === 4 && dateKind === 'slashed',
  },
  {
    id: 'cibc', bank: 'CIBC', article: 'a', country: 'CA', sign: 'columns', headerless: true,
    test: ({ m, dateKind }) => m.date === 0 && m.debit === 2 && m.credit === 3 && m.balance == null && dateKind === 'fixed',
    patch(m, { nCols }) { return nCols >= 5 ? { kind: 'card', product: 'credit card' } : { kind: 'bank', product: null }; },
  },
  {
    id: 'wellsfargo', bank: 'Wells Fargo', article: 'a', country: 'US', sign: 'negative', dateOrder: 'mdy', headerless: true, kind: 'bank',
    test: ({ m, stats }) => m.date === 0 && m.amount === 1 && stats[2]?.nonEmpty > 0 && stats[2].stars === stats[2].nonEmpty,
    patch(m, { nCols }) { m.description = [nCols - 1]; },
  },
  {
    id: 'scotiabank_old', bank: 'Scotiabank', article: 'a', country: 'CA', sign: 'negative', dateOrder: 'mdy', headerless: true, kind: 'bank',
    test: ({ m, stats }) => m.date === 0 && m.amount === 1 && stats[2]?.nonEmpty > 0 && stats[2].dashes === stats[2].nonEmpty,
    patch(m, { nCols }) { m.description = Array.from({ length: nCols - 3 }, (_, i) => i + 3); },
  },
];

function describeFormat(f) {
  if (!f || f.id === 'generic') {
    return 'FinStore didn’t recognise this layout, so the columns below are a guess from their names and contents — check them before importing.';
  }
  const what = f.kind === 'aggregator' ? '' : ` ${f.product || (f.kind === 'card' ? 'credit card' : 'account')}`;
  return `Looks like ${f.article} ${f.bank}${what} export.`;
}

// ---------- reading a file into rows ----------

// A holdings list has no dates to find the data by: its header is the row of
// column words followed by rows with numbers in them.
const HOLDINGS_HEADER_WORD = /\b(symbol|ticker|quantity|qty|shares|units|price|value|market|cost|basis|book|name|description|security|fund|holding|investment|currency|account|cusip)\b/;

function findHeader(records, { holdings = false } = {}) {
  const limit = Math.min(records.length, 40);
  for (let i = 0; i < limit; i++) {
    const cells = records[i].cells.map((c) => c.trim());
    if (cells.length < 2) continue;
    const words = cells.filter((c) => c && (holdings ? HOLDINGS_HEADER_WORD : HEADER_WORD).test(normHeader(c))).length;
    const dates = cells.filter((c) => dateShape(c)).length;
    if (words < 2 || dates > 0) continue;
    const next = records.slice(i + 1, i + 6);
    if (holdings) {
      if (cells.some((c) => parseAmount(c) != null)) continue;
      if (next.some((r) => r.cells.some((c) => parseAmount(c) != null))) return i;
    } else if (next.some((r) => r.cells.some((c) => dateShape(c)))) return i;
  }
  return -1;
}

function readFile(text, { hasHeader, delimiter, holdings = false } = {}) {
  if (typeof text !== 'string' || !text.trim()) throw badRequest('That file is empty.');
  if (text.length > MAX_CHARS) throw badRequest('That file is larger than any bank statement FinStore has seen (over 20 MB). Try a shorter date range.');
  if (text.startsWith('PK') || text.includes('\u0000')) {
    throw badRequest('This looks like an Excel or other binary file, not a CSV. Most banks offer CSV on the same download page — or open it in a spreadsheet and save it as CSV.');
  }
  if (/^\s*(OFXHEADER|<\?xml|<OFX|<!doctype|<html)/i.test(stripBom(text))) {
    throw badRequest('This is an OFX/QFX (Quicken) or web file, which FinStore can’t read yet. Most banks offer CSV on the same download page.');
  }
  const delim = [',', ';', '\t', '|'].includes(delimiter) ? delimiter : detectDelimiter(text);
  const records = parseCsv(text, delim);
  if (!records.length) throw badRequest('That file has no rows in it.');

  let headerIdx = findHeader(records, { holdings });
  if (hasHeader === false) headerIdx = -1;
  let start;
  if (headerIdx >= 0) start = headerIdx + 1;
  else {
    // No header: data starts at the first row that has a date in it (a
    // number, for holdings), which skips any preamble ("Account 1234 —
    // statement as of …").
    start = records.findIndex((r) => r.cells.length >= 2 && r.cells.some((c) => (holdings ? parseAmount(c) != null : dateShape(c))));
    if (start < 0) start = 0;
    if (hasHeader === true) { headerIdx = start; start += 1; }
  }
  const data = records.slice(start);
  const width = modeOf(data.map((r) => r.cells.length)).value || 0;
  const headerCells = headerIdx >= 0 ? records[headerIdx].cells.map((c) => c.trim()) : [];
  const nCols = Math.max(width, headerCells.length);
  const headers = Array.from({ length: nCols }, (_, i) => headerCells[i] || `Column ${i + 1}`);
  return {
    delimiter: delim,
    hasHeader: headerIdx >= 0,
    headerLine: headerIdx >= 0 ? records[headerIdx].line : null,
    headers,
    norm: headerIdx >= 0 ? headers.map(normHeader) : null,
    nCols,
    data,
  };
}

const cellOf = (r, c) => (c == null ? '' : String(r.cells[c] ?? '').trim());

// Fill the investment columns a header names, for a file going into an
// investment account or read as holdings. A column already claimed as the
// "direction" (a Type column) is what the row did, in an investment file.
//
// `guessedDescription` is a description column picked from the contents
// rather than named by its header. In an investment file it gives way to a
// header that names an investment column — "Action" is what the row did and
// "Ticker" its security, however much they look like text — and a holdings
// list never uses one: only a header that names a holding is its name.
function investmentFromHeaders(m, norm, kind, { guessedDescription = false } = {}) {
  if (!norm) return m;
  const taken = new Set(Object.entries(m).flatMap(([, v]) => (Array.isArray(v) ? v : [v])).filter((v) => v != null));
  if (kind === 'investment' && !m.activity.length && m.direction != null) {
    m.activity = [m.direction];
    m.direction = null;
  }
  if (kind === 'investment' && guessedDescription) {
    const investField = (h) => Object.entries(INVEST_PATTERNS).some(([f, res]) => f !== 'value' && f !== 'cost' && res.some((re) => re.test(h)));
    const keep = m.description.filter((c) => !investField(norm[c]));
    for (const c of m.description) if (!keep.includes(c)) taken.delete(c);
    m.description = keep;
  }
  if (kind === 'holdings') {
    // A holdings list has no transactions: a column NAMED like an amount
    // ("Value") is what each line is worth, and a name column is the
    // security's name. What the contents suggested for a statement is dropped.
    for (const k of ['date', 'amount', 'debit', 'credit', 'balance', 'direction']) { if (m[k] != null) taken.delete(m[k]); m[k] = null; }
    for (const c of m.description) taken.delete(c);
    m.description = [];
    const named = mappingFromHeaders(norm);
    if (named.amount != null) { m.value = named.amount; taken.add(named.amount); }
    const nameCol = norm.findIndex((h, i) => !taken.has(i) && HOLDING_NAME.some((re) => re.test(h)));
    if (nameCol >= 0) { m.description = [nameCol]; taken.add(nameCol); }
  }
  const fields = kind === 'holdings' ? ['symbol', 'quantity', 'price', 'value', 'cost'] : ['activity', 'symbol', 'quantity', 'price', 'fees'];
  for (const field of fields) {
    if (field === 'activity' ? m.activity.length : m[field] != null) continue;
    let best = null;
    norm.forEach((h, i) => {
      if (taken.has(i)) return;
      const rank = INVEST_PATTERNS[field].findIndex((re) => re.test(h));
      if (rank >= 0 && (!best || rank < best.rank)) best = { i, rank };
    });
    if (!best) continue;
    taken.add(best.i);
    if (field === 'activity') m.activity = [best.i];
    else m[field] = best.i;
  }
  return m;
}

function guessMapping(file, kind = 'bank') {
  const { norm, data, nCols } = file;
  let m = norm ? mappingFromHeaders(norm) : EMPTY_MAPPING();
  const namedDescription = m.description.length > 0;
  // Fill only what the header didn't name — a header that names the amount is
  // trusted over any amount-looking column.
  const content = mappingFromContent(data, nCols, m, !norm);
  m = content.mapping;
  const dateKind = m.date != null ? analyzeDates(data.slice(0, 300).map((r) => cellOf(r, m.date))).kind : 'none';
  const set = new Set(norm || []);
  const ctx = {
    norm: norm || [],
    has: (h) => set.has(h),
    col: (h) => { const i = (norm || []).indexOf(h); return i >= 0 ? i : null; },
    filled: (c) => data.filter((r) => cellOf(r, c) !== '').length,
    first: (c) => (c == null ? null : data.map((r) => cellOf(r, c)).find(Boolean) || null),
    m, stats: content.stats, dateKind, nCols,
  };
  let format = { id: 'generic', bank: null, sign: null, kind: null };
  for (const sig of SIGNATURES) {
    if (!!sig.headerless !== !norm) continue;
    if (!sig.test(ctx)) continue;
    const extra = sig.patch ? sig.patch(m, ctx) || {} : {};
    format = { ...sig, ...extra };
    break;
  }
  if (kind !== 'bank') {
    // A known export's own description (a signature's patch) counts as named.
    const guessedDescription = !namedDescription && format.id === 'generic';
    m = investmentFromHeaders(m, norm, kind, { guessedDescription });
  }
  // A debit/credit or "type" column is only a direction when the amounts
  // themselves carry no sign; checked when rows are read.
  m.description = (m.description || []).filter((c) => c != null);
  return { mapping: m, format };
}

const intOrNull = (v, n) => (Number.isInteger(v) && v >= 0 && v < n ? v : null);
function sanitizeMapping(raw, nCols) {
  const m = EMPTY_MAPPING();
  if (!raw || typeof raw !== 'object') return m;
  for (const k of Object.keys(m)) {
    if (LIST_FIELDS.includes(k)) {
      const list = Array.isArray(raw[k]) ? raw[k] : raw[k] != null ? [raw[k]] : [];
      m[k] = [...new Set(list.map(Number).filter((v) => intOrNull(v, nCols) != null))];
    } else {
      m[k] = raw[k] == null || raw[k] === '' ? null : intOrNull(Number(raw[k]), nCols);
    }
  }
  return m;
}

const DIRECTION_OUT = /^(debit|dr|d|withdrawal|withdrawals|out|sale|purchase|charge|debit card|retrait)$/i;
const DIRECTION_IN = /^(credit|cr|c|deposit|deposits|in|return|refund|depot)$/i;
const directionOf = (v) => (DIRECTION_OUT.test(v) ? 'out' : DIRECTION_IN.test(v) ? 'in' : null);

/**
 * Every data row turned into {date, name, raw, balance, ...} — or into a reason
 * it couldn't be. `raw` is money-out-positive (Plaid's convention) when the file
 * says so itself (separate columns, or a debit/credit column); for a single
 * signed amount column it is the number exactly as written, and flipSign
 * decides what it means.
 */
function readRows(file, m, { dateOrder, decimalComma, accountValue, currency, altAmount = null }) {
  // An investment-activity file: what each row did, which security, how many
  // units. Read alongside the amount, since the row is an investment
  // transaction, not a purchase.
  const invest = m.activity.length > 0 || m.symbol != null || m.quantity != null || m.price != null;
  const out = { ok: [], unreadable: [], noAmount: 0, pending: 0, otherAccount: 0, balances: [], mode: 'amount' };
  // Only while the amount is still the column the layout chose; a person who
  // picked another column has said which one holds the money.
  const alt = altAmount && altAmount.primary === m.amount && altAmount.col !== m.amount ? altAmount : null;
  const money = [m.amount, m.debit, m.credit, alt?.col].filter((c) => c != null);
  const dc = decimalComma ?? detectDecimalComma(file.data.flatMap((r) => money.map((c) => cellOf(r, c))));
  if (m.amount == null) out.mode = 'columns';
  else if (m.direction != null) {
    const amounts = file.data.map((r) => parseAmount(cellOf(r, m.amount), dc)).filter((v) => v != null);
    const dirs = file.data.map((r) => directionOf(cellOf(r, m.direction)));
    const recognised = dirs.filter(Boolean).length;
    if (amounts.length && amounts.every((v) => v >= 0) && recognised >= 0.8 * file.data.length) out.mode = 'direction';
  }
  for (const r of file.data) {
    if (r.cells.every((c) => !c.trim())) continue;
    if (m.account != null && accountValue != null && cellOf(r, m.account) !== accountValue) { out.otherAccount++; continue; }
    if (m.status != null && /pending|en attente|processing|authori[sz]/i.test(cellOf(r, m.status))) { out.pending++; continue; }
    const rawDate = cellOf(r, m.date);
    const date = toIsoDate(rawDate, dateOrder);
    if (!date) {
      out.unreadable.push({ line: r.line, reason: rawDate ? `couldn’t read the date “${rawDate.slice(0, 30)}”` : 'no date' });
      continue;
    }
    if (date < '1990-01-01' || date > addDays(today(), 1)) {
      out.unreadable.push({ line: r.line, reason: `the date ${date} is ${date > today() ? 'in the future' : 'implausibly old'}` });
      continue;
    }
    const balance = m.balance != null ? parseAmount(cellOf(r, m.balance), dc) : null;
    let raw = null;
    let rowCurrency = null;
    if (m.amount != null) {
      let cell = cellOf(r, m.amount);
      if (!cell && alt && cellOf(r, alt.col)) { cell = cellOf(r, alt.col); rowCurrency = alt.currency; }
      raw = parseAmount(cell, dc);
      if (raw == null && cell) { out.unreadable.push({ line: r.line, reason: `couldn’t read the amount “${cell.slice(0, 20)}”` }); continue; }
      if (raw != null && out.mode === 'direction') {
        const dir = directionOf(cellOf(r, m.direction));
        if (!dir) {
          const label = cellOf(r, m.direction);
          out.unreadable.push({ line: r.line, reason: label ? `couldn’t tell whether “${label.slice(0, 24)}” is money in or out` : 'no direction' });
          continue;
        }
        raw = Math.abs(raw) * (dir === 'in' ? -1 : 1);
      }
    } else {
      const dCell = cellOf(r, m.debit);
      const cCell = cellOf(r, m.credit);
      const d = parseAmount(dCell, dc);
      const c = parseAmount(cCell, dc);
      if ((d == null && dCell) || (c == null && cCell)) {
        out.unreadable.push({ line: r.line, reason: `couldn’t read the amount “${(dCell || cCell).slice(0, 20)}”` });
        continue;
      }
      if (d != null || c != null) raw = Math.abs(d || 0) - Math.abs(c || 0);
    }
    if (balance != null) out.balances.push({ date, balance });
    const quantity = invest && m.quantity != null ? parseAmount(cellOf(r, m.quantity), dc) : null;
    // Opening-balance lines and the like: nothing moved, so nothing to import —
    // but the balance on them (Bank of America writes one) is still true.
    // Investment in-kind transfers (TRFIN/TRFOUT) and splits move shares with
    // $0 cash amount, so keep investment rows with a non-zero quantity.
    const hasUnits = invest && quantity != null && quantity !== 0;
    if ((raw == null || round2(raw) === 0) && !hasUnits) { out.noAmount++; continue; }
    if (raw == null) raw = 0;
    const curCell = m.currency != null ? cellOf(r, m.currency).toUpperCase() : '';
    const activity = invest ? cleanText(m.activity.map((c) => cellOf(r, c)).filter(Boolean).join(' ')) : null;
    const symbol = m.symbol != null ? cellOf(r, m.symbol).toUpperCase() || null : null;
    out.ok.push({
      line: r.line,
      date,
      // An activity row may have no description of its own: what it did and
      // to which security says it.
      name: cleanText(m.description.map((c) => cellOf(r, c)).filter(Boolean).join(' '))
        || cleanText([activity, symbol].filter(Boolean).join(' ')) || 'No description',
      raw: round2(raw),
      currency: /^[A-Z]{3}$/.test(curCell) ? curCell : rowCurrency || currency || null,
      csvCategory: m.category != null ? cellOf(r, m.category) : null,
      // An investment-activity export: what the row did, and its units.
      ...(invest ? {
        activity,
        symbol,
        quantity,
        price: m.price != null ? parseAmount(cellOf(r, m.price), dc) : null,
        fees: m.fees != null ? parseAmount(cellOf(r, m.fees), dc) : null,
      } : {}),
    });
  }
  out.decimalComma = dc;
  return out;
}

// A cash line in a holdings list: "Cash", "Cash & Cash Investments", a CUR:
// symbol. Money-market funds have tickers of their own and stay securities.
const CASH_LINE = /^(cash|cash (and|&) (cash )?(investments|equivalents)|cash balance|cur:[a-z]{3})$/i;

/**
 * Every line of a holdings list turned into {symbol, name, quantity, price,
 * value, cost} — or a reason it couldn't be. The value is the market value
 * column, or quantity × price where there isn't one. Total and subtotal lines
 * are left out: they are sums of the lines above, not holdings.
 */
function readHoldings(file, m, { decimalComma, currency }) {
  const out = { ok: [], unreadable: [], skipped: 0 };
  const money = [m.value, m.price, m.cost, m.quantity].filter((c) => c != null);
  const dc = decimalComma ?? detectDecimalComma(file.data.flatMap((r) => money.map((c) => cellOf(r, c))));
  for (const r of file.data) {
    const symbol = m.symbol != null ? cellOf(r, m.symbol).toUpperCase() : '';
    const name = cleanText(m.description.map((c) => cellOf(r, c)).filter(Boolean).join(' '));
    if (!symbol && !name) { out.skipped++; continue; }
    const num = (c) => (c == null ? null : parseAmount(cellOf(r, c), dc));
    const quantity = num(m.quantity);
    // "Total", "Account Total": a line with no units whose label says it is a
    // sum. (A fund can be called "Total Stock Market" — it has units.)
    if (quantity == null && /^((sub|grand|account|portfolio) ?)?totals?\b/i.test(symbol || name)) { out.skipped++; continue; }
    const price = num(m.price);
    const cost = num(m.cost);
    let value = num(m.value);
    if (value == null && quantity != null && price != null) value = round2(quantity * price);
    if (value == null) {
      out.unreadable.push({ line: r.line, reason: `no market value for ${symbol || name}` });
      continue;
    }
    const curCell = m.currency != null ? cellOf(r, m.currency).toUpperCase() : '';
    out.ok.push({
      line: r.line,
      symbol: symbol || null,
      name: name || null,
      quantity,
      price,
      value: round2(value),
      cost: cost == null ? null : round2(cost),
      currency: /^[A-Z]{3}$/.test(curCell) ? curCell : currency || null,
      cash: CASH_LINE.test(symbol) || (!symbol && CASH_LINE.test(name)),
    });
  }
  out.decimalComma = dc;
  return out;
}

// ---------- categories ----------

// The CSV's own category, when it maps cleanly onto FinStore's. Only exact
// names (after normalising case and punctuation) — "Bills" could be a utility or
// a loan, and a near-miss category silently bends a budget, so anything this
// table doesn't know falls through to the description keywords.
const CATEGORY_NAMES = {
  FOOD_AND_DRINK: ['groceries', 'grocery', 'supermarkets', 'supermarket', 'restaurants', 'restaurant', 'dining', 'dining out',
    'food', 'food and drink', 'food and dining', 'coffee shops', 'coffee', 'fast food', 'alcohol and bars', 'bars',
    'takeout', 'restaurants and bars', 'eating out', 'restaurant restaurant', 'epicerie', 'restaurants et bars'],
  GENERAL_MERCHANDISE: ['shopping', 'merchandise', 'general merchandise', 'clothing', 'electronics', 'electronics and software',
    'books', 'hobbies', 'department stores', 'sporting goods', 'merchandise and supplies', 'household', 'retail'],
  TRANSPORTATION: ['transportation', 'transport', 'auto and transport', 'gas', 'gas and fuel', 'fuel', 'gasoline', 'parking',
    'public transit', 'public transportation', 'ride share', 'rideshare', 'taxi', 'auto', 'car', 'tolls', 'auto and gas'],
  ENTERTAINMENT: ['entertainment', 'movies', 'movies and dvds', 'music', 'streaming', 'games', 'arts', 'amusement',
    'entertainment and recreation', 'recreation'],
  TRAVEL: ['travel', 'airfare', 'air travel', 'airlines', 'airline', 'hotel', 'hotels', 'lodging', 'vacation', 'travel and vacation'],
  RENT_AND_UTILITIES: ['rent', 'utilities', 'bills and utilities', 'phone', 'mobile phone', 'internet', 'cable', 'internet and cable',
    'electricity', 'gas and electric', 'water', 'housing', 'rent and utilities', 'communications', 'utility'],
  PERSONAL_CARE: ['personal care', 'fitness', 'gym', 'hair', 'spa and massage', 'beauty', 'health and fitness'],
  MEDICAL: ['medical', 'health', 'healthcare', 'health care', 'pharmacy', 'doctor', 'dentist', 'health and medical', 'medical and health'],
  BANK_FEES: ['fees', 'bank fees', 'fees and charges', 'service charges', 'service charge', 'finance charge', 'atm fee',
    'interest charged', 'late fee', 'fees and adjustments', 'bank charges'],
  HOME_IMPROVEMENT: ['home', 'home improvement', 'furnishings', 'home supplies', 'home and garden', 'furniture', 'lawn and garden'],
  GOVERNMENT_AND_NON_PROFIT: ['taxes', 'tax', 'charity', 'charitable donations', 'donations', 'gifts and donations', 'government'],
  GENERAL_SERVICES: ['services', 'education', 'insurance', 'childcare', 'business services', 'professional services'],
  LOAN_PAYMENTS: ['credit card payment', 'loan payment', 'loan payments', 'mortgage', 'loan', 'student loan', 'car payment', 'loan repayment'],
  INCOME: ['income', 'paycheck', 'paycheque', 'salary', 'payroll', 'interest income', 'dividends', 'dividend', 'investment income', 'wages', 'bonus'],
  TRANSFER: ['transfer', 'transfers', 'internal transfer', 'account transfer', 'e transfer', 'transfer between accounts'],
};
const CATEGORY_LOOKUP = new Map(Object.entries(CATEGORY_NAMES).flatMap(([cat, names]) => names.map((n) => [n, cat])));
const PLAID_PRIMARY = new Set(['FOOD_AND_DRINK', 'GENERAL_MERCHANDISE', 'TRANSPORTATION', 'ENTERTAINMENT', 'TRAVEL',
  'RENT_AND_UTILITIES', 'GENERAL_SERVICES', 'PERSONAL_CARE', 'MEDICAL', 'HOME_IMPROVEMENT', 'GOVERNMENT_AND_NON_PROFIT',
  'BANK_FEES', 'LOAN_PAYMENTS', 'LOAN_DISBURSEMENTS', 'TRANSFER_IN', 'TRANSFER_OUT', 'INCOME', 'OTHER']);
const normCat = (s) => deaccent(s).toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();

const bySign = (cat, amount) => (cat === 'TRANSFER' ? (amount > 0 ? 'TRANSFER_OUT' : 'TRANSFER_IN') : cat);

export function csvCategory(raw, amount) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  if (PLAID_PRIMARY.has(s.toUpperCase()) && s.toUpperCase() !== 'OTHER') return s.toUpperCase();
  // "Merchandise & Supplies-Groceries" (Amex), "Bills: Phone" (YNAB): the most
  // specific part first, then the whole thing.
  const parts = s.split(/\s*[-:/>|]\s*/).filter(Boolean).reverse();
  for (const p of [...parts, s]) {
    let cat = CATEGORY_LOOKUP.get(normCat(p));
    if (!cat) continue;
    if (cat === 'INCOME' && amount > 0) continue;   // "income" on money going out is not income
    cat = bySign(cat, amount);
    return cat;
  }
  return null;
}

// What a description says on its own, for files with no category column (most
// bank exports). Short and deliberately conservative: a merchant it doesn't
// know falls back rather than being forced into the nearest bucket, and the
// user's own rules run afterwards anyway. `expect` is which way the money
// should move, which is the evidence the sign guess uses.
const KEYWORDS = [
  [/\b(payroll|salary|direct dep(osit)?|pay ?cheque|paycheck|pay from|wages|dir dep|paie|depot direct|salaire)\b/, 'INCOME', 'INCOME_WAGES', 'in'],
  [/\b(interest (paid|earned|credit)|int paid|interest deposit)\b/, 'INCOME', 'INCOME_INTEREST_EARNED', 'in'],
  [/\bdividends?\b/, 'INCOME', 'INCOME_DIVIDENDS', 'in'],
  [/\b(gst ?credit|canada child|ccb|cra refund|tax refund|irs treas)\b/, 'INCOME', 'INCOME_TAX_REFUND', 'in'],
  [/\b(payment (thank you|received)|thank you for your payment|paiement merci|payment - thank you|autopay payment)\b/, 'LOAN_PAYMENTS', null, 'in'],
  [/\b(credit card payment|card payment|visa payment|mastercard payment|amex payment|mortgage|loan payment|student loan)\b/, 'LOAN_PAYMENTS', null, 'out'],
  [/\b(nsf|overdraft|service charge|monthly fee|account fee|annual fee|interest charge|foreign transaction fee|atm fee|monthly plan fee)\b/, 'BANK_FEES', null, 'out'],
  [/\b(uber ?eats|doordash|skip ?the ?dishes|grubhub|starbucks|tim hortons|tims|second cup|coffee|cafe|dunkin|mcdonald|subway|restaurant|pizza|sushi|burger|chipotle|a&w|pub|bistro|loblaws|no frills|sobeys|safeway|freshco|food basics|whole foods|trader joe|kroger|superstore|longo|farm boy|metro inc|provigo|maxi|grocery|groceries|t&t)\b/, 'FOOD_AND_DRINK', null, 'out'],
  [/\b(uber|lyft|presto|ttc|go transit|translink|compass|opus|petro|shell|esso|chevron|exxon|parking|impark|green p|gas station|mobil|ultramar|husky)\b/, 'TRANSPORTATION', null, 'out'],
  [/\b(netflix|spotify|disney|cineplex|steam|playstation|xbox|youtube|crave|apple music|amc theat)\b/, 'ENTERTAINMENT', null, 'out'],
  [/\b(air canada|westjet|porter|airbnb|expedia|hotel|marriott|hilton|delta air|united air|american air|booking com|via rail)\b/, 'TRAVEL', null, 'out'],
  [/\b(pharmacy|drug mart|shoppers drug|rexall|cvs|walgreens|dental|dentist|clinic|physio|optometr)\b/, 'MEDICAL', null, 'out'],
  [/\b(goodlife|fitness|gym|barber|salon|spa)\b/, 'PERSONAL_CARE', null, 'out'],
  [/\b(home depot|rona|lowes|ikea|canadian tire)\b/, 'HOME_IMPROVEMENT', null, 'out'],
  [/\b(amazon|amzn|walmart|best buy|winners|target|costco|dollarama|indigo|hudsons bay|the bay|apple store)\b/, 'GENERAL_MERCHANDISE', null, 'out'],
  [/\b(rent|hydro|enbridge|rogers|bell canada|bell mobility|telus|fido|koodo|freedom mobile|virgin plus|comcast|xfinity|verizon|at&t|t mobile|spectrum|utilities|utility|electric|toronto water)\b/, 'RENT_AND_UTILITIES', null, 'out'],
  [/\b(insurance|intact|desjardins ins|state farm|geico)\b/, 'GENERAL_SERVICES', null, 'out'],
  [/\b(cra|canada revenue|irs|tax payment|donation|charity|red cross|unicef)\b/, 'GOVERNMENT_AND_NON_PROFIT', null, 'out'],
  // A debit-card purchase. Canadian statements write "INTERAC PURCHASE" (or
  // "POS", "DEBIT PURCHASE") before the shop's name; Interac is the card
  // network here, not a transfer. Spending, with no category of its own — the
  // shop's name decides that, through the patterns above or the user's rules.
  [/\b(interac purchase|interac retail purchase|debit purchase|pos purchase|point of sale|achat interac|paiement direct)\b/, null, null, 'out'],
  // Interac e-Transfer is the money-moving one ("INTERAC E-TRANSFER"); bare
  // "interac" is not evidence of a transfer.
  [/\b(e ?transfer|zelle|venmo|transfer|tfr|xfer|etfr|wire|e tfr|virement)\b/, 'TRANSFER', null, null],
];
const keyText = (name) => ` ${deaccent(name).toLowerCase().replace(/['’]/g, '').replace(/[*_#.]/g, ' ').replace(/\s+/g, ' ')} `;

export function keywordCategory(name, amount) {
  const t = keyText(name);
  for (const [re, cat, detail] of KEYWORDS) {
    if (!re.test(t)) continue;
    // Recognised as a purchase, but the words name no category: the default
    // (spending out, unknown money in) is the right answer.
    if (!cat) return null;
    // A keyword that says "income" on money going OUT is a deduction, a fee, a
    // payment to an employer — not income; keep looking.
    if (cat === 'INCOME' && amount > 0) continue;
    return { category: bySign(cat, amount), detail };
  }
  return null;
}
const expectedDirection = (name) => {
  const t = keyText(name);
  for (const [re, , , expect] of KEYWORDS) if (re.test(t)) return expect;
  return null;
};

/**
 * The category a row starts with, before the user's rules. Unrecognised money
 * IN defaults to TRANSFER_IN, not OTHER: OTHER is spending, and a deposit filed
 * there would quietly cancel out real spending in the same bucket. TRANSFER_IN
 * is neither spending nor income — and it is what the refund matcher looks for,
 * so a real refund still finds the charge it cancels.
 */
export function categorise(row, amount) {
  const fromCsv = csvCategory(row.csvCategory, amount);
  if (fromCsv) return { category: fromCsv, detail: null };
  // A brokerage's activity export put into a bank account: a buy or a
  // deposit is money moving between your own holdings, never a purchase.
  if (row.activity != null) return investmentCategory(row, amount);
  const kw = keywordCategory(row.name, amount);
  if (kw) return kw;
  return { category: amount < 0 ? 'TRANSFER_IN' : 'OTHER', detail: null };
}

// ---------- investment activity ----------

// What a row of investment activity did, in the vocabulary Plaid's
// investment transactions use (type, subtype), which is what performance,
// contribution room, tax and the flow classifier read. First match wins, so
// "dividend reinvestment" is a buy and "transfer fee" a fee. Anything
// unrecognised is plain cash with no subtype: the flow classifier decides, and
// nothing counts it as a contribution on a guess.
const INVESTMENT_TYPES = [
  [/\breinvest/, 'buy', 'dividend reinvestment'],
  [/\b(dividends?|div|distributions?)\b/, 'cash', 'dividend'],
  [/\binterest\b/, 'cash', 'interest'],
  [/\b(fees?|commissions?)\b/, 'fee', 'fee'],
  [/\b(contributions?|contrib)\b/, 'cash', 'contribution'],
  [/\b(withdrawals?|withdraw|redemption)\b/, 'cash', 'withdrawal'],
  [/\b(buy|bought)\b/, 'buy', 'buy'],
  [/\b(sell|sold)\b/, 'sell', 'sell'],
  // An account moved from or to another institution (Wealthsimple's TRFIN and
  // TRFOUT): the money was already invested, so it is not a contribution and
  // spends no TFSA or RRSP room when it comes from the same kind of account.
  [/\b(trfin|trfout|institutional transfers?)\b/, 'transfer', 'account transfer'],
  [/\b(deposits?|eft|e ?transfer|transfers?|moneymovement|money movement)\b/, 'cash', null],
];

export function investmentType(row, amount) {
  // The activity column first, the description only without one: a buy of
  // a fund called "Dividend Growth" is a buy.
  for (const text of [row.activity, row.name]) {
    if (!text) continue;
    const t = keyText(text);
    for (const [re, type, subtype] of INVESTMENT_TYPES) {
      if (!re.test(t)) continue;
      // Money moved in or out with no word for which: the sign says.
      if (type === 'cash' && subtype == null) return { type, subtype: amount < 0 ? 'deposit' : 'withdrawal' };
      return { type, subtype };
    }
  }
  return { type: 'cash', subtype: null };
}

function investmentCategory(row, amount) {
  const { type, subtype } = investmentType(row, amount);
  if (subtype === 'dividend' && amount < 0) return { category: 'INCOME', detail: 'INCOME_DIVIDENDS' };
  if (subtype === 'interest' && amount < 0) return { category: 'INCOME', detail: 'INCOME_INTEREST_EARNED' };
  if (type === 'fee' && amount > 0) return { category: 'BANK_FEES', detail: null };
  return { category: amount < 0 ? 'TRANSFER_IN' : 'TRANSFER_OUT', detail: null };
}

// ---------- which way is money out? ----------

/**
 * Guess whether the file writes spending as positive (FinStore's own,
 * Plaid's, convention) or negative, from the evidence in the rows:
 *   - the bank's known convention, when the export was recognised;
 *   - payroll, interest and "payment — thank you" rows, which are money in;
 *   - recognisable purchases (groceries, coffee, fuel), which are money out;
 *   - the balance of signs: most rows in a bank or card file are spending.
 * The guess comes with its reason and a confidence, and the UI shows a live
 * example either way — a flipped sign files every purchase as income.
 */
export function guessSign(rows, mode, format = {}) {
  if (mode === 'columns') {
    return { flipSign: false, confidence: 'high', reason: 'Money out and money in are in separate columns, so there’s nothing to guess.' };
  }
  if (mode === 'direction') {
    return { flipSign: false, confidence: 'high', reason: 'Each row says whether it’s a debit or a credit, so there’s nothing to guess.' };
  }
  if (!rows.length) return { flipSign: false, confidence: 'low', reason: 'No readable rows to judge from.' };
  let flip = 0;
  let keep = 0;
  const why = { flip: [], keep: [] };
  const short = (n) => (n.length > 36 ? `${n.slice(0, 34)}…` : n);
  const vote = (side, w, text) => { if (side === 'flip') flip += w; else keep += w; why[side].push(text); };

  if (format.sign === 'negative') vote('flip', 4, `${format.bank} writes spending as negative numbers`);
  if (format.sign === 'positive') vote('keep', 4, `${format.bank} writes spending as positive numbers`);

  const neg = rows.filter((r) => r.raw < 0).length;
  const share = neg / rows.length;
  if (share >= 0.6) vote('flip', 2, `${neg} of ${rows.length} rows are negative, and most rows in a statement are spending`);
  else if (share <= 0.4) vote('keep', 2, `${rows.length - neg} of ${rows.length} rows are positive, and most rows in a statement are spending`);

  const income = rows.filter((r) => expectedDirection(r.name) === 'in' && r.raw !== 0);
  if (income.length) {
    const pos = income.filter((r) => r.raw > 0).length;
    const negs = income.filter((r) => r.raw < 0).length;
    if (pos > negs) vote('flip', 3, `deposits like “${short(income.find((r) => r.raw > 0).name)}” are positive`);
    else if (negs > pos) vote('keep', 3, `deposits like “${short(income.find((r) => r.raw < 0).name)}” are negative`);
  }
  // Investment activity: a buy or a fee is money leaving the account's cash, a
  // sale, a dividend or a contribution money arriving. Only rows whose
  // activity says so by itself count — a bare "transfer" is read from its sign.
  // Unit-only rows with $0 cash carry no sign signal and are excluded.
  const acts = rows.filter((r) => r.activity != null && r.raw !== 0).map((r) => {
    const a = investmentType(r, 1);
    const b = investmentType(r, -1);
    if (a.type !== b.type || a.subtype !== b.subtype) return null;
    const dir = a.type === 'buy' || a.type === 'fee' || a.subtype === 'withdrawal' ? 'out'
      : a.type === 'sell' || ['dividend', 'interest', 'contribution'].includes(a.subtype) ? 'in' : null;
    return dir ? { r, dir } : null;
  }).filter(Boolean);
  if (acts.length) {
    const flips = acts.filter(({ r, dir }) => (dir === 'out' ? r.raw < 0 : r.raw > 0));
    const keeps = acts.filter(({ r, dir }) => (dir === 'out' ? r.raw > 0 : r.raw < 0));
    if (flips.length > keeps.length) vote('flip', 3, `${flips[0].dir === 'out' ? 'buys' : 'dividends and sales'} like “${short(flips[0].r.name)}” are ${flips[0].dir === 'out' ? 'negative' : 'positive'}`);
    else if (keeps.length > flips.length) {
      const k = keeps[0];
      vote('keep', 3, `${k.dir === 'out' ? 'buys' : 'dividends and sales'} like “${short(k.r.name)}” are ${k.dir === 'out' ? 'positive' : 'negative'}`);
    }
  }
  const spend = rows.filter((r) => expectedDirection(r.name) === 'out' && r.raw !== 0);
  if (spend.length >= 2) {
    const negs = spend.filter((r) => r.raw < 0).length;
    const pos = spend.filter((r) => r.raw > 0).length;
    if (negs > pos * 2) vote('flip', 2, `purchases like “${short(spend.find((r) => r.raw < 0).name)}” are negative`);
    else if (pos > negs * 2) vote('keep', 2, `purchases like “${short(spend.find((r) => r.raw > 0).name)}” are positive`);
  }

  const flipSign = flip > keep;
  const [win, lose] = flipSign ? [flip, keep] : [keep, flip];
  const confidence = win - lose >= 4 && lose <= 2 ? 'high' : 'low';
  const reasons = why[flipSign ? 'flip' : 'keep'];
  const lead = flipSign ? 'Spending looks negative in this file' : 'Spending looks positive in this file';
  return {
    flipSign,
    confidence,
    reason: reasons.length ? `${lead}: ${reasons.join('; ')}.` : `${lead}, but there’s little to go on — check the example.`,
  };
}

// ---------- preview ----------

// Which kind of file this is for the account it is going into: a holdings
// list when asked for one, investment activity for an investment account, a
// bank statement otherwise.
const kindFor = ({ mode, accountType }) => (mode === 'holdings' ? 'holdings' : accountType === 'investment' ? 'investment' : 'bank');

function interpret(text, opts = {}) {
  const account = opts.accountId != null && opts.accountId !== '' ? targetAccount(Number(opts.accountId)) : null;
  const kind = kindFor({ mode: opts.mode, accountType: account?.type ?? opts.accountType });
  // What the person confirmed for this account last time comes before any
  // guess — including which row is the header and what separates the
  // columns — unless this request says otherwise.
  const saved = account && !opts.mapping ? getMapping(account.id, kind) : null;
  const readOpts = {
    hasHeader: opts.hasHeader ?? (saved && !saved.hasHeader ? false : undefined),
    delimiter: opts.delimiter ?? saved?.delimiter ?? undefined,
    holdings: kind === 'holdings',
  };
  const file = readFile(text, readOpts);
  const guess = guessMapping(file, kind);
  const fromSaved = saved ? fromStored(saved.mapping, file, { nCols: saved.nCols }) : null;
  let mapping;
  let mappingSource;
  if (opts.mapping) { mapping = sanitizeMapping(opts.mapping, file.nCols); mappingSource = 'request'; }
  else if (fromSaved) { mapping = sanitizeMapping(fromSaved, file.nCols); mappingSource = 'saved'; }
  else { mapping = guess.mapping; mappingSource = 'guess'; }
  const format = guess.format;
  const savedInfo = saved
    ? { applied: mappingSource === 'saved', updatedAt: saved.updatedAt,
      reason: mappingSource === 'saved' ? null : 'This file’s columns aren’t the ones saved for this account, so they were guessed afresh.' }
    : null;

  if (kind === 'holdings') {
    const rows = readHoldings(file, mapping, { currency: account?.currency || format.currency || null });
    return { file, mapping, format, kind, account, mappingSource, saved: savedInfo, holdings: rows };
  }

  const dateValues = mapping.date != null ? file.data.map((r) => cellOf(r, mapping.date)) : [];
  const dates = analyzeDates(dateValues, (mappingSource === 'saved' && saved.dateOrder) || format.dateOrder || null);
  // A saved day/month order answers an ambiguous column; a file that settles
  // the question itself is believed over it.
  const dateOrder = ['mdy', 'dmy'].includes(opts.dateOrder) ? opts.dateOrder
    : dates.order || (mappingSource === 'saved' && dates.ambiguous ? saved.dateOrder : null) || null;
  const accountValues = mapping.account != null
    ? [...file.data.reduce((acc, r) => { const v = cellOf(r, mapping.account); if (v) acc.set(v, (acc.get(v) || 0) + 1); return acc; }, new Map())]
      .map(([value, rows]) => ({ value, rows }))
    : [];
  const multiAccount = accountValues.length > 1;
  const accountValue = multiAccount && opts.accountValue != null && accountValues.some((a) => a.value === opts.accountValue)
    ? opts.accountValue : null;
  // Read with the order in effect — or the suggestion while the question is
  // still open, so the preview has something to show.
  const rows = readRows(file, mapping, {
    dateOrder: dateOrder || dates.suggested || 'mdy', accountValue, currency: format.currency || null, altAmount: format.altAmount,
  });
  // The currency most of the rows being imported are in — for a file holding
  // a CAD and a USD account, that's the one chosen, not the file's busier one.
  const currency = modeOf(rows.ok.map((r) => r.currency).filter(Boolean)).value || format.currency || null;
  let sign = guessSign(rows.ok, rows.mode, format);
  if (mappingSource === 'saved' && saved.flipSign != null && rows.mode === 'amount') {
    sign = {
      flipSign: saved.flipSign,
      confidence: 'high',
      reason: `Read the way you confirmed for this account: spending is written as ${saved.flipSign ? 'negative' : 'positive'} numbers.`,
    };
  }
  return {
    file, mapping, format, kind, account, mappingSource, saved: savedInfo,
    dates, dateOrder, accountValues, multiAccount, accountValue, rows, sign, currency,
  };
}

/**
 * What a file looks like and what FinStore makes of it, before anything is
 * written. Pass `overrides` (mapping, dateOrder, flipSign, hasHeader, delimiter,
 * accountValue) to see the file read a different way; the response always
 * reports the reading in effect.
 */
function previewHoldings(it) {
  const { file, mapping, holdings } = it;
  const total = round2(holdings.ok.reduce((t, h) => t + h.value, 0));
  return {
    kind: 'holdings',
    delimiter: file.delimiter,
    hasHeader: file.hasHeader,
    headers: file.headers,
    rows: file.data.slice(0, 20).map((r) => Array.from({ length: file.nCols }, (_, i) => r.cells[i] ?? '')),
    totalRows: file.data.length,
    format: { id: 'holdings', bank: null, product: null, kind: 'investment', country: null, description: describeSource(it) },
    mapping,
    mappingSource: it.mappingSource,
    saved: it.saved,
    problems: mappingProblems(mapping, 'holdings'),
    counts: {
      readable: holdings.ok.length,
      unreadable: holdings.unreadable.length,
      unreadableSample: holdings.unreadable.slice(0, 5),
      skipped: holdings.skipped,
    },
    total,
    holdings: holdings.ok.slice(0, 20),
  };
}

// The sentence at the top of the preview: the saved layout, when it was used,
// says so — that is what the person will want to check first.
function describeSource(it) {
  if (it.mappingSource === 'saved') return `Read with the columns you confirmed for ${it.account.name} last time.`;
  if (it.kind === 'holdings') return 'Read as a list of holdings. Check the columns before importing.';
  return describeFormat(it.format);
}

export function previewCsv(text, overrides = {}) {
  const it = interpret(text, overrides);
  if (it.kind === 'holdings') return previewHoldings(it);
  const { file, mapping, format, dates, rows, sign } = it;
  const flipSign = typeof overrides.flipSign === 'boolean' ? overrides.flipSign : sign.flipSign;
  const final = (r) => round2(flipSign ? -r.raw : r.raw);
  const okDates = rows.ok.map((r) => r.date).sort();
  const example = (want) => {
    const r = rows.ok.find((x) => expectedDirection(x.name) === want);
    return r ? { name: r.name, raw: r.raw, amount: final(r), expect: want } : null;
  };
  const suggestedType = format.kind === 'card' ? 'credit' : format.kind === 'investment' ? 'investment' : 'depository';
  const country = format.country || null;
  return {
    delimiter: file.delimiter,
    hasHeader: file.hasHeader,
    headers: file.headers,
    rows: file.data.slice(0, 20).map((r) => Array.from({ length: file.nCols }, (_, i) => r.cells[i] ?? '')),
    totalRows: file.data.length,
    kind: it.kind,
    format: {
      id: format.id, bank: format.bank || null, product: format.product || null, kind: format.kind || null,
      country, description: describeSource(it),
    },
    mapping,
    mappingSource: it.mappingSource,
    saved: it.saved,
    problems: mappingProblems(mapping, it.kind),
    dates: {
      order: it.dateOrder, ambiguous: !!dates.ambiguous, needsAnswer: !!dates.ambiguous && !it.dateOrder, suggested: dates.suggested,
      example: dates.example || null, conflict: !!dates.conflict, settledBy: dates.settledBy || null,
    },
    sign: { ...sign, flipSign, guessed: sign.flipSign, mode: rows.mode },
    examples: { out: example('out'), in: example('in') },
    accounts: it.multiAccount ? it.accountValues : [],
    accountValue: it.accountValue,
    counts: {
      readable: rows.ok.length,
      unreadable: rows.unreadable.length,
      unreadableSample: rows.unreadable.slice(0, 5),
      noAmount: rows.noAmount,
      pending: rows.pending,
      otherAccount: rows.otherAccount,
      withBalance: rows.balances.length,
      // Rows kept in their own currency (an RBC file's other account, a
      // currency column), said out loud rather than folded in silently.
      otherCurrency: rows.ok.filter((r) => r.currency && it.currency && r.currency !== it.currency).length,
    },
    dateRange: okDates.length ? { from: okDates[0], to: okDates[okDates.length - 1] } : null,
    sample: rows.ok.slice(0, 8).map((r) => {
      const amount = final(r);
      return {
        line: r.line, date: r.date, name: r.name, amount, currency: r.currency, category: categorise(r, amount).category,
        ...(r.activity != null ? { activity: investmentType(r, amount), symbol: r.symbol, quantity: r.quantity, price: r.price } : {}),
      };
    }),
    suggestedAccount: {
      // An aggregator export (Mint, YNAB) names the account in a column, not
      // in its layout.
      name: format.kind === 'aggregator'
        ? it.accountValue || ''
        : [format.bank, format.product && format.product[0].toUpperCase() + format.product.slice(1)].filter(Boolean).join(' '),
      type: suggestedType,
      subtype: suggestedType === 'credit' ? 'credit card' : suggestedType === 'investment' ? 'brokerage' : (format.product === 'savings' ? 'savings' : 'checking'),
      currency: it.currency || (country === 'CA' ? 'CAD' : country === 'US' ? 'USD' : null),
    },
  };
}

// ---------- duplicates ----------

const compact = (s) => deaccent(s).toLowerCase().replace(/[^a-z0-9]/g, '');
const STOP = new Set(['the', 'and', 'pos', 'purchase', 'payment', 'debit', 'credit', 'card', 'visa', 'mastercard', 'interac',
  'online', 'www', 'com', 'inc', 'ltd', 'llc', 'store', 'from', 'for']);
const tokens = (s) => new Set(deaccent(s).toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 3 && !STOP.has(w)));

/**
 * Does a CSV description name the same thing as an existing row? Bank feeds
 * clean names ("Loblaws") while statements keep the raw descriptor ("LOBLAWS
 * #1234 TORONTO ON"), so this is generous on wording — the date and the exact
 * amount carry most of the weight of a match.
 */
export function similarName(a, b) {
  if (!a || !b) return false;
  const ka = merchantKey(a);
  if (ka && ka === merchantKey(b)) return true;
  const ca = compact(a);
  const cb = compact(b);
  if (ca.length >= 4 && cb.length >= 4 && (ca.includes(cb) || cb.includes(ca))) return true;
  const ta = tokens(a);
  const tb = tokens(b);
  if (!ta.size || !tb.size) return false;
  let shared = 0;
  for (const w of ta) if (tb.has(w)) shared++;
  return shared / Math.min(ta.size, tb.size) >= 0.5;
}

/**
 * The id a row gets, derived from the row rather than assigned: the same row
 * imported twice gets the same id, so a second import of the same (or an
 * overlapping) file inserts nothing twice. Two genuinely identical charges on one
 * day — two coffees — stay distinct through the occurrence index, which counts
 * same-day lookalikes in file order. The amount enters unsigned so a file
 * re-imported with the sign flipped is still recognised as the same rows.
 */
export function transactionId(accountId, date, amount, name, occurrence) {
  const key = `${accountId}|${date}|${Math.abs(amount).toFixed(2)}|${compact(name)}|${occurrence}`;
  return `csv_${crypto.createHash('sha1').update(key).digest('hex').slice(0, 24)}`;
}

const MATCH_WINDOW_DAYS = 2;

const sameName = (a, b) => similarName(a.name, b.name) || similarName(a.name, b.merchant) || similarName(a.merchant, b.name);

/**
 * Pair rows that are the same purchase seen twice: the same money to the cent,
 * at most MATCH_WINDOW_DAYS apart (a statement dates by posting, the feed by
 * purchase), under a similar name. Nearest day first across every row, and
 * each existing row used once — two $4.50 coffees on one side can only cancel
 * two on the other. `allowed(incoming, existing)` vetoes a pair the dates alone
 * can't rule out (see coverage below). Returns Map incoming -> existing.
 */
function pairNear(incoming, existing, { claimed = new Set(), allowed = () => true, same = sameName } = {}) {
  const byCents = new Map();
  for (const t of existing) {
    const k = Math.round(t.amount * 100);
    if (!byCents.has(k)) byCents.set(k, []);
    byCents.get(k).push(t);
  }
  const pairs = new Map();
  for (let gap = 0; gap <= MATCH_WINDOW_DAYS; gap++) {
    for (const r of incoming) {
      if (pairs.has(r)) continue;
      const hit = (byCents.get(Math.round(r.amount * 100)) || []).find((t) => !claimed.has(t.id)
        && Math.abs(daysBetween(t.date, r.date)) === gap && same(r, t) && allowed(r, t));
      if (!hit) continue;
      claimed.add(hit.id);
      pairs.set(r, hit);
    }
  }
  return pairs;
}

// Which days a source can speak for. A near match a day or two apart is only
// evidence of a duplicate when both sides could have held the purchase: the
// first day of February's statement is not a copy of the last day of
// January's, it's the next coffee. So:
//   - between two imports, both rows must fall inside BOTH files' date ranges
//     (the overlap of two statements); adjacent statements share no days, and
//     a real overlap re-imports the same rows under the same ids anyway;
//   - against the bank feed, the imported row must not predate the feed's
//     earliest row for that account — the feed can't hold a purchase from
//     before it started, and the coffee on the eve of its first day is a
//     different coffee.
const feedStart = (accountId) => db.prepare(`
  SELECT MIN(date) AS d FROM transactions
  WHERE account_id = ? AND import_id IS NULL AND split_of IS NULL AND id NOT LIKE 'manual-%'`).get(accountId)?.d || null;
const importRange = (importId) => db.prepare('SELECT date_from AS f, date_to AS t FROM imports WHERE id = ?').get(importId) || null;
const within = (d, range) => !!range && (!range.f || d >= range.f) && (!range.t || d <= range.t);

/**
 * After a sync: a feed row for a purchase a CSV import already holds replaces
 * the imported copy rather than sitting beside it, keeping whatever was decided
 * about it (relink.js retireTransaction). The reverse of plan()'s "in_feed"
 * skip, for statements imported before the bank was linked, or before the
 * feed's history reached back to them. Only posted feed rows replace an
 * imported one: a pending amount can still change. Runs inside the sync's
 * transaction. Returns how many imported rows were replaced.
 */
export function replaceImportedTwins(feedIds) {
  if (!feedIds?.length) return 0;
  const getFeed = db.prepare('SELECT id, account_id, date, name, merchant, amount FROM transactions WHERE id = ? AND pending = 0');
  const byAccount = new Map();
  for (const id of feedIds) {
    const t = getFeed.get(id);
    if (!t) continue;
    if (!byAccount.has(t.account_id)) byAccount.set(t.account_id, []);
    byAccount.get(t.account_id).push(t);
  }
  let replaced = 0;
  for (const [accountId, feed] of byAccount) {
    const dates = feed.map((t) => t.date).sort();
    const imported = db.prepare(`
      SELECT id, date, name, merchant, amount, import_id FROM transactions
      WHERE account_id = ? AND import_id IS NOT NULL AND date BETWEEN ? AND ?`)
      .all(accountId, addDays(dates[0], -MATCH_WINDOW_DAYS), addDays(dates[dates.length - 1], MATCH_WINDOW_DAYS));
    if (!imported.length) continue;
    const start = feedStart(accountId);
    const pairs = pairNear(feed, imported, { allowed: (f, c) => !start || c.date >= start });
    for (const [f, c] of pairs) replaced += retireTransaction(c.id, f.id);
  }
  return replaced;
}

// ---------- import ----------

const NEW_TYPES = {
  depository: { kind: 'cash', subtypes: ['checking', 'savings', 'other'] },
  credit: { kind: 'credit', subtypes: ['credit card'] },
  investment: { kind: 'investment', subtypes: ['brokerage', 'tfsa', 'rrsp', 'fhsa', 'resp', 'roth', 'ira', '401k', 'hsa', 'crypto', 'other'] },
};

function targetAccount(accountId) {
  const a = db.prepare(`
    SELECT a.*, i.is_manual, i.institution_name FROM accounts a JOIN items i ON i.id = a.item_id WHERE a.id = ?`).get(accountId);
  if (!a) throw notFound('That account no longer exists.');
  return a;
}

function validateNewAccount(n) {
  if (!n || typeof n !== 'object') throw badRequest('Choose an account to import into, or describe a new one.');
  const name = cleanText(n.name);
  if (!name) throw badRequest('The new account needs a name.');
  const type = hasKey(NEW_TYPES, n.type) ? n.type : null;
  if (!type) throw badRequest('A new account is a bank account, a credit card or an investment account.');
  const subtype = NEW_TYPES[type].subtypes.includes(n.subtype) ? n.subtype : NEW_TYPES[type].subtypes[0];
  const currency = String(n.currency || '').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw badRequest('The new account needs a currency.');
  let balance = null;
  if (n.balance != null && n.balance !== '') {
    balance = Number(n.balance);
    if (!Number.isFinite(balance)) throw badRequest('The balance must be a number.');
  }
  return { name, type, subtype, currency, balance };
}

// End-of-day balances from the file's balance column. Statements list several
// rows per day, so the day's closing balance is the last row of that day in time
// order — the FIRST of them in a newest-first file.
function dailyBalances(balances, accountType) {
  if (!balances.length) return [];
  const newestFirst = balances[0].date > balances[balances.length - 1].date;
  const byDate = new Map();
  for (const b of newestFirst ? [...balances].reverse() : balances) byDate.set(b.date, b.balance);
  let list = [...byDate.entries()].sort((x, y) => (x[0] < y[0] ? -1 : 1));
  // FinStore stores what's owed on a card as a positive number, as Plaid does.
  // Card exports that write the balance as negative get turned round.
  if (accountType === 'credit') {
    const nonzero = list.filter(([, v]) => v !== 0);
    if (nonzero.length && nonzero.filter(([, v]) => v < 0).length > nonzero.length / 2) list = list.map(([d, v]) => [d, -v]);
  }
  return list.map(([d, v]) => [d, round2(v)]);
}

/**
 * Rewrite the snapshots imports contributed to one account, from the imports
 * that still exist (later imports win a date they share). Import snapshots
 * replace RECONSTRUCTED points — a balance the bank printed beats one derived
 * from transactions — but never an observed one from a sync or a value a person
 * typed.
 */
function rebuildImportedBalances(accountId) {
  db.prepare(`DELETE FROM balance_snapshots WHERE account_id = ? AND source = 'import'`).run(accountId);
  const merged = new Map();
  for (const imp of db.prepare('SELECT balances FROM imports WHERE account_id = ? ORDER BY id').all(accountId)) {
    for (const [d, v] of JSON.parse(imp.balances || '[]')) merged.set(d, v);
  }
  const ins = db.prepare(`
    INSERT INTO balance_snapshots (account_id, date, balance, source, is_valuation) VALUES (?, ?, ?, 'import', 0)
    ON CONFLICT(account_id, date) DO UPDATE SET balance = excluded.balance, source = 'import', is_valuation = 0
    WHERE balance_snapshots.source = 'reconstructed'`);
  for (const [d, v] of merged) ins.run(accountId, d, v);
  return merged;
}

/**
 * The headline balance of an account FinStore can't sync: the most recent
 * dated statement of it, whether a valuation typed on Connections or the
 * closing balance of an imported file (a tie goes to the person). A linked
 * account is left alone — its feed owns the balance, and a file that's a week
 * old shouldn't overwrite yesterday's sync.
 */
function refreshManualBalance(accountId) {
  const a = targetAccount(accountId);
  if (!a.is_manual) return null;
  // A closed account holds nothing until it is reopened, whatever a file says.
  if (a.closed_at != null) {
    db.prepare(`UPDATE accounts SET balance_current = 0, updated_at = datetime('now') WHERE id = ?`).run(accountId);
    return 0;
  }
  const val = db.prepare(`
    SELECT date, balance FROM balance_snapshots WHERE account_id = ? AND is_valuation = 1 ORDER BY date DESC LIMIT 1`).get(accountId);
  const imp = db.prepare(`
    SELECT date, balance FROM balance_snapshots WHERE account_id = ? AND source = 'import' ORDER BY date DESC LIMIT 1`).get(accountId);
  const pick = val && (!imp || val.date >= imp.date) ? val : imp;
  // With nothing behind it — every import that set it undone, nothing typed —
  // a balance would be a figure nothing backs up.
  const value = pick ? pick.balance : 0;
  db.prepare(`UPDATE accounts SET balance_current = ?, updated_at = datetime('now') WHERE id = ?`).run(value, accountId);
  return value;
}

// Past balances reconstructed from transactions (sync.js) depend on which
// transactions exist, so they're redrawn whenever an import adds or removes some.
// Only depository and credit accounts are backfilled from bank transactions;
// investment accounts have their own reconstruction and must not be wiped here.
function redrawReconstructed(accountId) {
  const acct = db.prepare('SELECT type FROM accounts WHERE id = ?').get(accountId);
  if (!acct || (acct.type !== 'depository' && acct.type !== 'credit')) return;
  db.prepare(`DELETE FROM balance_snapshots WHERE account_id = ? AND source = 'reconstructed'`).run(accountId);
  backfillBalanceHistory({ accountIds: [accountId] });
}

// Investment rows a CSV wrote carry their import in the id
// (csvinv_<import>_<hash>): investment_transactions has no import_id column,
// and undo needs a handle on exactly what an import added. The hash is the
// one transactionId derives from the row, so the same row imported twice is
// still recognised whatever import first brought it in.
const INV_PREFIX = 'csvinv_';
const invImportId = (id) => (id.startsWith(INV_PREFIX) ? Number(id.split('_')[1]) || null : null);
const invHash = (id) => id.slice(id.lastIndexOf('_') + 1);
const investmentRowId = (importId, hash) => `${INV_PREFIX}${importId}_${hash}`;
const invFeedStart = (accountId) => db.prepare(`
  SELECT MIN(date) AS d FROM investment_transactions WHERE account_id = ? AND id NOT LIKE 'csvinv\\_%' ESCAPE '\\'`).get(accountId)?.d || null;

/**
 * Work out what an import would do without writing anything: which rows are
 * new, which are already here and why. With `investments`, against the
 * account's investment transactions instead of its purchases.
 */
function plan(rows, accountId, flipSign, { investments = false } = {}) {
  const occ = new Map();
  const items = rows.map((r) => {
    const amount = round2(flipSign ? -r.raw : r.raw);
    const key = `${r.date}|${Math.abs(amount).toFixed(2)}|${compact(r.name)}`;
    const n = occ.get(key) || 0;
    occ.set(key, n + 1);
    const id = transactionId(accountId, r.date, amount, r.name, n);
    return { ...r, amount, id, hash: id.slice(4), skip: null, ...(investments ? { inv: investmentType(r, amount) } : {}) };
  });
  if (!items.length || accountId == null) return items;

  const dates = items.map((r) => r.date).sort();
  const file = { f: dates[0], t: dates[dates.length - 1] };
  const window = [accountId, addDays(dates[0], -MATCH_WINDOW_DAYS), addDays(dates[dates.length - 1], MATCH_WINDOW_DAYS)];
  const existing = investments
    ? db.prepare(`SELECT id, date, name, amount FROM investment_transactions WHERE account_id = ? AND date BETWEEN ? AND ?`)
      .all(...window).map((t) => ({ ...t, import_id: invImportId(t.id) }))
    // A split's parts are pieces of a row already here, not charges of their own.
    : db.prepare(`SELECT id, date, name, merchant, amount, import_id FROM transactions WHERE account_id = ? AND date BETWEEN ? AND ? AND split_of IS NULL`)
      .all(...window);
  const exact = new Map(investments
    ? existing.filter((t) => t.import_id).map((t) => [invHash(t.id), t])
    : existing.map((t) => [t.id, t]));
  const claimed = new Set();

  // Exact: this very row was imported before. If a same-day charge and refund
  // share an unsigned key (e.g. +50 and -50 at the same merchant), match the
  // same-sign row against the existing id and give the opposite-sign row the
  // next free occurrence id so neither drops the other.
  const byUnsigned = new Map();
  for (const r of items) {
    const k = `${r.date}|${Math.abs(r.amount).toFixed(2)}|${compact(r.name)}`;
    if (!byUnsigned.has(k)) byUnsigned.set(k, []);
    byUnsigned.get(k).push(r);
  }
  for (const group of byUnsigned.values()) {
    const signs = new Set(group.map((r) => Math.sign(r.amount)));
    if (signs.size < 2) continue;
    const hits = group
      .map((r) => exact.get(investments ? r.hash : r.id))
      .filter((h) => h && !claimed.has(h.id));
    if (!hits.length) continue;
    // Re-index occurrences within this mixed-sign group: assign existing hits
    // to matching-sign items first, then fresh occurrence ids to the rest.
    const takenOcc = new Set();
    const matchedItems = new Set();
    for (const h of hits) {
      const m = group.find((r) => !matchedItems.has(r) && Math.sign(r.amount) === Math.sign(h.amount));
      if (!m) continue;
      matchedItems.add(m);
      m.id = investments ? m.id : h.id;
      m.hash = investments ? invHash(h.id) : h.id.slice(4);
      m.skip = 'already_imported';
      claimed.add(h.id);
      takenOcc.add(h.id);
    }
    let nextOcc = group.length;
    for (const r of group) {
      if (matchedItems.has(r)) continue;
      let candidate = r.id;
      while (exact.has(investments ? candidate.slice(4) : candidate) || takenOcc.has(candidate)) {
        candidate = transactionId(accountId, r.date, r.amount, r.name, nextOcc++);
      }
      r.id = candidate;
      r.hash = candidate.slice(4);
      takenOcc.add(candidate);
    }
  }
  for (const r of items) {
    if (r.skip) continue;
    const hit = exact.get(investments ? r.hash : r.id);
    if (hit && !claimed.has(hit.id)) { r.skip = 'already_imported'; claimed.add(hit.id); }
  }
  // Near: the same money on (almost) the same day under a similar name, from the
  // bank feed or from another import — where both sides cover the day. A
  // brokerage feed names a trade nothing like its statement does ("BUY VFV"
  // against the fund's full name), so against the feed an investment row
  // matches on money and day alone.
  const start = investments ? invFeedStart(accountId) : feedStart(accountId);
  const ranges = new Map();
  const rangeOf = (importId) => {
    if (!ranges.has(importId)) ranges.set(importId, importRange(importId));
    return ranges.get(importId);
  };
  const allowed = (r, t) => (t.import_id
    ? within(r.date, rangeOf(t.import_id)) && within(t.date, file)
    : !start || r.date >= start);
  const same = investments ? (r, t) => !t.import_id || sameName(r, t) : sameName;
  const pairs = pairNear(items.filter((r) => !r.skip), existing, { claimed, allowed, same });
  for (const [r, hit] of pairs) {
    r.skip = hit.import_id ? 'already_imported' : 'in_feed';
    r.matched = hit.id;
  }
  return items;
}

const insertInvTx = () => db.prepare(`
  INSERT OR IGNORE INTO investment_transactions
    (id, account_id, security_id, date, type, subtype, quantity, price, amount, fees, name, currency)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);

/**
 * The security a CSV names, found or made. A ticker FinStore already knows
 * (from a feed or an earlier file) is that security, in the same currency
 * where there is a choice; a new one gets a `csv:` id. A holding with no
 * ticker is keyed on its name. Cash is the account currency's CUR: security,
 * the same one a feed uses.
 */
function securityFor({ symbol, name, price, cash }, currency, { distinctCurrency = false } = {}) {
  if (cash) {
    const id = `CUR:${currency}`;
    db.prepare(`INSERT OR IGNORE INTO securities (id, ticker, name, type, close_price, currency) VALUES (?, NULL, ?, 'cash', 1, ?)`)
      .run(id, `${currency} cash`, currency);
    return id;
  }
  if (symbol) {
    const exact = db.prepare(`SELECT id FROM securities WHERE UPPER(ticker) = ? AND currency = ? ORDER BY id LIMIT 1`).get(symbol, currency);
    if (exact) return exact.id;
    const any = db.prepare(`SELECT id, currency FROM securities WHERE UPPER(ticker) = ? ORDER BY id LIMIT 1`).get(symbol);
    // Reuse a non-CSV security when the symbol only exists in one currency (e.g. a
    // US ETF listed in a EUR statement), but keep separate IDs when a CSV imports
    // the same interlisted ticker in both CAD and USD (or the same account holds
    // both currencies, since holdings PRIMARY KEY is (account_id, security_id)).
    if (any && !distinctCurrency && !String(any.id).startsWith('csv:')) return any.id;
    const id = any || distinctCurrency ? `csv:${symbol}:${currency}` : `csv:${symbol}`;
    db.prepare(`INSERT OR IGNORE INTO securities (id, ticker, name, type, close_price, currency) VALUES (?, ?, ?, NULL, ?, ?)`)
      .run(id, symbol, name || symbol, price ?? null, currency);
    return id;
  }
  const base = `csv:name:${compact(name).slice(0, 48)}`;
  const id = distinctCurrency ? `${base}:${currency}` : base;
  db.prepare(`INSERT OR IGNORE INTO securities (id, ticker, name, type, close_price, currency) VALUES (?, NULL, ?, NULL, ?, ?)`)
    .run(id, name, price ?? null, currency);
  return id;
}

const insertTx = () => db.prepare(`
  INSERT OR IGNORE INTO transactions
    (id, account_id, date, name, merchant, amount, currency, category, category_detail, pending, import_id)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`);

const merchantFor = (name) => {
  const key = merchantKey(name);
  let m = prettyName(name, key) || name;
  // Statements shout ("LOBLAWS #1234 TORONTO ON"); the feed's names don't.
  if (m === m.toUpperCase() && /[A-Z]{3}/.test(m)) {
    m = m.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());
  }
  return m;
};

/**
 * Import a CSV into an account.
 *
 *   text        the file's contents
 *   filename    for the record of past imports
 *   mapping     column mapping (as previewCsv returned it, possibly edited)
 *   dateOrder   'mdy' | 'dmy' — required when the date column is ambiguous
 *   flipSign    true when the file writes spending as negative
 *   accountValue  which account, for a file that holds several (Mint, YNAB…)
 *   accountId | newAccount {name, type, subtype, currency, balance?}
 *   mode        'holdings' to read the file as what an investment account holds
 *               today (see importHoldings); activity or a statement otherwise
 *   asOf        holdings only: the date the list is from (default today)
 *   dryRun      report what would happen and write nothing
 *
 * Without a `mapping`, the columns saved for the account at its last import
 * are used when the file has them, before any guess. Every import saves the
 * columns it was read with as the account's layout.
 */
export function importCsv({
  text, filename = null, mapping, dateOrder, flipSign, hasHeader, delimiter, accountValue,
  accountId, newAccount, mode = null, asOf = null, dryRun = false,
} = {}) {
  const hasTarget = accountId != null && accountId !== '';
  const accountType = hasTarget ? targetAccount(Number(accountId)).type : newAccount?.type;
  const it = interpret(text, { mapping, dateOrder, hasHeader, delimiter, accountValue, accountId: hasTarget ? accountId : null, accountType, mode });
  const problems = mappingProblems(it.mapping, it.kind);
  if (problems.length) throw badRequest(problems.join(' '));
  if (it.kind === 'holdings') return importHoldings(it, { filename, accountId: hasTarget ? accountId : null, newAccount, asOf, dryRun });
  if (it.dates.conflict && !it.dateOrder) throw badRequest('The date column mixes day-first and month-first dates, so FinStore can’t read it reliably.');
  if (!it.dateOrder) {
    throw badRequest('The dates in this file could be day/month or month/day — say which before importing.');
  }
  if (it.multiAccount && it.accountValue == null) {
    throw badRequest('This file holds transactions from more than one account — choose which one to import.');
  }
  const flip = typeof flipSign === 'boolean' ? flipSign : it.sign.flipSign;

  let account = null;
  let fresh = null;
  if (hasTarget) account = it.account;
  else fresh = validateNewAccount(newAccount);
  // A closed account holds nothing from its closing day; a file's balances
  // would have it counted again. Reopen it first (its transactions alone
  // are history, and still import).
  if (account && targetAccount(account.id).closed_at != null && it.rows.balances.length) {
    throw badRequest('This account is closed. Reopen it first to import balances into it.');
  }
  if (!it.rows.ok.length) {
    throw badRequest(it.rows.unreadable.length
      ? `None of the rows could be read — line ${it.rows.unreadable[0].line}: ${it.rows.unreadable[0].reason}.`
      : 'There are no transactions in this file to import.');
  }

  const rows = it.rows;
  const allDates = [...rows.ok.map((r) => r.date), ...rows.balances.map((b) => b.date)].sort();
  const summary = (items) => {
    const count = (k) => items.filter((r) => r.skip === k).length;
    const inserted = items.filter((r) => !r.skip).length;
    return {
      rowsTotal: rows.ok.length + rows.unreadable.length + rows.noAmount + rows.pending,
      inserted,
      skipped: {
        alreadyImported: count('already_imported'),
        inFeed: count('in_feed'),
        unreadable: rows.unreadable.length,
        noAmount: rows.noAmount,
        pending: rows.pending,
        total: count('already_imported') + count('in_feed') + rows.unreadable.length + rows.pending,
      },
      unreadableSample: rows.unreadable.slice(0, 5),
      otherAccount: rows.otherAccount,
      dateFrom: allDates[0] || null,
      dateTo: allDates[allDates.length - 1] || null,
    };
  };

  // An investment account's activity — buys, sells, dividends, deposits — is
  // investment transactions, the same table its bank feed fills, and what
  // performance, contribution room and tax read. In `transactions` it counted
  // as spending and income instead.
  const investmentsFor = (type) => type === 'investment';
  if (dryRun) {
    const investments = investmentsFor(account?.type ?? fresh?.type);
    return { dryRun: true, investments, ...summary(plan(rows.ok, account?.id ?? null, flip, { investments })) };
  }

  let importId;
  let items;
  let balances = [];
  const run = db.transaction(() => {
    if (fresh) {
      const kind = NEW_TYPES[fresh.type].kind;
      const id = db.prepare(`
        INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current, updated_at, manual_kind)
        VALUES (?, ?, ?, ?, ?, ?, 0, datetime('now'), ?)`)
        .run(manualItemId(), `import_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          fresh.name, fresh.type, fresh.subtype, fresh.currency, kind).lastInsertRowid;
      account = targetAccount(id);
      // A balance typed with the new account is a dated statement like any
      // other manual value, so it is stored as one.
      if (fresh.balance != null) {
        setValuation(id, today(), fresh.type === 'credit' ? Math.abs(fresh.balance) : fresh.balance);
      }
    }
    const investments = investmentsFor(account.type);
    items = plan(rows.ok, account.id, flip, { investments });
    balances = dailyBalances(rows.balances, account.type);
    const known = new Map(db.prepare(`SELECT date, balance FROM balance_snapshots WHERE account_id = ? AND source = 'import'`)
      .all(account.id).map((b) => [b.date, b.balance]));
    const s = summary(items);
    importId = db.prepare(`
      INSERT INTO imports (account_id, filename, format, rows_total, inserted, skipped, date_from, date_to, balances, created_account)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(account.id, filename ? String(filename).slice(0, 200) : null, it.format.id, s.rowsTotal, 0, s.skipped.total,
        s.dateFrom, s.dateTo, JSON.stringify(balances), fresh ? 1 : 0).lastInsertRowid;
    const ins = investments ? insertInvTx() : insertTx();
    let inserted = 0;
    for (const r of items) {
      if (r.skip) continue;
      let changes;
      if (investments) {
        r.id = investmentRowId(importId, r.hash);
        // Units as Plaid signs them: a sale takes them away; transfers preserve
        // their direction (negative quantity or outbound transfer label stays negative).
        let units = null;
        if (r.quantity != null) {
          if (r.inv.type === 'sell') units = -Math.abs(r.quantity);
          else if (r.inv.type === 'transfer') {
            const isOut = r.quantity < 0 || /\b(trfout|transfer out|withdrawal|out)\b/i.test(`${r.activity || ''} ${r.name || ''}`);
            units = Math.abs(r.quantity) * (isOut ? -1 : 1);
          } else units = Math.abs(r.quantity);
        }
        const cur = r.currency || account.currency;
        // A trade names the security whose units moved, so the units can be
        // followed (lots, history). A dividend or a deposit stays on the
        // account's cash, as a feed books it.
        const securityId = r.symbol && units != null && ['buy', 'sell', 'transfer'].includes(r.inv.type)
          ? securityFor({ symbol: r.symbol, name: null, price: r.price == null ? null : Math.abs(r.price) }, cur) : null;
        changes = ins.run(r.id, account.id, securityId, r.date, r.inv.type, r.inv.subtype, units, r.price == null ? null : Math.abs(r.price),
          r.amount, r.fees == null ? null : Math.abs(r.fees), r.name, cur).changes;
      } else {
        const { category, detail } = categorise(r, r.amount);
        changes = ins.run(r.id, account.id, r.date, r.name, merchantFor(r.name), r.amount,
          r.currency || account.currency, category, detail, importId).changes;
      }
      if (!changes) r.skip = 'already_imported';   // the same id arrived twice in this file
      else inserted++;
    }
    db.prepare('UPDATE imports SET inserted = ?, skipped = ? WHERE id = ?')
      .run(inserted, summary(items).skipped.total, importId);
    // Nothing new — no rows, no balance FinStore didn't already have from an
    // earlier import: there's nothing to undo, and an entry in the history
    // saying "0 added" would only be clutter.
    if (!inserted && balances.every(([d, v]) => known.get(d) === v)) {
      db.prepare('DELETE FROM imports WHERE id = ?').run(importId);
      importId = null;
    }
    if (balances.length || fresh) rebuildImportedBalances(account.id);
    // What this file was read with is how the next one from this account
    // will be read.
    rememberMapping(account.id, investments ? 'investment' : 'bank', {
      mapping: it.mapping, file: it.file, dateOrder: it.dateOrder, flipSign: flip, format: it.format.id,
    });
  });
  run();
  if (investmentsFor(account.type)) seedSecuritiesMaster();

  // The user's corrections apply to imported rows exactly as to synced ones —
  // and a refund in the file finds the charge it cancels.
  const { updated: recategorised, reversals } = applyAllRules();
  redrawReconstructed(account.id);
  const balance = refreshManualBalance(account.id);
  const s = summary(items);
  return {
    importId,
    accountId: account.id,
    accountName: account.name,
    accountCreated: !!fresh,
    format: it.format.id,
    mappingSource: it.mappingSource,
    investments: investmentsFor(account.type),
    ...s,
    balances: {
      written: balances.length,
      balance,
      // Said out loud, because otherwise a balance column that changed nothing
      // reads as a bug.
      note: balances.length && !account.is_manual
        ? 'This account syncs from your bank, so its current balance stays as the bank reports it; the file’s balances were added to its history only.'
        : null,
    },
    recategorised,
    reversals,
  };
}

// ---------- holdings ----------

/**
 * A holdings list (symbol, quantity, market value…) as what an investment
 * account holds today. The list replaces the account's holdings as one
 * snapshot — the same way a sync's holdings refresh does — and its total
 * becomes the account's value on `asOf`. Only for an account FinStore can't
 * sync: a linked account's holdings are whatever its feed last said, and a file
 * would be overwritten by the next sync.
 *
 * A line in another currency than the account's is held in its own currency,
 * as a feed reports it, and counted into the account's value at the rate on
 * `asOf` (fx.js); with no rate kept for that currency the list is refused
 * rather than added up wrong. A list older than the account's latest one is
 * refused too: it would replace newer holdings with older ones.
 *
 * Each list is recorded as an import, keeping the holdings and the valuation
 * it replaced, so the latest one can be undone (undoImport) and the account
 * goes back to exactly what it held.
 */
function importHoldings(it, { filename, accountId, newAccount, asOf, dryRun }) {
  const date = asOf == null || asOf === '' ? today() : String(asOf);
  if (!isIsoDate(date)) throw badRequest('The date of the holdings list must be YYYY-MM-DD.');
  if (date > today()) throw badRequest('A holdings list can’t be dated in the future.');
  let account = accountId != null ? it.account : null;
  const fresh = account ? null : validateNewAccount(newAccount);
  const type = account?.type ?? fresh.type;
  if (type !== 'investment') throw badRequest('Holdings go into an investment account.');
  if (account && !account.is_manual) {
    throw badRequest(`${account.name} syncs from ${account.institution_name}, which reports its holdings itself. `
      + 'Import its activity instead, or add the holdings to an account of their own.');
  }
  const rows = it.holdings;
  if (!rows.ok.length) {
    throw badRequest(rows.unreadable.length
      ? `None of the lines could be read — line ${rows.unreadable[0].line}: ${rows.unreadable[0].reason}.`
      : 'There are no holdings in this file to import.');
  }
  const currency = account?.currency ?? fresh.currency;
  if (account) {
    const latest = db.prepare(`SELECT MAX(date_to) AS d FROM imports WHERE account_id = ? AND format = 'holdings'`).get(account.id).d;
    if (latest && date < latest) {
      throw badRequest(`${account.name} already has a holdings list from ${latest}. A list from ${date} is older, so it can’t replace it — `
        + 'import a newer list, or undo the newer one first.');
    }
  }
  // Each foreign currency's rate into the account's, on the list's date.
  const rates = {};
  const laterRates = [];
  for (const h of rows.ok) {
    const cur = h.currency || currency;
    if (cur === currency || hasKey(rates, cur)) continue;
    const r = rateOn(cur, currency, date);
    if (!r) {
      throw badRequest(`Some lines are in ${cur}, and FinStore has no ${cur} to ${currency} exchange rate to add them into this ${currency} account. `
        + `Import the ${cur} lines into a ${cur} account, or try again once exchange rates have been fetched.`);
    }
    rates[cur] = r.rate;
    if (r.later) laterRates.push(`${cur} (${r.date})`);
  }
  const inAccountCurrency = (h) => {
    const cur = h.currency || currency;
    return cur === currency ? h.value : h.value * rates[cur];
  };
  const total = round2(rows.ok.reduce((t, h) => t + inAccountCurrency(h), 0));
  const summary = {
    mode: 'holdings',
    holdings: rows.ok.length,
    total,
    currency,
    rates,
    // No rate kept from on or before the list's date: a later one stood in.
    rateNote: laterRates.length
      ? `FinStore has no exchange rate from on or before ${date}, so the rate published after it was used for ${laterRates.join(', ')}.`
      : null,
    asOf: date,
    skipped: { unreadable: rows.unreadable.length, other: rows.skipped },
    unreadableSample: rows.unreadable.slice(0, 5),
    mappingSource: it.mappingSource,
  };
  if (dryRun) return { dryRun: true, ...summary };

  let importId;
  db.transaction(() => {
    if (fresh) {
      const id = db.prepare(`
        INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current, updated_at, manual_kind)
        VALUES (?, ?, ?, ?, ?, ?, 0, datetime('now'), ?)`)
        .run(manualItemId(), `import_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          fresh.name, fresh.type, fresh.subtype, fresh.currency, NEW_TYPES[fresh.type].kind).lastInsertRowid;
      account = targetAccount(id);
    }
    // What this list replaces, so undoing it puts the account back.
    const restore = {
      holdings: db.prepare(`SELECT security_id, quantity, value, cost_basis, currency, unvested_quantity, unvested_value
        FROM holdings WHERE account_id = ?`).all(account.id),
      valuation: db.prepare('SELECT balance, source, is_valuation FROM balance_snapshots WHERE account_id = ? AND date = ?').get(account.id, date) || null,
    };
    // One line per security: a list that names a fund twice (two lots) is one
    // holding of their sum. Detect same symbol/name in multiple currencies so
    // each gets a distinct security_id (holdings PK is (account_id, security_id)).
    const currenciesByName = new Map();
    for (const h of rows.ok) {
      const cur = h.currency || currency;
      const k = h.cash ? `cash:${cur}` : h.symbol ? `sym:${h.symbol}` : `name:${compact(h.name).slice(0, 48)}`;
      if (!currenciesByName.has(k)) currenciesByName.set(k, new Set());
      currenciesByName.get(k).add(cur);
    }
    const merged = new Map();
    for (const h of rows.ok) {
      const cur = h.currency || currency;
      const k = h.cash ? `cash:${cur}` : h.symbol ? `sym:${h.symbol}` : `name:${compact(h.name).slice(0, 48)}`;
      const id = securityFor(h, cur, { distinctCurrency: currenciesByName.get(k).size > 1 });
      const key = `${id}|${cur}`;
      const m = merged.get(key) || { id, quantity: 0, value: 0, cost: null, currency: cur, anyQty: false };
      if (h.quantity != null) { m.quantity += h.quantity; m.anyQty = true; }
      m.value = round2(m.value + h.value);
      if (h.cost != null) m.cost = round2((m.cost || 0) + h.cost);
      merged.set(key, m);
    }
    db.prepare('DELETE FROM holdings WHERE account_id = ?').run(account.id);
    const ins = db.prepare(`INSERT INTO holdings (account_id, security_id, quantity, value, cost_basis, currency) VALUES (?, ?, ?, ?, ?, ?)`);
    // A line with no quantity (cash, a balance the list can't split into
    // units) counts its value as its quantity, the way a cash line reads.
    for (const m of merged.values()) ins.run(account.id, m.id, m.anyQty ? m.quantity : m.value, m.value, m.cost, m.currency);
    importId = db.prepare(`
      INSERT INTO imports (account_id, filename, format, rows_total, inserted, skipped, date_from, date_to, balances, created_account, restore)
      VALUES (?, ?, 'holdings', ?, ?, ?, ?, ?, '[]', ?, ?)`)
      .run(account.id, filename ? String(filename).slice(0, 200) : null, rows.ok.length + rows.unreadable.length + rows.skipped,
        merged.size, rows.unreadable.length + rows.skipped, date, date, fresh ? 1 : 0, JSON.stringify(restore)).lastInsertRowid;
    rememberMapping(account.id, 'holdings', { mapping: it.mapping, file: it.file, dateOrder: null, flipSign: null, format: 'holdings' });
    // The list's total is a dated statement of what the account was worth.
    setValuation(account.id, date, total);
  })();
  refreshManualBalance(account.id);
  seedSecuritiesMaster();
  return {
    ...summary,
    importId,
    accountId: account.id,
    accountName: account.name,
    accountCreated: !!fresh,
    filename: filename ? String(filename).slice(0, 200) : null,
  };
}

// ---------- past imports ----------

export function listImports() {
  return db.prepare(`
    SELECT m.id, m.account_id, a.name AS account_name, a.currency, i.institution_name, i.is_manual,
           m.filename, m.format, m.rows_total, m.inserted, m.skipped, m.date_from, m.date_to,
           m.created_account, m.created_at,
           CASE WHEN m.format = 'holdings' THEN m.inserted ELSE
             (SELECT COUNT(*) FROM transactions t WHERE t.import_id = m.id)
             + (SELECT COUNT(*) FROM investment_transactions it WHERE it.id LIKE 'csvinv\\_' || m.id || '\\_%' ESCAPE '\\') END AS present
    FROM imports m JOIN accounts a ON a.id = m.account_id JOIN items i ON i.id = a.item_id
    ORDER BY m.id DESC`).all();
}

// Accounts an import can go into. Loans and property have no statement to
// import; everything with transactions does.
export function importTargets() {
  return db.prepare(`
    SELECT a.id, a.name, a.mask, a.type, a.subtype, a.currency, i.institution_name, i.is_manual
    FROM accounts a JOIN items i ON i.id = a.item_id
    WHERE a.type IN ('depository', 'credit', 'investment')
    ORDER BY i.is_manual, i.institution_name, a.name`).all();
}

/**
 * Undo an import: delete exactly the rows it inserted — never a row that was
 * already there, since those were skipped rather than claimed — then put back
 * everything that leaned on them: a refund matched to an imported charge, the
 * balances the file wrote, the reconstructed history. An account the import
 * created goes too, unless something else has since been put in it.
 */
export function undoImport(id) {
  const imp = db.prepare('SELECT * FROM imports WHERE id = ?').get(id);
  if (!imp) throw notFound('That import has already been undone.');
  if (imp.format === 'holdings') return undoHoldings(imp);
  let removed = 0;
  let accountRemoved = false;
  let keptBecause = null;
  const run = db.transaction(() => {
    // A synced refund paired with an imported charge would otherwise keep the
    // category it borrowed from a charge that no longer exists.
    db.prepare(`
      UPDATE transactions SET category = COALESCE(category_original, category),
        category_original = NULL, category_source = NULL, reversal_of = NULL
      WHERE category_source = 'reversal'
        AND reversal_of IN (SELECT id FROM transactions WHERE import_id = ?)`).run(id);
    // A split of an imported row carries no import_id of its own; left behind it
    // would keep the account "in use" and the import's account would never go.
    db.prepare('DELETE FROM transactions WHERE split_of IN (SELECT id FROM transactions WHERE import_id = ?)').run(id);
    removed = db.prepare('DELETE FROM transactions WHERE import_id = ?').run(id).changes;
    removed += db.prepare(`DELETE FROM investment_transactions WHERE id LIKE ? ESCAPE '\\'`).run(`csvinv\\_${id}\\_%`).changes;
    db.prepare('DELETE FROM imports WHERE id = ?').run(id);

    if (imp.created_account) ({ accountRemoved, keptBecause } = removeCreatedAccount(imp.account_id));
    if (!accountRemoved) rebuildImportedBalances(imp.account_id);
  });
  run();
  applyAllRules();
  if (!accountRemoved) {
    redrawReconstructed(imp.account_id);
    refreshManualBalance(imp.account_id);
  }
  return { ok: true, removed, accountRemoved, keptBecause };
}

// ---------- the account an import made ----------

// What each table that refers to an account holds, in words, for saying why
// an account was kept. A table not listed here is still checked (every table
// with a foreign key to accounts is), and named by its table name.
const HOLDS = {
  transactions: 'transactions',
  investment_transactions: 'investment activity',
  holdings: 'holdings',
  imports: 'other imports',
  goals: 'a goal',
  category_rules: 'a category rule',
  bills: 'a bill',
  workplace_sources: 'workplace plan sources',
  balance_snapshots: 'a value you entered',
};
// Rows that an import itself leaves behind and its undo doesn't need to keep
// an account for: the column layout it saved, and balances drawn from other
// rows (only a typed valuation is the person's).
const ROWS_THAT_COUNT = {
  import_mappings: null,
  balance_snapshots: 'is_valuation = 1',
};
// What the person can set on the account row itself.
const OWN_SETTINGS = [
  ['alias IS NOT NULL', 'a nickname'],
  ['manual_note IS NOT NULL', 'a note'],
  ["role_source = 'user'", 'a role you chose'],
  ['include_in_net_worth = 0', 'its net-worth setting'],
  ['closed_at IS NOT NULL', 'being marked closed'],
  ['apr IS NOT NULL OR minimum_payment IS NOT NULL', 'loan terms'],
];

/**
 * What else refers to an account, in words: rows in any table with a foreign
 * key to accounts (found from the schema, so a table added later is covered)
 * and settings on the account itself. Empty when nothing does.
 */
export function accountUserData(accountId) {
  const found = [];
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all().map((r) => r.name);
  for (const t of tables) {
    for (const fk of db.prepare(`PRAGMA foreign_key_list("${t.replace(/"/g, '""')}")`).all()) {
      if (fk.table !== 'accounts') continue;
      if (Object.hasOwn(ROWS_THAT_COUNT, t) && ROWS_THAT_COUNT[t] == null) continue;
      const extra = Object.hasOwn(ROWS_THAT_COUNT, t) ? ` AND (${ROWS_THAT_COUNT[t]})` : '';
      const n = db.prepare(`SELECT COUNT(*) AS n FROM "${t.replace(/"/g, '""')}" WHERE "${fk.from.replace(/"/g, '""')}" = ?${extra}`).get(accountId).n;
      if (n) found.push(Object.hasOwn(HOLDS, t) ? HOLDS[t] : t);
    }
  }
  for (const [where, what] of OWN_SETTINGS) {
    if (db.prepare(`SELECT 1 FROM accounts WHERE id = ? AND (${where})`).get(accountId)) found.push(what);
  }
  return [...new Set(found)];
}

const list = (xs) => (xs.length <= 1 ? (xs[0] || '') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

// An account an import made goes with the import's undo — unless anything
// else now refers to it, when it is kept, emptied of what the import brought,
// and the reason is said. Run inside the undo's transaction.
function removeCreatedAccount(accountId) {
  const data = accountUserData(accountId);
  if (data.length) {
    const name = db.prepare('SELECT name FROM accounts WHERE id = ?').get(accountId)?.name || 'The account';
    return { accountRemoved: false, keptBecause: `${name} was kept because it has ${list(data)}.` };
  }
  db.prepare('DELETE FROM accounts WHERE id = ?').run(accountId);
  const n = db.prepare(`SELECT COUNT(*) AS n FROM accounts a JOIN items i ON i.id = a.item_id WHERE i.is_manual = 1`).get().n;
  if (!n) db.prepare('DELETE FROM items WHERE is_manual = 1').run();
  return { accountRemoved: true, keptBecause: null };
}

/**
 * Undo a holdings list: the account gets back the holdings it had before and
 * the valuation the list wrote is taken back (or put back to what was there on
 * that date). Only the latest list for an account can be undone — an older
 * one's "before" is no longer what the account holds.
 */
function undoHoldings(imp) {
  const newer = db.prepare(`SELECT 1 FROM imports WHERE account_id = ? AND format = 'holdings' AND id > ? LIMIT 1`).get(imp.account_id, imp.id);
  if (newer) throw badRequest('A newer holdings list has been imported into that account since. Undo that one first.');
  let restore;
  try { restore = JSON.parse(imp.restore || 'null'); } catch { restore = null; }
  if (!restore || !Array.isArray(restore.holdings)) {
    throw badRequest('That holdings list was imported before FinStore kept what it replaced, so it can’t be undone. Import a corrected list instead.');
  }
  let accountRemoved = false;
  let keptBecause = null;
  db.transaction(() => {
    db.prepare('DELETE FROM holdings WHERE account_id = ?').run(imp.account_id);
    const ins = db.prepare(`INSERT INTO holdings (account_id, security_id, quantity, value, cost_basis, currency, unvested_quantity, unvested_value)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const h of restore.holdings) {
      ins.run(imp.account_id, h.security_id, h.quantity, h.value, h.cost_basis ?? null, h.currency, h.unvested_quantity ?? null, h.unvested_value ?? null);
    }
    const v = restore.valuation;
    if (v) {
      db.prepare(`INSERT INTO balance_snapshots (account_id, date, balance, source, is_valuation) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(account_id, date) DO UPDATE SET balance = excluded.balance, source = excluded.source, is_valuation = excluded.is_valuation`)
        .run(imp.account_id, imp.date_to, v.balance, v.source, v.is_valuation);
    } else {
      db.prepare(`DELETE FROM balance_snapshots WHERE account_id = ? AND date = ? AND source = 'manual'`).run(imp.account_id, imp.date_to);
    }
    db.prepare('DELETE FROM imports WHERE id = ?').run(imp.id);
    if (imp.created_account) ({ accountRemoved, keptBecause } = removeCreatedAccount(imp.account_id));
    if (!accountRemoved) rebuildSeries(imp.account_id);
  })();
  if (!accountRemoved) refreshManualBalance(imp.account_id);
  return { ok: true, removed: imp.inserted, accountRemoved, keptBecause };
}
