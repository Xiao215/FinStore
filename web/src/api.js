import { getLang, dateLocale, CATEGORY_ZH } from './locale.js';

// Every request carries X-FinStore: a header a page on another site cannot add
// without a CORS preflight the server never approves (see server/security.js).
export const API_HEADERS = { 'X-FinStore': '1' };

export async function api(path, opts = {}) {
  const res = await fetch(`/api${path}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...API_HEADERS, ...(opts.headers || {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw Object.assign(new Error(err.error || `${res.status}`), { status: res.status, code: err.code, data: err });
  }
  return res.json();
}

// Chart data has to carry cents, or the formatters have nothing left to show.
// The transaction list, `count` rows deep. The server hands out at most 500 rows
// a request, so a longer list is read in pages by offset and joined; the
// totals and sums come from the first page (they describe the whole filter).
// Given the list already on screen for the same filter (`more`), only the rows
// after it are fetched and appended — "Show more" shouldn't re-download what
// you've already scrolled past.
export const TX_PAGE = 100;
export async function fetchTransactions(filter, count = TX_PAGE, more = null) {
  let first = more;
  let rows = more ? more.rows : [];
  while (rows.length < count) {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(filter)) if (v) params.set(k, v);
    params.set('limit', Math.min(500, count - rows.length));
    params.set('offset', rows.length);
    const page = await api(`/transactions?${params}`);
    first = first || page;
    // A row that arrived between two pages shifts the offsets by one; never
    // show the same transaction twice.
    const seen = new Set(rows.map((r) => r.id));
    rows = rows.concat(page.rows.filter((r) => !seen.has(r.id)));
    if (!page.rows.length || rows.length >= page.total) break;
  }
  return { ...first, rows };
}

// Wraps fetchTransactions for one list (keep it in a ref): remembers what is on
// screen and for which filter and version, so a bigger `count` with nothing
// else changed appends instead of starting over.
export function makeTxLoader() {
  const last = { current: null };
  let seq = 0;
  return (filter, count, version) => {
    const mine = ++seq;
    const key = JSON.stringify(filter);
    const prev = last.current;
    const more = prev && prev.key === key && prev.version === version && count > prev.data.rows.length ? prev.data : null;
    return fetchTransactions(filter, count, more).then((data) => {
      if (mine === seq) last.current = { key, version, data };
      return data;
    });
  };
}

export const round2 = (n) => Math.round(n * 100) / 100;

// An amount typed into a form: a currency sign, spaces and thousands commas
// are fine, at most two decimals; anything else ("12abc", "1,2") is a typo,
// not a number, and comes back NaN rather than as whatever digits it holds.
export function parseAmount(text) {
  const cleaned = String(text ?? '').trim().replace(/^(C\$|[$€£¥])\s*/, '').replace(/,(?=\d{3}(\D|$))/g, '');
  return /^\d+(\.\d{0,2})?$|^\.\d{1,2}$/.test(cleaned) ? Number(cleaned) : NaN;
}

// Money, in any currency, through Intl: the symbol, where it goes and how many
// decimals a currency has (none for JPY, three for KWD) come from the
// platform, not a table here. One house-style exception: CAD is "C$" (Intl's
// "CA$" reads oddly beside "$" in a two-currency ledger). Minus is a real
// minus sign, in front of the symbol. `decimals` is a cap: asking for cents
// on a currency without them gives whole units. No figure prints as "—".
//
// House style (Phase 4 copy pass): whole units from 1,000 up ("$12,480", not
// "$12,480.37") and cents below, where they still mean something.
// fmtMoneyExact keeps the cents at any size, for the places that have to add
// up to the cent (a transaction's own amount, what is left to place in a split).
export const WHOLE_FROM = 1000;
const SYMBOL_OVERRIDE = { CAD: 'C$' };
const formatters = new Map();
function formatter(currency, digits) {
  const key = `${currency}|${digits}`;
  if (!formatters.has(key)) {
    let f = null;
    try {
      f = new Intl.NumberFormat('en-US', digits == null
        ? { style: 'currency', currency }
        : { style: 'currency', currency, minimumFractionDigits: digits, maximumFractionDigits: digits });
    } catch { /* not a currency code Intl knows */ }
    formatters.set(key, f);
  }
  return formatters.get(key);
}

// How many decimals a currency is written with (2 when Intl doesn't know it).
export const currencyDigits = (currency) => formatter(currency, null)?.resolvedOptions().maximumFractionDigits ?? 2;

// The sign a currency is written with: "$", "C$", "€", "¥", "CHF".
export function currencySymbol(currency = 'USD') {
  if (SYMBOL_OVERRIDE[currency]) return SYMBOL_OVERRIDE[currency];
  const part = formatter(currency, null)?.formatToParts(1).find((p) => p.type === 'currency');
  return part ? part.value : currency;
}

const isFigure = (n) => n != null && n !== '' && Number.isFinite(Number(n));

export function fmtMoney(n, currency = 'USD', decimals = 2) {
  if (!isFigure(n)) return '—';
  let digits = Math.min(decimals ?? 2, currencyDigits(currency));
  // Rounded first, so 999.996 (which would print as 1,000.00) is a whole 1,000.
  const scale = 10 ** digits;
  if (digits > 0 && Math.round(Math.abs(Number(n)) * scale) / scale >= WHOLE_FROM) digits = 0;
  return formatMoney(n, currency, digits);
}

// Figures shown together that should add up as shown: parts beside their
// total (saved + market + accounts added = the change). fmtMoney drops the
// cents from 1,000 up, so rounded parts can miss the rounded total by a
// dollar; when they would, every figure in the group is written to the cent.
// Returns the formatter to use for all of them.
export function addingUp(total, parts, currency = 'USD') {
  const asShown = (n) => {
    let digits = Math.min(2, currencyDigits(currency));
    let scale = 10 ** digits;
    if (digits > 0 && Math.round(Math.abs(n) * scale) / scale >= WHOLE_FROM) { digits = 0; scale = 1; }
    return Math.round(n * scale) / scale;
  };
  const sum = parts.reduce((s, n) => s + asShown(n), 0);
  return Math.abs(sum - asShown(total)) < 0.005
    ? (n) => fmtMoney(n, currency)
    : (n) => fmtMoneyExact(n, currency);
}

// Every decimal the currency has, at any size.
export function fmtMoneyExact(n, currency = 'USD') {
  if (!isFigure(n)) return '—';
  return formatMoney(n, currency, currencyDigits(currency));
}

function formatMoney(n, currency, digits) {
  const v = Number(n);
  const f = formatter(currency, digits);
  const abs = Math.abs(v);
  const out = f
    ? f.formatToParts(abs).map((p) => (p.type === 'currency' && SYMBOL_OVERRIDE[currency] ? SYMBOL_OVERRIDE[currency] : p.value)).join('')
    : `${currency} ${abs.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
  // No "−$0.00" for a figure that rounds to nothing.
  return v < 0 && /[1-9]/.test(out) ? `−${out}` : out;
}

export function fmtCompact(n, currency = 'USD') {
  if (!isFigure(n)) return '—';
  const v = Number(n);
  const sym = currencySymbol(currency);
  // "CHF 12k", but "$12k": a symbol made of letters needs a space.
  const pre = /[A-Za-z]$/.test(sym) ? `${sym} ` : sym;
  const sign = v < 0 ? '−' : '';
  const abs = Math.abs(v);
  if (abs >= 1_000_000) return `${sign}${pre}${(abs / 1_000_000).toFixed(1)}M`;
  if (abs >= 10_000) return `${sign}${pre}${Math.round(abs / 1000)}k`;
  if (abs >= 1_000) return `${sign}${pre}${(abs / 1000).toFixed(1)}k`;
  // Cents only when they exist (and the currency has them), so axis ticks
  // (whole numbers) stay uncluttered.
  const digits = currencyDigits(currency);
  const cents = digits > 0 && abs % 1 !== 0;
  return `${sign}${pre}${abs.toLocaleString('en-US', {
    minimumFractionDigits: cents ? digits : 0,
    maximumFractionDigits: digits,
  })}`;
}

// Category labels come from the server (GET /api/categories), which holds the
// built-in set and the person's own. setCategories() fills this index (see
// categories.jsx); until it has, a key reads as itself in sentence case.
let categoryIndex = new Map();
export function setCategories(list) {
  const next = new Map();
  for (const c of list || []) {
    next.set(c.key, { ...c, parentLabel: null });
    for (const s of c.subcategories || []) next.set(s.key, { ...s, parentLabel: c.label });
  }
  categoryIndex = next;
}
export const catLabel = (c) => {
  if (getLang() === 'zh' && c && Object.hasOwn(CATEGORY_ZH, c)) return CATEGORY_ZH[c];
  const known = categoryIndex.get(c);
  if (known) return known.label;
  if (!c) return getLang() === 'zh' ? '其他' : 'Other';
  const s = c.replace(/_/g, ' ').toLowerCase();
  return s[0].toUpperCase() + s.slice(1);
};
// "Food & drink › Coffee" for a sub-category; the plain label otherwise.
export const catPath = (c) => {
  const known = categoryIndex.get(c);
  if (known?.parentLabel) {
    const parent = getLang() === 'zh' && known.parent && Object.hasOwn(CATEGORY_ZH, known.parent)
      ? CATEGORY_ZH[known.parent]
      : known.parentLabel;
    return `${parent} › ${catLabel(c)}`;
  }
  return catLabel(c);
};

// Calendar dates travel as 'YYYY-MM-DD'. "Today" is the local wall-calendar day
// (toISOString() would hand back tomorrow every evening west of Greenwich), and
// day arithmetic is done in UTC so it can't slip a day across DST or east of
// UTC+12. The server uses the same two rules, so a date picked here is never
// "in the future" there.
export const localToday = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
// The server's calendar: "today" on the machine that holds the ledger (the
// Pi), which the app learns from /api/status. Until then, the browser's.
// A tab left open past midnight moves the server's day on by as many days as
// the browser's has moved, until the next status refresh says exactly.
let serverDay = null;
let seenOn = null; // the browser's day when serverDay was learned
export const setServerToday = (d) => {
  serverDay = /^\d{4}-\d{2}-\d{2}$/.test(d || '') ? d : null;
  seenOn = localToday();
};
export const today = () => {
  if (!serverDay) return localToday();
  const drift = Math.round((Date.parse(`${localToday()}T00:00:00Z`) - Date.parse(`${seenOn}T00:00:00Z`)) / 86400000);
  return drift > 0 ? addDays(serverDay, drift) : serverDay;
};
// Month arithmetic on 'YYYY-MM', the same as the server's (analytics.js).
export const daysInMonth = (ym) => {
  const [y, m] = ym.split('-').map(Number);
  return new Date(y, m, 0).getDate();
};
export function shiftMonth(ym, n) {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(y, m - 1 + n, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
export const monthEnd = (ym) => `${ym}-${String(daysInMonth(ym)).padStart(2, '0')}`;
export const addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

export function fmtMonth(ym) {
  const [y, m] = ym.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleString(dateLocale(), { month: 'short', year: 'numeric' });
}
