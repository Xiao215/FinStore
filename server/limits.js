import fs from 'node:fs';
import { getSetting, setSetting } from './db.js';
import { today } from './analytics.js';
import { badRequest } from './errors.js';
import { COUNTRIES, hasKey } from './validate.js';

// Contribution limits and tax figures, one file per year.
//
// The figures live in server/data/limits/<year>.json, not in code, because they
// change every year and a ceiling that quietly goes stale is worse than none:
// a 2026 limit read in 2027 tells someone they have room they may not have.
//
// Each file says whether its year has been published. A figure that is not
// known with confidence is null, and stays null: it is never filled from a
// neighbouring year. The person can enter their own figure for any year,
// published or not, and theirs wins. That is the same published-versus-yours
// pattern tax.js uses for its figures; the overrides for these limits are kept
// in the `limit_figures` setting, shaped { [country]: { [year]: { key: n } } }.
//
// File shape:
//   {
//     "year": 2026,
//     "published": true,          // false: the year's figures are not out yet
//     "checked": "2026-11-16",    // when someone last checked them
//     "sources": { "US.limits": "...", "US.tax": "...", "CA.limits": "...", "CA.tax": "..." },
//     "US": { "limits": { <LIMIT_META.US keys> }, "tax": { <tax.js FIGURE keys> } },
//     "CA": { "limits": { <LIMIT_META.CA keys> }, "tax": { ... } }
//   }
// history.json carries annual amounts for years before the files begin, where
// a running total still needs them (TFSA room accumulates from 2009).

const DIR = new URL('./data/limits/', import.meta.url);

export { COUNTRIES };

// What each contribution figure is. Labels are copy; the numbers are data.
// `from` marks a figure that only exists from that year, which is different
// from unknown: it is simply absent before it.
export const LIMIT_META = {
  US: {
    electiveDeferral: { label: 'Workplace plan: your own deferrals, pre-tax and Roth (402(g))', kind: 'money' },
    catchUp50: { label: 'Workplace plan catch-up, age 50 and over', kind: 'money' },
    catchUp60to63: { label: 'Workplace plan catch-up, ages 60 to 63', kind: 'money', from: 2025 },
    total415c: { label: 'Workplace plan: everything in, including match and after-tax (415(c))', kind: 'money' },
    ira: { label: 'IRA: traditional and Roth combined', kind: 'money' },
    iraCatchUp50: { label: 'IRA catch-up, age 50 and over', kind: 'money' },
    hsaSelf: { label: 'HSA: self-only coverage', kind: 'money' },
    hsaFamily: { label: 'HSA: family coverage', kind: 'money' },
    hsaCatchUp55: { label: 'HSA catch-up, age 55 and over', kind: 'money' },
  },
  CA: {
    tfsaAnnual: { label: 'TFSA annual limit', kind: 'money' },
    rrspDollarLimit: { label: 'RRSP dollar limit', kind: 'money' },
    fhsaAnnual: { label: 'FHSA annual limit', kind: 'money' },
    fhsaLifetime: { label: 'FHSA lifetime limit', kind: 'money' },
  },
};

let cache = null;

function load() {
  if (cache) return cache;
  const years = new Map();
  let history = {};
  for (const name of fs.readdirSync(DIR)) {
    if (name === 'history.json') { history = JSON.parse(fs.readFileSync(new URL(name, DIR), 'utf8')); continue; }
    const m = name.match(/^(\d{4})\.json$/);
    if (!m) continue;
    const file = JSON.parse(fs.readFileSync(new URL(name, DIR), 'utf8'));
    if (Number(file.year) !== Number(m[1])) throw new Error(`server/data/limits/${name} says it is for ${file.year}.`);
    years.set(Number(m[1]), file);
  }
  cache = { years, history };
  return cache;
}

const assertCountry = (c) => {
  if (!COUNTRIES.includes(c)) throw badRequest('Country must be US or CA.');
  return c;
};

/** Whether `key` is one of `country`'s contribution figures (not a tax figure). */
export const isLimitKey = (country, key) => hasKey(LIMIT_META, country) && hasKey(LIMIT_META[country], key);

/** The calendar year, by the app's clock: what every limit defaults to. */
export const defaultYear = (asOf = today()) => Number(String(asOf).slice(0, 4));

/** The raw file for a year, or null when there is none. */
export const yearFile = (year) => load().years.get(Number(year)) || null;

/** Whether a year's figures have been published (and are in FinStore). */
export const isPublished = (year) => !!yearFile(year)?.published;

/** The last year whose figures are published. */
export function latestPublishedYear() {
  const ys = [...load().years.values()].filter((f) => f.published).map((f) => f.year);
  return ys.length ? Math.max(...ys) : null;
}

// The newest file is the template for which keys a year has: a year with no
// file at all is missing every one of them.
function templateFor(country, group) {
  const files = [...load().years.values()].sort((a, b) => b.year - a.year);
  return Object.keys(files[0]?.[country]?.[group] || {});
}

/** Published figures for one country, group ('limits' | 'tax') and year. */
export function publishedFigures(country, group, year) {
  const f = yearFile(year);
  if (f) return { ...(f[country]?.[group] || {}) };
  return Object.fromEntries(templateFor(country, group).map((k) => [k, null]));
}

export const sourceFor = (country, group, year) => yearFile(year)?.sources?.[`${country}.${group}`] || null;

function overrides() {
  try { return JSON.parse(getSetting('limit_figures') || '{}'); } catch { return {}; }
}

const historyValue = (country, key, year) => load().history?.[country]?.[key]?.[String(year)] ?? null;

/**
 * One contribution figure: the person's, else the published one, else (for a
 * year before the files begin) the historical one. Null when nobody knows.
 */
export function limitValue(country, year, key) {
  const own = overrides()[country]?.[year]?.[key];
  if (own != null) return own;
  const pub = yearFile(year)?.[country]?.limits?.[key];
  if (pub != null) return pub;
  return historyValue(country, key, year);
}

/**
 * The contribution figures for one country and year, each with what was
 * published, what the person entered, and which of the two is in use.
 */
export function limitFigures(country, year) {
  assertCountry(country);
  const y = Number(year);
  const published = publishedFigures(country, 'limits', y);
  const mine = overrides()[country]?.[y] || {};
  const source = sourceFor(country, 'limits', y);
  const list = [];
  const values = {};
  for (const [key, meta] of Object.entries(LIMIT_META[country])) {
    if (meta.from && y < meta.from) continue;
    const pub = published[key] ?? historyValue(country, key, y);
    const own = mine[key] ?? null;
    const value = own ?? pub;
    values[key] = value;
    list.push({
      key, label: meta.label, kind: meta.kind, source,
      published: pub, yours: own, value,
      basis: own != null ? 'yours' : pub != null ? 'published' : null,
    });
  }
  return { list, values };
}

/** A person's own figure for a year, or null to go back to the published one. */
export function saveLimitFigure({ country, year, key, value }) {
  assertCountry(country);
  const y = Number(year);
  if (!Number.isInteger(y) || y < 2000 || y > 2100) throw badRequest('Year must be a four-digit year.');
  if (!hasKey(LIMIT_META[country], key)) throw badRequest(`Unknown limit "${key}".`);
  const meta = LIMIT_META[country][key];
  const all = overrides();
  all[country] = all[country] || {};
  all[country][y] = all[country][y] || {};
  if (value == null || value === '') {
    delete all[country][y][key];
  } else {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) throw badRequest(`${meta.label} must be zero or more.`);
    all[country][y][key] = n;
  }
  setSetting('limit_figures', JSON.stringify(all));
  return limitFigures(country, y);
}

/**
 * Where a year stands, for the API and the cards: whether it is published, and
 * which contribution figures have no published value (`missing`) or no value
 * at all, published or yours (`unfilled`). Keys read "US.electiveDeferral".
 */
export function limitsStatus(year = defaultYear()) {
  const y = Number(year);
  const missing = [];
  const unfilled = [];
  const figures = {};
  for (const c of COUNTRIES) {
    const f = limitFigures(c, y);
    figures[c] = f.list;
    for (const x of f.list) {
      if (x.published == null) missing.push(`${c}.${x.key}`);
      if (x.value == null) unfilled.push(`${c}.${x.key}`);
    }
  }
  return {
    year: y,
    published: isPublished(y),
    checked: yearFile(y)?.checked || null,
    latestPublished: latestPublishedYear(),
    missing,
    unfilled,
    figures,
  };
}

/** Years there is a file for, plus the calendar year. */
export function knownYears(asOf = today()) {
  return [...new Set([...load().years.keys(), defaultYear(asOf)])].sort((a, b) => a - b);
}
