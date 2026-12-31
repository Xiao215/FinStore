// The little markdown an Ask FinStore answer is written in (ai-agent.js tells
// the model what is allowed), parsed into blocks the panel draws itself.
// Nothing here makes HTML: the answer is text from a model, and it is only
// ever rendered as React text nodes.
//
//   paragraph   lines of prose; **bold** inline
//   list        "- " / "* " / "1. " lines, "  - " one level deeper
//   table       "| a | b |" rows with a "|---|" line under the header
//   draft       "> " lines: something written for someone else (a letter, a note)
//
// Kept apart from the React code so the tests can run it.

const BULLET = /^(\s*)(?:[-*•]|\d{1,2}[.)])\s+(.*)$/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const QUOTE = /^\s*>\s?(.*)$/;
const HEADING = /^\s*#{1,6}\s+(.*)$/;

const cells = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());

/** Answer text → [{ type: 'p', lines } | { type: 'list', items: [{ text, depth }] } | { type: 'table', header, rows } | { type: 'draft', lines }]. */
export function parseAnswer(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;
  const last = () => out[out.length - 1];
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { out.push(null); i++; continue; }

    if (TABLE_ROW.test(line) && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1])) {
      const header = cells(line);
      const rows = [];
      i += 2;
      while (i < lines.length && TABLE_ROW.test(lines[i])) {
        const r = cells(lines[i]);
        // Short rows are padded and long ones cut, so every row has a cell per column.
        rows.push(header.map((_, j) => r[j] ?? ''));
        i++;
      }
      out.push({ type: 'table', header, rows });
      continue;
    }

    const q = QUOTE.exec(line);
    if (q) {
      const prev = last();
      if (prev?.type === 'draft') prev.lines.push(q[1]);
      else out.push({ type: 'draft', lines: [q[1]] });
      i++;
      continue;
    }

    const b = BULLET.exec(line);
    if (b) {
      const depth = b[1].replace(/\t/g, '  ').length >= 2 ? 1 : 0;
      const prev = last();
      if (prev?.type === 'list') prev.items.push({ text: b[2], depth });
      else out.push({ type: 'list', items: [{ text: b[2], depth }] });
      i++;
      continue;
    }

    // A heading the model wrote anyway reads as a bold line.
    const h = HEADING.exec(line);
    const prose = h ? `**${h[1].replace(/\*\*/g, '')}**` : line;
    const prev = last();
    if (prev?.type === 'p') prev.lines.push(prose);
    else out.push({ type: 'p', lines: [prose] });
    i++;
  }
  // Blank lines only separated blocks; a draft keeps its own blank lines as
  // paragraph breaks, which arrive as empty "> " lines.
  return out.filter(Boolean);
}

/** "**$1,234.56**" → "$1,234.56": the text of a cell or line without markup. */
export const plain = (s) => String(s ?? '').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/\*\*/g, '').trim();

/** Inline runs: [{ bold, text }]. */
export function inlineRuns(s) {
  return String(s ?? '').split(/(\*\*[^*]+\*\*)/g).filter((x) => x !== '')
    .map((part) => (part.startsWith('**') && part.endsWith('**') && part.length > 4
      ? { bold: true, text: part.slice(2, -2) }
      : { bold: false, text: part }));
}

// ---------- numbers in a table ----------

const CODES = /\b(?:USD|CAD|EUR|GBP|AUD|NZD|JPY|CHF|INR|MXN|CA|US|AU|NZ|C|A)\b/g;
/**
 * A cell as a number: "$1,234.56", "C$12", "CAD 40", "−$5.10", "($5)", "41.1%".
 * Null for anything with words in it ("n/a", "$12 (partial)" is 12 though: a
 * trailing parenthetical is a note).
 */
export function cellNumber(raw) {
  let t = plain(raw).replace(/\s*\((?:[^)]*[A-Za-z][^)]*)\)\s*$/, '').trim(); // "(partial)", "(to the 16th)"
  if (!t || !/\d/.test(t)) return null;
  // Dates are not amounts: "2026-10-25" would otherwise read as 20,261,025.
  if (/^\d{4}-\d{2}(?:-\d{2})?$/.test(t) || /^\d{1,2}\/\d{1,2}(?:\/\d{2,4})?$/.test(t)) return null;
  const pct = /%\s*$/.test(t);
  const neg = /^\(.*\)$/.test(t) || /^[^\d]*[-−–]/.test(t);
  const prefix = (t.replace(/^[\s(+\-−–]+/, '').match(/^[^\d]*/) || [''])[0].replace(/[\s\-−–]/g, '');
  const core = t.replace(CODES, '').replace(/[$€£¥%()+\-−–\s,]/g, '');
  if (!/^\d+(?:\.\d+)?$/.test(core)) return null;
  const v = Number(core) * (neg ? -1 : 1);
  return Number.isFinite(v) ? { v, pct, prefix: pct ? '' : prefix } : null;
}

const SYMBOLS = { USD: '$', CAD: 'C$', EUR: '€', GBP: '£', AUD: 'A$' };
const TOTAL = /^(?:total|sum|all|overall|net)\b/i;
const MONTHS = /^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/i;
const TIMEISH = (s) => MONTHS.test(s) || /^\d{4}(?:-\d{2}){0,2}\b/.test(s) || /^q[1-4]\b/i.test(s)
  || /^(?:week|wk)\b/i.test(s) || /^\d{1,2}\/\d{1,2}\b/.test(s);

/**
 * What a table can be drawn as, or null when it can't: a label column, at
 * least three rows, and one to four columns of numbers of one kind (money or
 * percentages, not both). A total row is left out of the chart; it would dwarf
 * everything it adds up.
 */
export function chartOf({ header, rows }) {
  if (!header || header.length < 2 || !rows?.length) return null;
  const body = rows.filter((r) => !TOTAL.test(plain(r[0])));
  if (body.length < 3) return null;
  const labels = body.map((r) => plain(r[0]));
  // The label column has to be labels, not numbers.
  if (labels.filter((l) => cellNumber(l) && !TIMEISH(l)).length > labels.length / 2) return null;
  const cols = [];
  for (let j = 1; j < header.length; j++) {
    const parsed = body.map((r) => cellNumber(r[j]));
    const ok = parsed.filter(Boolean);
    if (ok.length < 2 || ok.length < body.length * 0.6) continue;
    const name = plain(header[j]) || `Column ${j}`;
    // A column headed with its currency ("CAD") is in it, whatever symbol
    // the cells were written with.
    const code = /\b(USD|CAD|EUR|GBP|AUD)\b/.exec(name)?.[1];
    const prefix = (code && SYMBOLS[code]) || ok.find((p) => p.prefix)?.prefix || '';
    // Money, percentages and counts ("Charges | 12") never share an axis: 40
    // coffees drawn next to $8,700 of rent would be a line along the floor.
    const kind = ok.filter((p) => p.pct).length > ok.length / 2 ? 'pct'
      : prefix || /[$€£¥]/.test(name) || ok.some((p) => !Number.isInteger(p.v)) ? 'money' : 'count';
    cols.push({ name, index: j, kind, pct: kind === 'pct', prefix, values: parsed.map((p) => (p ? p.v : null)) });
  }
  if (!cols.length) return null;
  const first = cols.find((c) => c.kind === 'money') || cols[0];
  const series = cols.filter((c) => c.kind === first.kind).slice(0, 4);
  const time = labels.filter(TIMEISH).length >= labels.length / 2;
  // Rows labelled with whole dates are a list of transactions: a table first.
  const list = labels.filter((l) => /^\d{4}-\d{2}-\d{2}$/.test(l)).length >= labels.length / 2;
  // A level (a balance, net worth, a value) reads as a line; amounts per
  // period as columns.
  const level = time && (body.length > 14 || series.some((c) => /net worth|balance|value|worth|portfolio/i.test(c.name)));
  return {
    labels,
    series,
    time,
    list,
    line: level,
    percent: first.kind === 'pct',
    data: labels.map((label, k) => Object.fromEntries([['label', label], ...series.map((c) => [c.name, c.values[k]])])),
  };
}

// ---------- CSV ----------

const csvCell = (v) => {
  let s = String(v ?? '');
  // Text a spreadsheet would run as a formula gets a leading apostrophe.
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
/**
 * A table as CSV: numbers as plain numbers (1234.56, −5 as -5) so a
 * spreadsheet can add them up, everything else as text.
 */
export function tableCsv({ header, rows }) {
  const lines = [header.map((h) => csvCell(plain(h)))];
  for (const r of rows) {
    lines.push(r.map((c, j) => {
      if (j > 0) { const n = cellNumber(c); if (n) return String(n.v); }
      return csvCell(plain(c));
    }));
  }
  return lines.map((l) => l.join(',')).join('\r\n');
}

/** The answer as plain text, for Copy: markup gone, tables kept as text rows. */
export function answerText(text) {
  return parseAnswer(text).map((b) => {
    if (b.type === 'p') return b.lines.map(plain).join('\n');
    if (b.type === 'list') return b.items.map((it) => `${it.depth ? '    ' : ''}• ${plain(it.text)}`).join('\n');
    if (b.type === 'draft') return b.lines.map(plain).join('\n');
    return [b.header, ...b.rows].map((r) => r.map(plain).join('\t')).join('\n');
  }).join('\n\n');
}

/** A draft's text, ready to paste into an email. */
export const draftText = (lines) => lines.map(plain).join('\n').replace(/\n{3,}/g, '\n\n').trim();
