import db, { getSetting, setSetting } from './db.js';
import { badRequest } from './errors.js';
import { activeCurrencies, primaryCurrency, addDays, today } from './analytics.js';
import { cashBuffer, setCashBuffer, MAX_BUFFER } from './cashbuffer.js';
import { COUNTRIES, isPlainObject, onlyKeys as checkKeys, hasKey } from './validate.js';
import { hasEquity } from './equity.js';

// Who the ledger belongs to, as far as deciding what to show goes: where they
// file taxes, whether they're salaried, what their workplace plan offers, and
// whether they carry a card balance. Asked once (Settings, or the first-run
// card); until then each answer is inferred from the accounts and marked so.
//
// Features are gated by this, not by the currency an account is in: a US
// taxpayer with a Canadian account is not shown Canadian registered-account
// room, and a Canadian with a US-dollar account is not told to open a 401(k).
//
// Stored as one JSON object under the `profile` setting, holding only what the
// person has said. Two answers live elsewhere and are read and written through
// their owners: the home currency (`home_currency`, also set by PUT
// /api/prefs) and the cash buffer (cashbuffer.js).
//
// One more key may be stored: `fromMigration`, set when migration 6 carried an
// old match percentage over. The profile then holds that answer, but the
// person hasn't been asked the rest, so it doesn't count as set; their first
// save drops the marker.

export { COUNTRIES };
export const FILING_STATUSES = ['single', 'married_joint', 'married_separate', 'head_of_household', 'qualifying_surviving_spouse'];
export const EMPLOYMENT = ['employee', 'self_employed'];
const FIELDS = ['countries', 'filingStatus', 'employment', 'workplacePlan', 'paysCardsInFull', 'homeCurrency', 'cashBuffer'];
const STORED = ['countries', 'filingStatus', 'employment', 'workplacePlan', 'paysCardsInFull'];
const MATCH_PERCENT_MAX = 200;
const MATCH_DOLLARS_MAX = 1_000_000;
const INTEREST_LOOKBACK_DAYS = 180;

const KEY = 'profile';
const DISMISSED_KEY = 'profile_prompt_dismissed';

function stored() {
  try {
    const v = JSON.parse(getSetting(KEY) || 'null');
    return isPlainObject(v) ? v : null;
  } catch {
    return null; // a hand-edited setting that isn't JSON: as if never answered
  }
}

const COUNTRY_OF_CURRENCY = { USD: 'US', CAD: 'CA' };

// ---------- what the accounts suggest ----------
function inferCountries(currencies) {
  const out = [];
  for (const c of currencies) {
    const k = hasKey(COUNTRY_OF_CURRENCY, c) ? COUNTRY_OF_CURRENCY[c] : null;
    if (k && !out.includes(k)) out.push(k);
  }
  if (out.length) return out;
  const home = primaryCurrency();
  return [hasKey(COUNTRY_OF_CURRENCY, home) ? COUNTRY_OF_CURRENCY[home] : 'US'];
}

// Interest charged on a card in the last six months says a balance was carried.
function inferPaysCardsInFull() {
  const cards = db.prepare(`SELECT COUNT(*) AS n FROM accounts WHERE type = 'credit' AND closed_at IS NULL AND include_in_net_worth != 0`).get().n;
  if (!cards) return true;
  const since = addDays(today(), -INTEREST_LOOKBACK_DAYS);
  const charged = db.prepare(`
    SELECT 1 FROM transactions t JOIN accounts a ON a.id = t.account_id
    WHERE a.type = 'credit' AND a.closed_at IS NULL AND a.include_in_net_worth != 0
      AND t.pending = 0 AND t.excluded = 0 AND t.date >= ? AND t.amount > 0
      AND (t.category_detail = 'BANK_FEES_INTEREST_CHARGE' OR lower(t.name) LIKE '%interest charge%'
        OR lower(t.name) LIKE '%purchase interest%' OR lower(t.name) LIKE '%interest charged%')
    LIMIT 1`).get(since);
  return !charged;
}

function homeCurrencyNow(currencies) {
  const saved = getSetting('home_currency');
  // With no accounts yet, what was chosen in setup stands.
  return !currencies.length && saved ? saved : primaryCurrency();
}

// { profile, isSet, inferred: [fields not yet answered], promptDismissed }
export function getProfile() {
  const saved = stored();
  const currencies = activeCurrencies();
  const guesses = {
    countries: () => inferCountries(currencies),
    filingStatus: () => null,
    employment: () => 'employee',
    workplacePlan: () => ({ afterTax: false, match: null }),
    paysCardsInFull: () => inferPaysCardsInFull(),
  };
  const profile = {};
  const inferred = [];
  for (const k of STORED) {
    if (saved && Object.hasOwn(saved, k)) profile[k] = saved[k];
    else { profile[k] = guesses[k](); inferred.push(k); }
  }
  profile.homeCurrency = homeCurrencyNow(currencies);
  if (!getSetting('home_currency')) inferred.push('homeCurrency');
  profile.cashBuffer = cashBuffer();
  if (profile.cashBuffer.isDefault) inferred.push('cashBuffer');
  return { profile, isSet: !!saved && !saved.fromMigration, inferred, promptDismissed: getSetting(DISMISSED_KEY) === '1' };
}

// ---------- validation: every field, before anything is written ----------
const num = (v, name, min, max, { above = false } = {}) => {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw badRequest(`${name} must be a number.`);
  if (above ? v <= min : v < min) throw badRequest(`${name} must be ${above ? 'more than' : 'at least'} ${min}.`);
  if (v > max) throw badRequest(`${name} must be at most ${max}.`);
  return v;
};
const bool = (v, name) => {
  if (typeof v !== 'boolean') throw badRequest(`${name} is true or false.`);
  return v;
};
const onlyKeys = (obj, allowed, what) => checkKeys(obj, allowed, what);

function validMatch(m) {
  if (m === null) return null;
  if (!isPlainObject(m)) throw badRequest('The employer match is null, a formula or a dollar figure.');
  if (m.type === 'formula') {
    onlyKeys(m, ['type', 'percent', 'upToPercentOfPay'], 'employer match');
    // The share of pay matched may be unknown, sent as null: a match carried
    // over from the old flat percentage never said. Left out, it is a mistake.
    if (!Object.hasOwn(m, 'upToPercentOfPay')) throw badRequest('Say up to what share of pay is matched, or null if you don’t know.');
    return {
      type: 'formula',
      percent: num(m.percent, 'The match percent', 0, MATCH_PERCENT_MAX, { above: true }),
      upToPercentOfPay: m.upToPercentOfPay === null ? null : num(m.upToPercentOfPay, 'The share of pay matched', 0, 100, { above: true }),
    };
  }
  if (m.type === 'dollars') {
    onlyKeys(m, ['type', 'annual'], 'employer match');
    return { type: 'dollars', annual: num(m.annual, 'The yearly match', 0, MATCH_DOLLARS_MAX) };
  }
  throw badRequest('The employer match type is "formula" or "dollars".');
}

const knownCurrency = (() => {
  let all = null;
  return (c) => {
    if (!/^[A-Z]{3}$/.test(String(c))) return false;
    try { all ??= new Set(Intl.supportedValuesOf('currency')); } catch { return true; }
    return all.has(c);
  };
})();

export function validatePatch(patch) {
  if (!isPlainObject(patch)) throw badRequest('Send the profile as an object.');
  onlyKeys(patch, FIELDS, 'profile');
  const out = {};
  if (Object.hasOwn(patch, 'countries')) {
    const c = patch.countries;
    if (!Array.isArray(c) || !c.length) throw badRequest('Tax residence is a list of one or more of US, CA.');
    for (const k of c) if (!COUNTRIES.includes(k)) throw badRequest(`Unknown country "${k}": FinStore knows ${COUNTRIES.join(' and ')}.`);
    if (new Set(c).size !== c.length) throw badRequest('A country is listed twice.');
    out.countries = [...c];
  }
  if (Object.hasOwn(patch, 'filingStatus')) {
    const f = patch.filingStatus;
    if (f !== null && !FILING_STATUSES.includes(f)) throw badRequest(`Filing status is one of ${FILING_STATUSES.join(', ')}, or null.`);
    out.filingStatus = f;
  }
  if (Object.hasOwn(patch, 'employment')) {
    if (!EMPLOYMENT.includes(patch.employment)) throw badRequest('Employment is "employee" or "self_employed".');
    out.employment = patch.employment;
  }
  if (Object.hasOwn(patch, 'workplacePlan')) {
    const w = patch.workplacePlan;
    if (!isPlainObject(w)) throw badRequest('The workplace plan is an object.');
    onlyKeys(w, ['afterTax', 'match'], 'workplace plan');
    out.workplacePlan = {};
    if (Object.hasOwn(w, 'afterTax')) out.workplacePlan.afterTax = bool(w.afterTax, 'After-tax contributions');
    if (Object.hasOwn(w, 'match')) out.workplacePlan.match = validMatch(w.match);
  }
  if (Object.hasOwn(patch, 'paysCardsInFull')) out.paysCardsInFull = bool(patch.paysCardsInFull, 'Pays cards in full');
  if (Object.hasOwn(patch, 'homeCurrency')) {
    if (!knownCurrency(patch.homeCurrency)) throw badRequest('The home currency is a three-letter code, like USD.');
    // Pages open in it, so it has to be one with accounts (once there are any).
    const held = activeCurrencies();
    if (held.length && !held.includes(patch.homeCurrency)) throw badRequest(`No accounts in ${patch.homeCurrency}.`);
    out.homeCurrency = patch.homeCurrency;
  }
  if (Object.hasOwn(patch, 'cashBuffer')) {
    if (patch.cashBuffer !== null) num(patch.cashBuffer, 'The cash buffer', 0, MAX_BUFFER);
    out.cashBuffer = patch.cashBuffer;
  }
  return out;
}

// Changes only the fields sent; the rest keep their answer (or stay inferred).
// Saving at all marks the profile as set, so the first-run card stops asking.
export function updateProfile(patch) {
  const clean = validatePatch(patch);
  const current = getProfile().profile;
  const next = { ...(stored() || {}) };
  delete next.fromMigration;
  for (const k of STORED) if (Object.hasOwn(clean, k)) next[k] = clean[k];
  if (clean.workplacePlan) next.workplacePlan = { ...current.workplacePlan, ...clean.workplacePlan };
  db.transaction(() => {
    setSetting(KEY, JSON.stringify(next));
    if (Object.hasOwn(clean, 'homeCurrency')) setSetting('home_currency', clean.homeCurrency);
    if (Object.hasOwn(clean, 'cashBuffer')) setCashBuffer(clean.cashBuffer);
  })();
  return profileResponse();
}

export function dismissPrompt(dismissed = true) {
  if (typeof dismissed !== 'boolean') throw badRequest('dismissed is true or false.');
  if (dismissed) setSetting(DISMISSED_KEY, '1');
  else db.prepare('DELETE FROM settings WHERE key = ?').run(DISMISSED_KEY);
  return profileResponse();
}

// ---------- what shows ----------
// Which modules the app shows, from the profile plus the accounts that exist.
//   taxCountries        the tax helper's countries, in the profile's order
//   usTax, caTax        the tax helper for each country
//   usRetirement        US contribution room (401(k), IRA, HSA)
//   caRegistered        Canadian registered-account room (RRSP, TFSA, FHSA)
//   fbar                foreign-account reporting: a US filer with money held
//                       in another currency
//   estimatedTax        quarterly estimated-tax dates: self-employed only
//   debt                the Debt tab: a loan, or a card balance carried
//   multiCurrency       more than one currency held: currency switch and FX
export function features(profile = getProfile().profile) {
  const currencies = activeCurrencies();
  const types = new Set(db.prepare(`SELECT DISTINCT type FROM accounts WHERE closed_at IS NULL AND include_in_net_worth = 1`).all().map((r) => r.type));
  const us = profile.countries.includes('US');
  const ca = profile.countries.includes('CA');
  return {
    taxCountries: [...profile.countries],
    usTax: us,
    caTax: ca,
    usRetirement: us,
    caRegistered: ca,
    fbar: us && currencies.some((c) => c !== 'USD'),
    estimatedTax: profile.employment === 'self_employed',
    debt: types.has('loan') || (types.has('credit') && !profile.paysCardsInFull),
    multiCurrency: currencies.length > 1,
    equity: hasEquity(), // the Equity tab: employer stock or unvested shares held, or a grant entered
  };
}

export function profileResponse() {
  const p = getProfile();
  return { ...p, features: features(p.profile) };
}
