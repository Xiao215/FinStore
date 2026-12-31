import fs from 'node:fs';
import { getSetting, setSetting } from './db.js';
import { badRequest } from './errors.js';
import { isPlainObject, hasKey, isReservedKey } from './validate.js';

// Institution quirks, as data keyed by institution id (server/data/quirks.json).
//
// Code used to carry these as comments naming the institution and constants
// tuned to it. Now a quirk is a field: `defaults` holds the behaviour every
// institution gets, and an entry keyed by Plaid institution id changes a field
// for that one institution. With no entry, behaviour is exactly the defaults.
//
//   taxYearLabels      words in a description that designate a contribution's
//                      tax year: { prior: [...], current: [...] }, plain
//                      keywords matched as whole words, case-insensitively
//                      ("prior year" also reads "prior-year" and "prioryear").
//                      "for 2025" always names its year (retirement.js).
//   conversionLagDays  how many days after a contribution a recordkeeper may
//                      book the in-plan conversion of that money
//
// `payees` is the same idea for the other side of a transaction: words in a
// payee's name that say what kind of payment it is when the bank's category
// does not. It ships empty; the person adds their own.
//
// The person's additions live in the `quirks` setting, in the same shape, and
// win over the file.

const FILE = new URL('./data/quirks.json', import.meta.url);
let cache = null;
const file = () => (cache ||= JSON.parse(fs.readFileSync(FILE, 'utf8')));

function mine() {
  try { return JSON.parse(getSetting('quirks') || '{}'); } catch { return {}; }
}

const QUIRK_KEYS = ['taxYearLabels', 'conversionLagDays'];

/** The quirks in force for one institution id (null for a hand-added account). */
export function quirksFor(institutionId = null) {
  const f = file();
  const own = mine();
  const out = {};
  for (const k of QUIRK_KEYS) {
    const layer = (src) => (institutionId && hasKey(src, institutionId) && isPlainObject(src[institutionId]) ? src[institutionId][k] : null);
    const layers = [f.defaults?.[k], layer(f.institutions), layer(own.institutions)];
    for (const v of layers) {
      if (v == null) continue;
      out[k] = typeof v === 'object' && !Array.isArray(v) ? { ...(out[k] || {}), ...v } : v;
    }
  }
  return out;
}

// ---------- tax-year keywords ----------

const KEYWORD_MAX = 40;
const KEYWORDS_MAX = 20;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// One keyword as a whole-word pattern. A space or hyphen between its words
// matches any run of spaces and hyphens, or none.
const keywordRe = (w) => `(?<!\\w)${w.trim().replace(/^[\s-]+|[\s-]+$/g, '').split(/[\s-]+/).map(escapeRe).join('[\\s-]*')}(?!\\w)`;
// "for 2025" names its year outright. retirement.js reads the year from it
// before either list; it counts as labelled, so such a row is never called
// ambiguous.
const NAMED_YEAR = '\\bfor\\s+20\\d\\d\\b';

const isKeywordList = (v) => Array.isArray(v) && v.length > 0 && v.length <= KEYWORDS_MAX
  && v.every((w) => typeof w === 'string' && /[A-Za-z0-9]/.test(w) && w.trim().length <= KEYWORD_MAX && !CONTROL.test(w));

function validTaxYearLabels(v) {
  if (!isPlainObject(v)) throw badRequest('taxYearLabels is { prior: [...], current: [...] }: lists of words.');
  for (const k of Object.keys(v)) if (k !== 'prior' && k !== 'current') throw badRequest(`taxYearLabels has only "prior" and "current", not "${k}".`);
  const out = {};
  for (const k of ['prior', 'current']) {
    if (!Object.hasOwn(v, k)) continue;
    if (!isKeywordList(v[k])) {
      throw badRequest(`taxYearLabels.${k} is a list of 1 to ${KEYWORDS_MAX} words or phrases, each at most ${KEYWORD_MAX} characters.`);
    }
    out[k] = [...new Set(v[k].map((w) => w.trim().replace(/\s+/g, ' ')))];
  }
  return out;
}

const compiled = new Map();
/** taxYearLabels as regular expressions, built once per keyword list. */
export function taxYearPatterns(q = quirksFor()) {
  const defaults = file().defaults.taxYearLabels;
  // A list that isn't one (an entry saved before keywords) reads as the default.
  const list = (k) => (isKeywordList(q.taxYearLabels?.[k]) ? q.taxYearLabels[k] : defaults[k]);
  const prior = list('prior');
  const current = list('current');
  const key = JSON.stringify([prior, current]);
  if (!compiled.has(key)) {
    compiled.set(key, {
      prior: new RegExp([...prior.map(keywordRe), NAMED_YEAR].join('|'), 'i'),
      current: new RegExp(current.map(keywordRe).join('|'), 'i'),
    });
  }
  return compiled.get(key);
}

// ---------- payee words ----------

const PAYEE_KINDS = () => Object.keys(file().payees || {}).filter((k) => k !== 'about');
const PAYEE_WORD = { min: 2, max: 60 };
const PAYEE_WORDS_MAX = 20;

/** Payee words for one kind of payment ('studentLoan'): the file's, then the person's. */
export function payeeHints(kind) {
  const f = file().payees || {};
  const own = mine().payees || {};
  const words = [...(hasKey(f, kind) && Array.isArray(f[kind]) ? f[kind] : []), ...(hasKey(own, kind) && Array.isArray(own[kind]) ? own[kind] : [])];
  return [...new Set(words.filter((w) => typeof w === 'string').map((w) => w.trim()).filter(Boolean))];
}

/** Everything, for the API: what ships, and what the person added. */
export function quirksView() {
  const f = file();
  return { defaults: f.defaults, institutions: f.institutions || {}, payees: f.payees || {}, yours: mine() };
}

/**
 * The person's own quirks. `{ institutionId, quirks: { conversionLagDays: 5 } }`
 * sets fields for one institution (a null field removes it);
 * `{ payees: { studentLoan: ['...'] } }` replaces their list for that kind.
 */
// Everything is checked before the setting is written.
export function saveQuirks({ institutionId, quirks, payees } = {}) {
  const own = mine();
  if (institutionId != null) {
    const id = String(institutionId).trim();
    if (!id) throw badRequest('institutionId is required.');
    if (id.length > 64 || !/^[A-Za-z0-9_.:-]+$/.test(id) || isReservedKey(id)) throw badRequest('That isn’t an institution id.');
    if (quirks != null && !isPlainObject(quirks)) throw badRequest('Quirks are fields by name.');
    own.institutions = isPlainObject(own.institutions) ? own.institutions : {};
    const next = { ...(hasKey(own.institutions, id) ? own.institutions[id] : {}) };
    for (const [k, v] of Object.entries(quirks || {})) {
      if (!QUIRK_KEYS.includes(k)) throw badRequest(`Unknown quirk "${k}".`);
      if (v == null) { delete next[k]; continue; }
      if (k === 'conversionLagDays') {
        if (!(Number.isInteger(v) && v >= 0 && v <= 31)) throw badRequest('conversionLagDays must be a whole number of days from 0 to 31.');
        next[k] = v;
      }
      if (k === 'taxYearLabels') next[k] = validTaxYearLabels(v);
    }
    if (Object.keys(next).length) own.institutions[id] = next;
    else delete own.institutions[id];
  }
  if (payees != null && !isPlainObject(payees)) throw badRequest('Payee words are lists by kind of payment.');
  for (const [kind, words] of Object.entries(payees || {})) {
    if (!PAYEE_KINDS().includes(kind)) throw badRequest(`Unknown kind of payment "${kind}". Use ${PAYEE_KINDS().join(', ')}.`);
    if (!Array.isArray(words)) throw badRequest('Payee words must be a list.');
    if (words.length > PAYEE_WORDS_MAX) throw badRequest(`At most ${PAYEE_WORDS_MAX} payee words.`);
    const clean = words.map((w) => {
      if (typeof w !== 'string') throw badRequest('Each payee word is text.');
      const t = w.trim();
      if (CONTROL.test(t)) throw badRequest('A payee word can’t contain control characters.');
      if (t.length < PAYEE_WORD.min || t.length > PAYEE_WORD.max) {
        throw badRequest(`Each payee word is ${PAYEE_WORD.min} to ${PAYEE_WORD.max} characters.`);
      }
      return t;
    });
    own.payees = isPlainObject(own.payees) ? own.payees : {};
    own.payees[kind] = [...new Set(clean)];
  }
  setSetting('quirks', JSON.stringify(own));
  return quirksView();
}
