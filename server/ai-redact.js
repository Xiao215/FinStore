import db from './db.js';
import { categoryOptions } from './rules.js';
import { listCategories } from './categories.js';
import { KINDS, REVIEW_REASONS } from './classify.js';
import { activeCurrencies } from './analytics.js';
import { P2P, PERSON_RAIL, isBareRailKey } from './recurring.js';

// What the AI features take out before anything leaves — shared by every
// feature and every agent tool, so there is one definition of "identifying".

// Person-to-person payments carry the other person's name in the descriptor
// ("Zelle payment from Jane Doe"); P2P (recurring.js) recognises them.
export { P2P };
export const safeMerchant = (name) => (P2P.test(String(name || '')) ? 'Person-to-person payment' : String(name || '').trim());
// A row's label as the AI may see it. The test runs on the bank's own text: a
// name the person gave a payment to someone ("Jane Doe (rent)") no longer looks
// like a payment app, and is exactly the name that must stay home.
export const safeLabel = (shown, raw) => (P2P.test(String(raw || '')) || P2P.test(String(shown || ''))
  ? 'Person-to-person payment'
  : String(shown || raw || '').trim());

// Categories a charge can be filed under, as opposed to money moving between
// your own accounts or arriving as pay.
export const SPEND_CATEGORIES = () => categoryOptions()
  .filter((c) => !['TRANSFER_IN', 'TRANSFER_OUT', 'INCOME', 'LOAN_PAYMENTS', 'LOAN_DISBURSEMENTS'].includes(c));

// The last line of defence, run over every message and every tool result on its
// way out (and over what a preview shows, so the preview is the truth). Insight
// text names accounts — "Chase Sapphire Preferred is at 82% of its limit" — and
// any future tool might too; here they become what they are, not what they're
// called.
//
// It replaces whole words inside VALUES only. Structured data is walked and
// only its string leaves are scrubbed: object keys are never touched, and
// neither is a leaf that is one of FinStore's own codes (a category key, a
// kind, a review reason, a currency). Inside free text the same codes and the
// category labels are left alone, and so is anything shaped like a JSON key
// ("food":), so an account called "Food" can't turn FOOD_AND_DRINK,
// "Food & drink" or a key into "a chequing account".
const ACCOUNT_KIND = {
  checking: 'a chequing account', savings: 'a savings account', 'credit card': 'a credit card',
  depository: 'a bank account', credit: 'a credit card', loan: 'a loan', investment: 'an investment account',
};
export const accountKind = (a) => ACCOUNT_KIND[String(a?.subtype || '').toLowerCase()] || ACCOUNT_KIND[a?.type] || 'an account';

// The agent has to tell accounts apart ("my Amex" is not "my Visa") without
// ever seeing their names. Each account gets a reference, A<row id>: a number
// FinStore made up, not one the bank printed. A name anywhere in what leaves
// (the question included) becomes "credit card A3", and the agent's tools
// take and return the same reference, so "how much did I put on my Amex"
// arrives as a question about credit card A3 and can be answered about it.
const KIND_NAME = {
  checking: 'chequing account', savings: 'savings account', 'credit card': 'credit card', 'money market': 'savings account',
  cd: 'GIC', gic: 'GIC', tfsa: 'TFSA', rrsp: 'RRSP', fhsa: 'FHSA', resp: 'RESP', rrif: 'RRIF', lira: 'LIRA',
  '401k': '401(k)', ira: 'IRA', roth: 'Roth IRA', hsa: 'HSA', brokerage: 'brokerage account',
  mortgage: 'mortgage', student: 'student loan', 'line of credit': 'line of credit', auto: 'car loan',
  depository: 'bank account', credit: 'credit card', loan: 'loan', investment: 'investment account',
};
export const accountRef = (id) => `A${id}`;
export const kindName = (a) => KIND_NAME[String(a?.subtype || '').toLowerCase()] || KIND_NAME[a?.type] || 'account';
export const accountLabel = (a) => `${kindName(a)} ${accountRef(a.id)}`;
/** "A3", "a3", 3 or "3" → 3; anything else → null. */
export const refId = (v) => {
  const m = /^\s*a?(\d{1,9})\s*$/i.exec(String(v ?? ''));
  return m ? Number(m[1]) : null;
};

// A name is a whole word: letters and digits on either side mean it's part of
// something longer. An underscore does not end the search: "PAYMENT_Chase
// Freedom" still names the card. What keeps FOOD_AND_DRINK safe from an
// account called "Food" is the check on the whole underscore-joined token
// around the match (see `inCode`).
const WORD = 'A-Za-z0-9';
const TOKEN = /[A-Za-z0-9_]/;
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function vocabulary() {
  const codes = new Set([...KINDS, ...Object.keys(REVIEW_REASONS), ...activeCurrencies()]);
  const labels = new Set();
  for (const c of listCategories()) {
    codes.add(c.key);
    labels.add(c.label);
    for (const s of c.subcategories) { codes.add(s.key); labels.add(s.label); }
  }
  // The bank's own codes as they appear in the ledger (Plaid's detailed
  // categories like INCOME_WAGES). Only real codes count: anything in capitals
  // with an underscore is not one, because bank descriptors are written that
  // way too ("TFR_TANGERINE_SAVINGS").
  for (const r of db.prepare('SELECT DISTINCT category, category_detail FROM transactions').all()) {
    if (r.category) codes.add(r.category);
    if (r.category_detail) codes.add(r.category_detail);
  }
  return { codes, labels };
}

function identifyingNames() {
  const names = new Map(); // lower-cased name → what it becomes
  const add = (n, label) => {
    const k = n && n.trim().toLowerCase();
    if (k && k.length >= 3 && !names.has(k)) names.set(k, label);
  };
  // A name two accounts share ("Checking" at two banks) points at neither, so
  // it becomes the kind alone (or just "account") rather than the wrong
  // reference.
  const owners = new Map(); // lower-cased name → accounts called that
  const own = (n, a) => {
    const k = n && n.trim().toLowerCase();
    if (!k || k.length < 3) return;
    if (!owners.has(k)) owners.set(k, new Map());
    owners.get(k).set(a.id, a);
  };
  const twoWords = (n) => (n || '').trim().split(/\s+/).length >= 2;
  for (const a of db.prepare('SELECT id, name, official_name, alias, type, subtype FROM accounts').all()) {
    own(a.name, a); own(a.official_name, a);
    // The person's own nickname for it ("Emergency fund") is how they'll ask
    // about it. Two words or more, as for people below: a one-word nickname
    // ("Bills", "Main") is too often an ordinary word in the question.
    if (twoWords(a.alias)) own(a.alias, a);
  }
  for (const [k, accts] of owners) {
    const list = [...accts.values()];
    const kinds = new Set(list.map(kindName));
    names.set(k, list.length === 1 ? accountLabel(list[0]) : kinds.size === 1 ? [...kinds][0] : 'account');
  }
  // People: a payment to or from someone names them in the key FinStore groups
  // it by and in whatever the person renamed it to, and either can reach a
  // finding's title ("Biggest charge: $2,000 at …"). Two words or more only: a
  // first and last name is identifying, while a single word left in a
  // descriptor ("SENT HOME", a rename to "Rent") is as likely an ordinary word,
  // and blanking it everywhere garbles the text.
  // The key can lose the app's name ("E-TRANSFER TO JANE DOE" keys as "jane
  // doe"), so the bank's text decides; SQL narrows it first.
  const rails = ['zelle', 'interac', 'e-transfer', 'etransfer', 'venmo', 'cash app', 'cashapp', 'wealthsimple cash', 'send money'];
  const people = db.prepare(`
    SELECT DISTINCT merchant_key, display_name, merchant, name FROM transactions
    WHERE merchant_key IS NOT NULL AND (${rails.map(() => "LOWER(COALESCE(merchant, '') || ' ' || COALESCE(name, '')) LIKE ?").join(' OR ')})`)
    .all(...rails.map((w) => `%${w}%`));
  for (const t of people) {
    const raw = `${t.merchant || ''} ${t.name || ''}`;
    if (!PERSON_RAIL.test(raw) || isBareRailKey(t.merchant_key)) continue;
    const person = t.merchant_key.split(' ').filter((w) => !isBareRailKey(w)).join(' ');
    if (twoWords(person)) add(person, 'a person');
    if (twoWords(t.display_name)) add(t.display_name, 'a person');
  }
  return names;
}

/**
 * `scrub(text)` scrubs free text. `scrub.value(v)` walks a parsed object or
 * array and scrubs its string leaves only. `scrub.json(text)` scrubs a message
 * that is JSON structurally (and re-serialises it), and anything else as text.
 */
export function scrubber() {
  const names = identifyingNames();
  const { codes, labels } = vocabulary();
  const isCode = (s) => codes.has(s);

  // The match sits inside a longer underscore-joined token that is one of
  // FinStore's codes: card_payment, FOOD_AND_DRINK.
  const inCode = (whole, start, end) => {
    if (whole[start - 1] !== '_' && whole[end] !== '_') return false;
    let a = start; let b = end;
    while (a > 0 && TOKEN.test(whole[a - 1])) a--;
    while (b < whole.length && TOKEN.test(whole[b])) b++;
    // "PAYMENT_Chase Freedom" spans a space, so it is no code and is scrubbed.
    return isCode(whole.slice(a, b));
  };

  const masks = maskRefs();
  let text = (s) => stripMasks(String(s), masks);
  if (names.size) {
    // Protected phrases ride in the same pattern, so the longest phrase at a
    // position wins: "Food & drink" (a label) beats "Food" (an account), and
    // "Chase Savings Plus" beats "Chase Savings".
    const kept = [...labels].map((l) => l.toLowerCase()).filter((l) => l && !names.has(l));
    const alternatives = [...new Set([...names.keys(), ...kept])].sort((x, y) => y.length - x.length).map(escape);
    const re = new RegExp(`(?<![${WORD}])(?:${alternatives.join('|')})(?![${WORD}])`, 'gi');
    text = (s) => stripMasks(String(s).replace(re, (m, offset, whole) => {
      const lower = m.toLowerCase();
      if (!names.has(lower)) return m; // a category label
      if (isCode(m)) return m; // TRAVEL, the code, not "Travel" the account
      if (inCode(whole, offset, offset + m.length)) return m; // FOOD in FOOD_AND_DRINK
      if (whole[offset - 1] === '"' && /^"\s*:/.test(whole.slice(offset + m.length))) return m; // a JSON key
      return names.get(lower);
    }), masks);
  }

  const value = (v) => {
    if (typeof v === 'string') return isCode(v) ? v : text(v);
    if (Array.isArray(v)) return v.map(value);
    // Keys are never touched: every tool keys its results by field names and
    // codes, never by an account's or a person's name. A tool that keys by
    // name would have to scrub its keys itself.
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, value(x)]));
    return v;
  };
  const json = (s) => {
    const str = String(s);
    if (/^\s*[[{]/.test(str)) {
      try { return JSON.stringify(value(JSON.parse(str))); } catch { /* not JSON: scrubbed as text */ }
    }
    return text(str);
  };
  return Object.assign((s) => text(s), { text, value, json });
}

// Account masks in any of the shapes banks print them. The digits never leave;
// a mask that belongs to exactly one account becomes its reference, so "my
// card ending in 4242" still says which card.
const MASK = /(?:•{2,}|\*{2,}|x{2,}|ending in\s*)\s?(\d{3,4})\b/gi;
const stripMasks = (s, masks = new Map()) => s.replace(MASK, (m, digits) => masks.get(digits) || '');
function maskRefs() {
  const seen = new Map();
  for (const a of db.prepare('SELECT id, mask FROM accounts WHERE mask IS NOT NULL').all()) {
    const k = String(a.mask).trim();
    if (/^\d{3,4}$/.test(k)) seen.set(k, seen.has(k) ? null : accountRef(a.id));
  }
  return new Map([...seen].filter(([, ref]) => ref));
}

export const outgoing = (messages) => {
  const scrub = scrubber();
  return messages.map((m) => ({ ...m, content: scrub.json(m.content) }));
};
