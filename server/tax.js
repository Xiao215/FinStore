import db, { getSetting, setSetting } from './db.js';
import { round2, today, addDays, daysBetween, incomeKind, activeCurrencies, incomeFilter, spendFilter } from './analytics.js';
import { rrspDeadline, bucketFor, taxYearOf as rrspYearOf } from './registered.js';
import { taxYearOf as usYearOf, getConfig as retirementConfig, limitsFor as retirementLimits } from './retirement.js';
import { isPublished, publishedFigures, latestPublishedYear } from './limits.js';
import { payeeHints, quirksFor, taxYearPatterns } from './quirks.js';
import { badRequest } from './errors.js';
import { ensureInvestmentFlows, moneyIn } from './flows.js';
import { rateOn } from './fx.js';
import { features, getProfile } from './profile.js';
import { COUNTRIES, hasKey } from './validate.js';
import { symbolOf } from './securities.js';

// Getting ready to file — Canada and the US.
//
// This is a preparation helper, not a tax calculator. It never works out what
// anyone owes: the figures that decide that (net income, AGI, a T4's gross pay,
// the RRSP deduction limit) are not in a bank feed, and a confident number built
// without them is exactly the kind FinStore refuses to print. What a ledger CAN
// do is gather: the income it saw arrive and the slip each piece should come
// with, the sales a broker will report and the cost behind them, the receipts
// worth digging out, and the dates that matter.
//
// The same ledger is read through two lenses. A Canadian resident reports
// worldwide income to the CRA, and a US citizen reports worldwide income to the
// IRS wherever they live, so each lens looks at every account — what changes is
// which slip to expect, which accounts each tax system treats as sheltered, and
// which rules decide a gain. Currencies are never added together: an amount in
// the other currency is shown in its own currency with a note that the return
// wants it converted, because FinStore has no historical exchange rates and a
// conversion at today's rate would be a wrong figure dressed as a right one.
//
// Every candidate is "worth checking", never "you can claim". Amounts come from
// the feed, and every one says what the feed cannot know.

// ---------- the yearly figures ----------

// What each figure is, per country. The numbers themselves are data, one file
// per year in server/data/limits/ (read through limits.js), beside the
// contribution limits. Every figure there is one officially published for that
// year; anything not known with confidence is null, and the UI says "check the
// current figure" and lets the person enter it. A year whose file is missing or
// not yet published gets nulls rather than quietly inheriting last year's
// numbers, the same rule as registered.js. Figures that only exist from some
// year (`from`) are simply absent before it, which is different from unknown.
const FIGURES = {
  CA: {
    meta: {
      inclusionRate: {
        label: 'Capital gains inclusion rate', kind: 'rate',
        source: 'Income Tax Act s. 38. The June 2024 proposal to raise it to two-thirds was deferred, then cancelled in March 2025, so one-half applies.',
      },
      medicalPct: { label: 'Medical threshold — share of net income', kind: 'rate', source: 'CRA, line 33099 (3% of net income)' },
      medicalFixed: { label: 'Medical threshold — fixed amount', kind: 'money', source: 'CRA, line 33099 (indexed each year)' },
      donationLowRate: {
        label: 'Federal donation credit on the first $200', kind: 'rate',
        source: 'The lowest federal bracket rate. It was cut part-way through 2025, and FinStore does not have a figure for the donation credit it trusts for 2025 onward.',
      },
      donationHighRate: { label: 'Federal donation credit above $200', kind: 'rate', source: 'Income Tax Act s. 118.1' },
      donationTopRate: { label: 'Federal donation credit above $200, on top-bracket income', kind: 'rate', source: 'Income Tax Act s. 118.1 (since 2016)' },
    },
  },
  US: {
    meta: {
      standardSingle: {
        label: 'Standard deduction — single', kind: 'money',
        source: 'IRS Rev. Proc. 2022-38 (2023), 2023-34 (2024), 2024-40 as amended by P.L. 119-21 (2025), 2025-32 (2026)',
      },
      standardJoint: { label: 'Standard deduction — married filing jointly', kind: 'money', source: 'Same IRS revenue procedures' },
      standardHead: { label: 'Standard deduction — head of household', kind: 'money', source: 'Same IRS revenue procedures' },
      saltCap: {
        label: 'Cap on state and local taxes (SALT)', kind: 'money',
        source: '26 U.S.C. §164(b)(6). $10,000 through 2024; raised from 2025 by P.L. 119-21. Half for married filing separately.',
      },
      saltPhaseoutFrom: {
        label: 'Income above which the SALT cap shrinks', kind: 'money', from: 2025,
        source: 'P.L. 119-21. The cap shrinks above this income but never below $10,000.',
      },
      medicalFloor: { label: 'Medical expenses count above this share of AGI', kind: 'rate', source: '26 U.S.C. §213(a)' },
      charityFloor: { label: 'Itemised gifts to charity count above this share of AGI', kind: 'rate', from: 2026, source: 'P.L. 119-21, from 2026' },
      charityNonItemizer: { label: 'Cash gifts to charity deductible without itemising (single)', kind: 'money', from: 2026, source: 'P.L. 119-21, from 2026 ($2,000 married filing jointly)' },
      studentLoanInterestMax: { label: 'Student loan interest deduction, at most', kind: 'money', source: '26 U.S.C. §221' },
    },
  },
};

// Thresholds written into the law itself rather than republished each year.
// They live here, apart from the yearly table, because nothing indexes them.
const T1135_THRESHOLD_CAD = 100000;
const FBAR_THRESHOLD_USD = 10000;
const FORM_8938 = { usEnd: 50000, usAny: 75000, abroadEnd: 200000, abroadAny: 300000 };
const MOVING_KM = 40;
const TUITION_TRANSFER_MAX = 5000;

export { COUNTRIES };
const assertCountry = (c) => {
  if (!COUNTRIES.includes(c)) throw badRequest('Country must be CA or US.');
  return c;
};

function overrides() {
  try { return JSON.parse(getSetting('tax_figures') || '{}'); } catch { return {}; }
}

/**
 * The figures for one country and year: what was published, what the person
 * entered, and which of the two is in use. A null published figure stays null —
 * it is never filled from a neighbouring year.
 */
export function figuresFor(country, year) {
  const table = FIGURES[assertCountry(country)];
  const verified = isPublished(year);
  const published = publishedFigures(country, 'tax', year);
  const mine = overrides()[country]?.[year] || {};
  const list = [];
  const values = {};
  for (const [key, meta] of Object.entries(table.meta)) {
    if (meta.from && year < meta.from) continue;
    const pub = published[key] ?? null;
    const own = mine[key] ?? null;
    const value = own ?? pub;
    values[key] = value;
    list.push({
      key, label: meta.label, kind: meta.kind, source: meta.source,
      published: pub, yours: own, value,
      basis: own != null ? 'yours' : pub != null ? 'published' : null,
    });
  }
  return { verified, verifiedThrough: latestPublishedYear(), list, values };
}

/** A person's own figure for a year, or null to go back to the published one. */
export function saveFigure({ country, year, key, value }) {
  assertCountry(country);
  const y = Number(year);
  if (!Number.isInteger(y) || y < 2000 || y > 2100) throw badRequest('Year must be a four-digit year.');
  if (!hasKey(FIGURES[country].meta, key)) throw badRequest(`Unknown figure "${key}".`);
  const meta = FIGURES[country].meta[key];
  const all = overrides();
  all[country] = all[country] || {};
  all[country][y] = all[country][y] || {};
  if (value == null || value === '') {
    delete all[country][y][key];
  } else {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) throw badRequest(`${meta.label} must be zero or more.`);
    // A rate typed as "50" means 50%, and storing 50 would multiply a gain by fifty.
    if (meta.kind === 'rate' && n > 1) {
      if (n > 100) throw badRequest(`${meta.label} is a percentage.`);
      all[country][y][key] = n / 100;
    } else {
      all[country][y][key] = n;
    }
  }
  setSetting('tax_figures', JSON.stringify(all));
  return figuresFor(country, y);
}

// ---------- dates ----------

const weekday = (date) => new Date(`${date}T00:00:00Z`).getUTCDay();

/**
 * Both agencies treat a return or payment as on time if it arrives on the next
 * business day after a deadline that lands on a weekend. Holidays move deadlines
 * too, but they differ by province and by year (Emancipation Day in Washington
 * has moved the US date more than once), so they are named in a note rather
 * than encoded — a calendar that's right most years is a worse answer here than
 * "check the official date".
 */
// How far apart the two legs of an in-kind transfer between brokers can land.
const TRANSFER_DAYS = 10;

export function shiftForWeekend(date) {
  const d = weekday(date);
  if (d === 6) return addDays(date, 2);
  if (d === 0) return addDays(date, 1);
  return date;
}

/** The ordinary filing deadline for a tax year, after the weekend rule. */
export function filingDeadline(country, year) {
  return assertCountry(country) === 'CA'
    ? shiftForWeekend(`${year + 1}-04-30`)
    : shiftForWeekend(`${year + 1}-04-15`);
}

/**
 * Which year someone is most likely getting ready for. From January to the
 * filing deadline, it's the year that just ended — the one with slips arriving.
 * After the deadline it's this year, to date.
 */
export function defaultTaxYear(country, asOf = today()) {
  const y = Number(asOf.slice(0, 4));
  return asOf <= filingDeadline(country, y - 1) ? y - 1 : y;
}

const HOLIDAY_NOTE = 'Weekends are already accounted for. If this lands on a public holiday it moves again — check the official date.';

// The quarterly estimated-tax dates, shown only to the self-employed.
const ESTIMATED_TAX_KEYS = new Set(['q1', 'q2', 'q3', 'q4']);

/** The dates that matter for one tax year, soonest first. */
export function keyDates(country, year, asOf = today()) {
  const dated = (key, label, official, note = null, shift = true) => {
    const date = shift ? shiftForWeekend(official) : official;
    return {
      key, label, date, official, shifted: date !== official,
      daysLeft: daysBetween(asOf, date), past: date < asOf, note,
    };
  };
  const out = [];
  if (assertCountry(country) === 'CA') {
    out.push(dated('fhsa', `Last day for FHSA contributions that count for ${year}`, `${year}-12-31`,
      'The FHSA runs on the calendar year. Unlike the RRSP there are no extra 60 days, and the day itself is not moved for a weekend — leave time for the transfer to land.', false));
    const sixtieth = addDays(`${year + 1}-01-01`, 59);
    // rrspDeadline already applies the weekend rule; reused so the two modules
    // can never disagree about the same day.
    const rrsp = rrspDeadline(year + 1);
    out.push({
      key: 'rrsp', label: `Last day for RRSP contributions you can deduct for ${year}`, date: rrsp, official: sixtieth,
      shifted: rrsp !== sixtieth, daysLeft: daysBetween(asOf, rrsp), past: rrsp < asOf,
      note: 'The first 60 days of the year. A contribution made then can be deducted for the year before, or saved for a later year.',
    });
    out.push(dated('filing', `File your ${year} return and pay any balance`, `${year + 1}-04-30`, HOLIDAY_NOTE));
    out.push(dated('selfEmployed', 'Filing deadline if you or your spouse are self-employed', `${year + 1}-06-15`,
      `A later date to file, not to pay — any balance owing is still due by the April 30 date. ${HOLIDAY_NOTE}`));
  } else {
    out.push(dated('q1', `First estimated-tax payment for ${year}`, `${year}-04-15`, 'Only if tax isn’t already withheld from what you earn — mostly freelance, self-employed or investment income.'));
    out.push(dated('q2', `Second estimated-tax payment for ${year}`, `${year}-06-15`));
    out.push(dated('q3', `Third estimated-tax payment for ${year}`, `${year}-09-15`));
    out.push(dated('q4', `Fourth estimated-tax payment for ${year}`, `${year + 1}-01-15`));
    out.push(dated('filing', `File your ${year} return and pay any balance`, `${year + 1}-04-15`,
      `${HOLIDAY_NOTE} Emancipation Day in Washington, D.C. has pushed this date back in some years.`));
    out.push(dated('iraHsa', `Last day for IRA and HSA contributions for ${year}`, `${year + 1}-04-15`,
      'The same day as the filing deadline, and an extension to file doesn’t extend it.'));
    out.push(dated('abroad', 'Automatic extension if you live outside the US on the filing date', `${year + 1}-06-15`,
      'Two extra months to file and pay, though interest on anything owed still runs from April. Attach a statement saying you qualify.'));
    out.push(dated('extension', 'Extended filing deadline (Form 4868)', `${year + 1}-10-15`,
      'An extension to file, not to pay — it has to be requested by the April date. The FBAR is extended to this date automatically.'));
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

// ---------- accounts ----------

// Which accounts each tax system shelters. Both lenses exclude all of them, as
// asked of a getting-ready helper — but each is only truly sheltered at home,
// and the notes below say so, because the cross-border cases are exactly where
// people get caught: the IRS does not recognise a TFSA, and the CRA does not
// recognise an HSA.
const SHELTERED = {
  CA: new Set(['tfsa', 'rrsp', 'fhsa', 'resp', 'rrif', 'lira', 'lrsp', 'lif', 'rlif', 'prif', 'rdsp']),
  US: new Set(['401k', '401a', '403b', '457b', 'roth 401k', 'thrift savings plan', 'ira', 'roth', 'sep ira',
    'simple ira', 'sarsep', 'keogh', 'profit sharing plan', 'hsa', '529', 'education savings account']),
};

/** 'CA', 'US', or null for a taxable account. */
export function shelterOf(a) {
  const s = (a.subtype || '').toLowerCase().trim();
  if (SHELTERED.CA.has(s)) return 'CA';
  if (SHELTERED.US.has(s)) return 'US';
  if (s === 'pension' || s === 'retirement') return 'US';
  // A Canadian registration usually appears only in the account's name — the
  // same matching registered.js does, so both modules agree on which is which.
  if (a.type === 'investment' && bucketFor(a.subtype, a.name)) return 'CA';
  return null;
}

function loadAccounts() {
  return db.prepare(`
    SELECT a.id, a.name, a.type, a.subtype, a.currency, a.balance_current, a.closed_at, i.institution_name AS institution, i.institution_id
    FROM accounts a JOIN items i ON i.id = a.item_id
    WHERE a.include_in_net_worth != 0`).all()
    .map((a) => ({ ...a, shelter: shelterOf(a) }));
}

// ---------- small helpers ----------

const SYM = { CAD: 'C$', USD: 'US$' };
const money = (n, cur) => `${n < 0 ? '−' : ''}${SYM[cur] || `${cur} `}${Math.abs(Math.round(n)).toLocaleString('en-US')}`;
// A sentence that names the person's own figures sends them again in `mine`,
// exactly as written, so the page can blur those and leave the published
// limits beside them readable (web/src/ui.jsx Mine).
const yours = (list, n, cur) => { const shown = money(n, cur); list.push(shown); return shown; };
const pct = (r) => `${round2(r * 100)}%`;
const nice = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const homeCurrency = (country) => (country === 'CA' ? 'CAD' : 'USD');
const EPS = 1e-6;

const addTo = (totals, cur, n) => { totals[cur] = round2((totals[cur] || 0) + n); };

// Where to see the rows behind a figure. Transactions takes a search, a
// category, one month and a currency; a month is added only when every row sits
// in it, because a year's donations spread over March and November can't be
// named by either.
function linkFor(rows, { category = null, q = null } = {}) {
  if (!rows.length) return null;
  const params = {};
  if (q) params.q = q;
  if (category) params.category = category;
  const months = new Set(rows.map((r) => r.date.slice(0, 7)));
  if (months.size === 1) params.month = [...months][0];
  const curs = new Set(rows.map((r) => r.currency));
  if (curs.size === 1) params.currency = [...curs][0];
  return { page: 'Transactions', params };
}

// Plaid's detailed category is prefixed with its primary ("MEDICAL_DENTAL_CARE");
// some feeds and the demo carry the bare suffix. Both are accepted, and the
// primary must match too, so a charge someone has recategorised away from
// MEDICAL stops counting as medical — their correction wins.
const detailIs = (primary, suffix) =>
  `(t.category = '${primary}' AND (t.category_detail = '${primary}_${suffix}' OR t.category_detail = '${suffix}'))`;

// `where` is SQL written in this file; anything that came from a person goes
// in `params`, bound to its ? placeholders.
function txRows(from, to, where, params = []) {
  return db.prepare(`
    SELECT t.id, t.date, t.name, COALESCE(t.merchant, t.name) AS payee, t.amount, t.currency,
           t.category, t.category_detail, t.account_id
    FROM transactions t
    JOIN accounts a ON a.id = t.account_id
    WHERE t.pending = 0 AND t.excluded = 0 AND a.include_in_net_worth != 0 AND t.date >= ? AND t.date <= ? AND (${where})
    ORDER BY t.date`).all(from, to, ...params);
}

// Rows grouped by who they went to (or came from), per currency, each with its
// own link — "SickKids Foundation, C$100, 1 gift" is a receipt to go and find.
function byPayee(rows, sign = 1, category = null) {
  const groups = new Map();
  for (const r of rows) {
    const k = `${r.payee}|${r.currency}`;
    if (!groups.has(k)) groups.set(k, { payee: r.payee, currency: r.currency, total: 0, count: 0, rows: [] });
    const g = groups.get(k);
    g.total = round2(g.total + sign * r.amount);
    g.count++;
    g.rows.push(r);
  }
  return [...groups.values()]
    .map((g) => ({
      payee: g.payee, currency: g.currency, total: g.total, count: g.count,
      first: g.rows[0].date, last: g.rows[g.rows.length - 1].date,
      link: linkFor(g.rows, { q: g.payee, category: category || g.rows[0].category }),
    }))
    .sort((a, b) => b.total - a.total);
}

const totalsOf = (groups) => {
  const t = {};
  for (const g of groups) addTo(t, g.currency, g.total);
  return t;
};

// ---------- income ----------

const KIND_LABEL = {
  employment: 'Employment income', selfEmployment: 'Self-employment and contract income',
  interest: 'Interest', dividends: 'Dividends and fund distributions',
};

function slipFor(country, kind, currency, securityType = null) {
  const home = currency === homeCurrency(country);
  if (country === 'CA') {
    if (kind === 'employment') return home ? 'T4' : 'W-2 from a US employer — foreign income';
    if (kind === 'selfEmployment') return home ? 'T4A, or no slip at all' : 'Foreign income — no T-slip';
    if (kind === 'interest') return home ? 'T5' : 'Foreign income — no T-slip';
    if (!home) return 'Foreign income — no T-slip';
    if (securityType === 'etf' || securityType === 'mutual fund') return 'T3';
    if (securityType === 'equity') return 'T5';
    return 'T5 or T3';
  }
  if (kind === 'employment') return home ? 'W-2' : 'T4 from a Canadian employer — foreign income';
  if (kind === 'selfEmployment') return home ? '1099-NEC or 1099-K' : 'Foreign income — no 1099';
  if (kind === 'interest') return home ? '1099-INT' : 'Foreign income — no 1099';
  return home ? '1099-DIV' : 'Foreign income — no 1099';
}

const DIVIDEND_SUBTYPE = /dividend|capital gain|distribution/i;

function incomeSeen(country, from, to, accounts) {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const groups = new Map();
  const add = (kind, payee, currency, amount, row, extra = {}) => {
    const k = `${kind}|${payee}|${currency}`;
    if (!groups.has(k)) {
      groups.set(k, {
        kind, label: KIND_LABEL[kind], payee, q: extra.q || payee, currency, total: 0, count: 0, rows: [],
        slip: slipFor(country, kind, currency, extra.securityType), source: extra.source || 'bank', account: extra.account || null,
      });
    }
    const g = groups.get(k);
    g.total = round2(g.total + amount);
    g.count++;
    g.rows.push(row);
  };

  // Bank-side income. Investment accounts are read from their own feed below,
  // so the same dividend is never counted from both. What counts as income is
  // the classifier's call (analytics.js), not the bank's label: a card
  // autopay's credit leg or a transfer the bank filed under INCOME is not pay.
  const bank = txRows(from, to, incomeFilter('t'));
  for (const r of bank) {
    const a = byId.get(r.account_id);
    if (!a || a.shelter || a.type === 'investment') continue;
    const k = incomeKind(r.category_detail);
    const kind = k === 'salary' ? 'employment'
      : k === 'contractor' ? 'selfEmployment'
        : r.category_detail === 'INCOME_INTEREST_EARNED' ? 'interest'
          : r.category_detail === 'INCOME_DIVIDENDS' ? 'dividends' : null;
    if (!kind) continue;
    // Pay is named by who paid it. Interest is named by the account it was
    // paid on — "Interest earned" is every bank's word for it and says nothing.
    if (kind === 'interest' || kind === 'dividends') add(kind, a.name, r.currency, -r.amount, r, { q: r.payee, account: null });
    else add(kind, r.payee, r.currency, -r.amount, r);
  }

  // Interest and dividends inside taxable investment accounts: the rows flows.js
  // filed as income, which already leaves out the buy side of a DRIP and catches
  // a stock plan's dividend booked as a transfer. Which slip each one needs is
  // read from the subtype, then the description. Plaid credits cash with a
  // negative amount, so income is the negation.
  ensureInvestmentFlows();
  const inv = db.prepare(`
    SELECT it.id, it.date, it.account_id, it.subtype, it.amount, it.currency, it.name,
           s.ticker, s.name AS security_name, s.type AS security_type
    FROM investment_transactions it LEFT JOIN securities s ON s.id = it.security_id
    WHERE it.date >= ? AND it.date <= ? AND it.flow = 'income'
    ORDER BY it.date`).all(from, to);
  for (const r of inv) {
    const a = byId.get(r.account_id);
    if (!a || a.shelter) continue;
    const sub = (r.subtype || '').toLowerCase();
    const name = r.name || '';
    const kind = sub === 'interest' ? 'interest' : DIVIDEND_SUBTYPE.test(sub) ? 'dividends'
      : /\binterest\b/i.test(name) ? 'interest' : /dividend/i.test(name) ? 'dividends' : null;
    if (!kind) continue;
    // A payout booked on the cash line names its security only in the description.
    const onCash = r.security_type === 'cash' || /^CUR:/i.test(r.ticker || '');
    const cleanDivName = (s) => String(s || '').replace(/^(?:cash\s+)?dividend(?:\s+received)?(?:\s+from)?\s+/i, '').trim() || s;
    const payee = kind === 'interest' ? `${a.name} interest`
      : ((onCash ? null : r.ticker || r.security_name) || cleanDivName(r.name) || 'Unnamed security');
    add(kind, payee, r.currency, -(r.amount || 0), { ...r, payee }, { source: 'investment', account: a.name, securityType: r.security_type });
  }

  const list = [...groups.values()].map((g) => ({
    kind: g.kind, label: g.label, payee: g.payee, currency: g.currency, total: g.total, count: g.count,
    slip: g.slip, account: g.account, source: g.source,
    // Investment-feed rows aren't on the Transactions page, so they get no link
    // rather than one that opens an empty list.
    link: g.source === 'bank' ? linkFor(g.rows, { q: g.q, category: 'INCOME' }) : null,
  })).sort((a, b) => Object.keys(KIND_LABEL).indexOf(a.kind) - Object.keys(KIND_LABEL).indexOf(b.kind) || b.total - a.total);

  const totals = {};
  for (const g of list) {
    totals[g.kind] = totals[g.kind] || {};
    addTo(totals[g.kind], g.currency, g.total);
  }

  const slipWord = country === 'CA' ? 'T4' : 'W-2';
  const notes = [];
  if (list.some((g) => g.kind === 'employment')) {
    notes.push(`Pay arrives net of tax, pension and benefit deductions, so what landed in the bank is smaller than what you earned. Your ${slipWord} is the real number — use it, not this.`);
  }
  if (list.some((g) => g.kind === 'interest' || g.kind === 'dividends')) {
    notes.push(country === 'CA'
      ? 'Institutions only send a T5 for $50 or more of interest, but smaller amounts still have to be reported. Fund distributions often include capital gains and return of capital, which the T3 splits out.'
      : 'Payers only send a 1099-INT or 1099-DIV for $10 or more, but smaller amounts still have to be reported. The 1099-DIV also says which dividends are qualified, which a bank feed can’t.');
  }
  return { groups: list, totals, notes };
}

// ---------- capital gains ----------

const qtyOf = (r) => Math.abs(Number(r.quantity) || 0);
// Price × quantity plus fees on the way in, minus fees on the way out: what the
// CRA calls outlays and expenses, and what the IRS adds to basis. Falls back to
// the cash amount when a feed carries no price.
const buyCost = (r) => (r.price != null && r.price > 0 ? qtyOf(r) * r.price + (r.fees || 0) : r.amount != null && Math.abs(r.amount) > 0 ? Math.abs(r.amount) : null);
const sellProceeds = (r) => (r.price != null && r.price > 0 ? qtyOf(r) * r.price - (r.fees || 0) : r.amount != null && Math.abs(r.amount) > 0 ? Math.abs(r.amount) : null);
// Unit movements, signed: buys add, sells take away, transfers carry their own sign.
const signedQty = (r) => (r.type === 'buy' ? qtyOf(r) : r.type === 'sell' ? -qtyOf(r) : Number(r.quantity) || 0);

// "SHOP|CAD": one pool per normalized ticker (stripping .TO/.NE/.V) per currency.
const normSym = (ticker, securityId) => symbolOf(ticker) || String(securityId).toUpperCase();
const poolKey = (ticker, securityId, currency) => `${normSym(ticker, securityId)}|${(currency || 'USD').toUpperCase()}`;

function anniversary(date) {
  const [y, m, d] = date.split('-');
  // A lot bought on February 29 turns one on February 28 of a common year.
  const day = m === '02' && d === '29' ? '28' : d;
  return `${Number(y) + 1}-${m}-${day}`;
}

/**
 * Every trade FinStore can see, with each account's opening position — the
 * shares held before the feed begins, worked out as what the account holds now
 * less everything the feed shows it gaining. Those shares have no visible cost,
 * so anything sold out of them is reported as cost unknown instead of costed
 * from the trades that happen to be visible.
 */
function tradeLedger(accounts) {
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const rows = db.prepare(`
    SELECT it.id, it.account_id, it.security_id, it.date, it.type, it.subtype, it.quantity, it.price,
           it.amount, it.fees, it.name, it.currency,
           s.ticker, s.name AS security_name, s.type AS security_type, s.currency AS security_currency
    FROM investment_transactions it LEFT JOIN securities s ON s.id = it.security_id
    WHERE it.security_id IS NOT NULL AND it.quantity IS NOT NULL AND it.quantity != 0
      AND it.type IN ('buy', 'sell', 'transfer') AND COALESCE(s.type, '') != 'cash'
    ORDER BY it.date, CASE it.type WHEN 'buy' THEN 0 WHEN 'transfer' THEN 1 ELSE 2 END, it.id`).all()
    .filter((r) => byId.has(r.account_id))
    // The same security can carry different ids at different institutions, so
    // pools are keyed on the ticker — and the CRA's average cost pools across
    // brokers. But a ticker alone is not one security: the same symbol trades in
    // Toronto and New York, and pooling a US$ cost with a C$ cost averages two
    // currencies into a number that is neither. The key carries the currency.
    .map((r) => {
      const tradeCurrency = r.currency || r.security_currency || 'USD';
      return {
        ...r,
        currency: tradeCurrency,
        key: poolKey(r.ticker, r.security_id, tradeCurrency),
        sym: normSym(r.ticker, r.security_id),
        account: byId.get(r.account_id),
      };
    });

  const holdings = db.prepare(`
    SELECT h.account_id, h.security_id, h.quantity, h.currency, s.ticker, s.currency AS security_currency FROM holdings h
    LEFT JOIN securities s ON s.id = h.security_id`).all();
  const held = new Map();
  for (const h of holdings) {
    const k = `${h.account_id}|${poolKey(h.ticker, h.security_id, h.currency || h.security_currency)}`;
    held.set(k, (held.get(k) || 0) + (h.quantity || 0));
  }
  const net = new Map();
  for (const r of rows) {
    const k = `${r.account_id}|${r.key}`;
    net.set(k, (net.get(k) || 0) + signedQty(r));
  }
  const opening = new Map();
  for (const k of new Set([...net.keys(), ...held.keys()])) {
    const o = (held.get(k) || 0) - (net.get(k) || 0);
    if (Math.abs(o) > EPS) opening.set(k, o);
  }
  return { rows, opening, byId };
}

// Units of a security held across EVERY account (sheltered ones too) at the end
// of a day — what the superficial-loss and wash-sale rules ask about. Matched on
// the ticker in any currency: the same shares listed in Toronto and New York are
// identical property, and these flags only ever say "possible".
function positionAt(ledger, sym, date) {
  let q = 0;
  for (const [k, o] of ledger.opening) if (k.split('|')[1] === sym && o > 0) q += o;
  for (const r of ledger.rows) if (r.sym === sym && r.date <= date) q += signedQty(r);
  return q;
}

// Buys of the same security in the 30 days either side of a sale, in any account.
// A repurchase inside a TFSA, RRSP or IRA counts — and is the worst case, because
// the denied loss can't be added to the cost of shares inside a sheltered account
// and is lost outright rather than deferred.
function repurchases(ledger, sell) {
  const lo = addDays(sell.date, -30);
  const hi = addDays(sell.date, 30);
  return ledger.rows.filter((r) => r.sym === sell.sym && r.id !== sell.id && r.date >= lo && r.date <= hi
    && (r.type === 'buy' || (r.type === 'transfer' && Number(r.quantity) > 0)));
}

function lossFlag(country, ledger, sell, pairedIn = null) {
  const buys = repurchases(ledger, sell).filter((r) => !(pairedIn && pairedIn.has(r.id)));
  if (!buys.length) return null;
  // For US wash sales, a buy and complete sale of the same shares on the same
  // day with zero remaining position is not a replacement purchase.
  const after = buys.filter((b) => (country === 'US' ? b.date > sell.date : b.date >= sell.date));
  // A buy shortly BEFORE the sale may simply be the shares that were sold. It
  // only replaces them if something is still held afterwards — at the end of the
  // 30 days for the CRA's test, straight after the sale for the IRS's.
  const stillHeld = country === 'CA'
    ? positionAt(ledger, sell.sym, addDays(sell.date, 30)) > EPS
    : positionAt(ledger, sell.sym, sell.date) > EPS;
  const relevant = country === 'CA' ? (stillHeld ? buys : []) : (stillHeld ? buys : after);
  if (!relevant.length) return null;
  const sheltered = relevant.filter((b) => b.account.shelter);
  const dates = [...new Set(relevant.map((b) => b.date))];
  const said = dates.map(nice).join(', ');
  const where = sheltered.length
    ? ` Some of it went into ${[...new Set(sheltered.map((b) => b.account.name))].join(', ')} — a sheltered account, where a denied loss is lost for good rather than added to the cost of the new shares.`
    : '';
  if (country === 'CA') {
    return {
      kind: 'superficial', dates,
      text: `Possible superficial loss: the same security was bought on ${said}, within 30 days of this sale${stillHeld ? ', and was still held 30 days after it' : ''}. If so, the CRA denies the loss and adds it to the cost of the shares bought back — which would also change the ACB of later sales. Purchases by your spouse or a company you control count too, and FinStore can’t see those.${where}`,
    };
  }
  return {
    kind: 'wash', dates,
    text: `Possible wash sale: the same security was bought on ${said}, within 30 days of this sale. If so, the loss is disallowed and added to the basis of the replacement shares, whose holding period then includes the old ones. Your 1099-B may already report it.${where}`,
  };
}

/**
 * Canada: the adjusted cost base, by the average-cost method, pooled across all
 * of a person's non-registered accounts holding the same security — the CRA
 * treats identical properties as one pool wherever they sit. Registered accounts
 * are outside the pool entirely.
 */
function acbGains(ledger, year, from, to) {
  const securities = new Map();
  const taxable = ledger.rows.filter((r) => !r.account.shelter);
  const keys = [...new Set(taxable.map((r) => r.key))];

  for (const key of keys) {
    const rows = taxable.filter((r) => r.key === key);
    const pool = { qty: 0, cost: 0, unknown: false };
    const events = [];
    const sells = [];
    // Shares from before the feed begins, in any taxable account: their cost is
    // invisible, and averaging them in makes the whole pool's ACB unknown until
    // it has been sold down to nothing.
    // Every non-registered account counts here, including one that holds the
    // security without a single visible trade — the pool spans them all.
    let before = 0;
    for (const [k, o] of ledger.opening) {
      const cut = k.indexOf('|');
      const acct = ledger.byId.get(Number(k.slice(0, cut)));
      if (k.slice(cut + 1) === key && o > 0 && acct && !acct.shelter) before += o;
    }
    if (before > EPS) { pool.qty = before; pool.unknown = true; }

    // A transfer out of one non-registered account and into another is the same
    // shares changing broker: no disposition, and no change to the pool. Paired
    // off before the walk. An in-kind transfer takes days, so the legs pair
    // within TRANSFER_DAYS, nearest first, not only on the same date.
    const paired = new Set();
    for (const t of rows.filter((r) => r.type === 'transfer' && Number(r.quantity) < 0)) {
      const twin = rows.filter((o) => o.type === 'transfer' && !paired.has(o.id)
        && Math.abs(daysBetween(o.date, t.date)) <= TRANSFER_DAYS
        && o.account_id !== t.account_id && Math.abs(Number(o.quantity) + Number(t.quantity)) < EPS)
        .sort((a, b) => Math.abs(daysBetween(a.date, t.date)) - Math.abs(daysBetween(b.date, t.date)))[0];
      if (twin) { paired.add(t.id); paired.add(twin.id); }
    }

    for (const r of rows) {
      if (paired.has(r.id)) continue;
      const q = qtyOf(r);
      const inYear = r.date >= from && r.date <= to;
      if (r.type === 'buy') {
        const c = buyCost(r);
        if (c == null) pool.unknown = true;
        pool.qty += q;
        pool.cost += c || 0;
        events.push({ date: r.date, kind: 'buy', account: r.account.name, quantity: q, amount: c == null ? null : round2(c) });
      } else if (r.type === 'transfer' && Number(r.quantity) > 0) {
        // Shares arriving from outside the pool bring a cost FinStore can't see.
        pool.qty += q;
        pool.unknown = true;
        events.push({ date: r.date, kind: 'transfer in', account: r.account.name, quantity: q, amount: null });
      } else {
        const acb = pool.qty > EPS ? pool.cost / pool.qty : 0;
        const short = q > pool.qty + EPS;
        const unknown = pool.unknown || short;
        if (r.type === 'sell') {
          const proceeds = sellProceeds(r);
          if (inYear) {
            const cost = unknown || proceeds == null ? null : round2(acb * q);
            sells.push({
              id: r.id, key, date: r.date, account: r.account.name, quantity: q, currency: r.currency,
              proceeds: proceeds == null ? null : round2(proceeds), cost,
              gain: cost == null ? null : round2(proceeds - cost),
              unknownReason: proceeds == null ? 'The sale has no price or amount in the feed.'
                : short ? 'More units were sold than FinStore can see being bought, so part of the cost is missing.'
                  : unknown ? 'Some of these units were held before FinStore’s history begins, or arrived by transfer, so the average cost can’t be worked out.'
                    : null,
              _row: r,
            });
          }
          events.push({ date: r.date, kind: 'sell', account: r.account.name, quantity: q, amount: proceeds == null ? null : round2(proceeds) });
        } else {
          events.push({ date: r.date, kind: 'transfer out', account: r.account.name, quantity: q, amount: null });
        }
        pool.cost -= acb * Math.min(q, pool.qty);
        pool.qty -= q;
        if (pool.qty <= EPS) { pool.qty = 0; pool.cost = 0; pool.unknown = false; }
      }
      const last = events[events.length - 1];
      last.unitsAfter = round2(pool.qty * 10000) / 10000;
      last.acbAfter = pool.unknown ? null : round2(pool.cost);
      last.acbPerUnit = pool.unknown || pool.qty <= EPS ? null : round2((pool.cost / pool.qty) * 10000) / 10000;
    }

    if (!sells.length) continue;
    const first = rows[0];
    securities.set(key, {
      key, ticker: first.ticker || null, name: first.security_name || first.name || key,
      currency: first.currency,
      accounts: [...new Set(rows.map((r) => r.account.name))],
      events, sells,
    });
  }
  return [...securities.values()];
}

/**
 * US: first in, first out, per account — the IRS default when no lots are
 * named, and what a broker's 1099-B assumes unless told otherwise. Each lot keeps
 * its own date, so a single sale can be part long-term and part short-term.
 */
function fifoGains(ledger, year, from, to) {
  const securities = new Map();
  const taxable = ledger.rows.filter((r) => !r.account.shelter);
  const groups = new Map();
  for (const r of taxable) {
    const k = `${r.account_id}|${r.key}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  // Shares moved between two taxable accounts of your own keep their cost and
  // their purchase dates: the lots the transfer out took from one account are
  // the lots the transfer in brings to the other. Legs pair within
  // TRANSFER_DAYS, as in the Canadian pool above, and an account is walked
  // after the one its shares came from.
  const pairOf = new Map(); // transfer-in row id → transfer-out row
  const usedIn = new Set();
  for (const t of taxable.filter((r) => r.type === 'transfer' && Number(r.quantity) < 0)) {
    const twin = taxable.filter((x) => x.type === 'transfer' && Number(x.quantity) > 0 && !usedIn.has(x.id)
      && x.key === t.key && x.account_id !== t.account_id
      && Math.abs(daysBetween(x.date, t.date)) <= TRANSFER_DAYS
      && Math.abs(Number(x.quantity) + Number(t.quantity)) < EPS)
      .sort((a, b) => Math.abs(daysBetween(a.date, t.date)) - Math.abs(daysBetween(b.date, t.date)))[0];
    if (twin) { usedIn.add(twin.id); pairOf.set(twin.id, t); }
  }
  const carried = new Map(); // transfer-out row id → the lots it took
  const ordered = [];
  const pending = [...groups];
  while (pending.length) {
    const ready = pending.findIndex(([, rows]) => rows.every((r) => !pairOf.has(r.id)
      || ordered.some(([k2]) => k2 === `${pairOf.get(r.id).account_id}|${pairOf.get(r.id).key}`)));
    ordered.push(...pending.splice(ready < 0 ? 0 : ready, 1));
  }
  for (const [k, rows] of ordered) {
    const key = rows[0].key;
    const lots = [];
    const o = ledger.opening.get(k) || 0;
    if (o > EPS) lots.push({ date: null, qty: o, unit: null });
    const events = [];
    const sells = [];
    for (const r of rows) {
      const q = qtyOf(r);
      if (r.type === 'buy') {
        const c = buyCost(r);
        lots.push({ date: r.date, qty: q, unit: c == null ? null : c / q });
        events.push({ date: r.date, kind: 'buy', account: r.account.name, quantity: q, amount: c == null ? null : round2(c) });
        continue;
      }
      if (r.type === 'transfer' && Number(r.quantity) > 0) {
        const from = pairOf.has(r.id) ? carried.get(pairOf.get(r.id).id) : null;
        if (from) lots.push(...from.map((p) => ({ ...p })));
        else lots.push({ date: null, qty: q, unit: null });
        // Keep FIFO chronological order after an in-kind transfer brings older
        // lots into this account; unknown-date opening lots stay first.
        lots.sort((a, b) => (a.date == null ? -1 : b.date == null ? 1 : a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
        events.push({ date: r.date, kind: 'transfer in', account: r.account.name, quantity: q, amount: null });
        continue;
      }
      // Consume lots from the front.
      let left = q;
      const pieces = [];
      while (left > EPS && lots.length) {
        const lot = lots[0];
        const take = Math.min(lot.qty, left);
        pieces.push({ date: lot.date, qty: take, unit: lot.unit });
        lot.qty -= take;
        left -= take;
        if (lot.qty <= EPS) lots.shift();
      }
      if (left > EPS) pieces.push({ date: null, qty: left, unit: null });
      if (r.type !== 'sell') {
        carried.set(r.id, pieces);
        events.push({ date: r.date, kind: 'transfer out', account: r.account.name, quantity: q, amount: null });
        continue;
      }
      const proceeds = sellProceeds(r);
      events.push({ date: r.date, kind: 'sell', account: r.account.name, quantity: q, amount: proceeds == null ? null : round2(proceeds) });
      if (r.date < from || r.date > to) continue;
      const known = proceeds != null && pieces.every((p) => p.unit != null && p.date);
      let cost = null; let shortGain = null; let longGain = null; let term = null;
      if (known) {
        cost = 0; shortGain = 0; longGain = 0;
        for (const p of pieces) {
          const pc = p.unit * p.qty;
          const pp = proceeds * (p.qty / q);
          cost += pc;
          // Long-term means held MORE than a year: the clock starts the day after
          // the purchase, so a sale on the anniversary itself is still short-term.
          if (r.date > anniversary(p.date)) longGain += pp - pc; else shortGain += pp - pc;
        }
        const hasLong = pieces.some((p) => r.date > anniversary(p.date));
        const hasShort = pieces.some((p) => r.date <= anniversary(p.date));
        term = hasLong && hasShort ? 'mixed' : hasLong ? 'long' : 'short';
      }
      sells.push({
        id: r.id, key, date: r.date, account: r.account.name, quantity: q, currency: r.currency,
        proceeds: proceeds == null ? null : round2(proceeds),
        cost: cost == null ? null : round2(cost),
        gain: cost == null ? null : round2(proceeds - cost),
        shortTerm: shortGain == null ? null : round2(shortGain),
        longTerm: longGain == null ? null : round2(longGain),
        term,
        lots: pieces.map((p) => ({ acquired: p.date, quantity: round2(p.qty * 10000) / 10000, cost: p.unit == null ? null : round2(p.unit * p.qty) })),
        unknownReason: proceeds == null ? 'The sale has no price or amount in the feed.'
          : known ? null : 'Some of these shares were bought before FinStore’s history begins, or arrived by transfer, so their cost isn’t known.',
        _row: r,
      });
    }
    if (!sells.length) continue;
    const s = securities.get(key) || {
      key, ticker: rows[0].ticker || null, name: rows[0].security_name || rows[0].name || key,
      currency: rows[0].currency, accounts: [], events: [], sells: [],
    };
    s.accounts = [...new Set([...s.accounts, rows[0].account.name])];
    s.events.push(...events);
    s.sells.push(...sells);
    securities.set(key, s);
  }
  for (const s of securities.values()) {
    s.events.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    s.sells.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  }
  return [...securities.values()];
}

function gainsSeen(country, year, from, to, accounts, figures) {
  const ledger = tradeLedger(accounts);
  const securities = country === 'CA' ? acbGains(ledger, year, from, to) : fifoGains(ledger, year, from, to);
  const rate = figures.values.inclusionRate ?? null;
  const totals = {};
  const excluded = [];
  for (const s of securities) {
    for (const sell of s.sells) {
      const row = sell._row;
      delete sell._row;
      sell.flag = sell.gain != null && sell.gain < 0 ? lossFlag(country, ledger, row) : null;
      const t = totals[sell.currency] = totals[sell.currency] || {
        proceeds: 0, cost: 0, gain: 0, sales: 0, excluded: 0, flaggedLosses: 0,
        ...(country === 'US' ? { shortTerm: 0, longTerm: 0 } : {}),
      };
      if (sell.gain == null) {
        t.excluded++;
        excluded.push({ security: s.ticker || s.name, date: sell.date, account: sell.account, reason: sell.unknownReason });
        continue;
      }
      t.sales++;
      t.proceeds = round2(t.proceeds + sell.proceeds);
      t.cost = round2(t.cost + sell.cost);
      t.gain = round2(t.gain + sell.gain);
      if (country === 'US') {
        t.shortTerm = round2(t.shortTerm + sell.shortTerm);
        t.longTerm = round2(t.longTerm + sell.longTerm);
      }
      if (sell.flag) t.flaggedLosses = round2(t.flaggedLosses + sell.gain);
    }
    const known = s.sells.filter((x) => x.gain != null);
    s.gain = known.length ? round2(known.reduce((a, x) => a + x.gain, 0)) : null;
  }
  // Pools are keyed "TICKER|CURRENCY" inside; what goes out is the ticker, with
  // the currency added only where one ticker has a pool in each.
  const pools = new Map();
  for (const s of securities) { const sym = s.key.split('|')[0]; pools.set(sym, (pools.get(sym) || 0) + 1); }
  for (const s of securities) {
    const [sym, cur] = s.key.split('|');
    const label = s.ticker ? s.ticker.toUpperCase() : sym;
    s.key = pools.get(sym) > 1 ? `${label} (${cur})` : label;
    for (const sell of s.sells) sell.key = s.key;
  }
  for (const t of Object.values(totals)) {
    if (country === 'CA') t.taxable = rate == null ? null : round2(t.gain * rate);
  }

  const home = homeCurrency(country);
  const notes = [];
  if (country === 'CA') {
    notes.push('Adjusted cost base by the average-cost method, pooled across every non-registered account holding the same security — the way the CRA requires. Sales inside a TFSA, RRSP, FHSA or RESP aren’t reported and aren’t here.');
    notes.push(rate == null
      ? 'FinStore doesn’t have an inclusion rate for this year, so the taxable part isn’t shown. Enter the current figure below to see it.'
      : `${pct(rate)} of a net gain is taxable for ${year}. Losses offset gains, and a net loss can be carried back three years or forward indefinitely.`);
    if (securities.some((s) => s.currency !== home)) {
      notes.push('Gains on securities priced in US dollars are shown in US dollars. The CRA wants every purchase and sale converted at the exchange rate on its own date, so the gain in Canadian dollars can differ — currency moves alone can create one.');
    }
  } else {
    notes.push('First in, first out, per account — the IRS default when you haven’t named specific lots, and what your broker assumes unless told otherwise. Sales inside an IRA, 401(k) or HSA aren’t reported and aren’t here.');
    notes.push('Long-term means held more than a year. Short-term gains are taxed as ordinary income; long-term gains at lower rates.');
    if (securities.some((s) => s.currency !== home)) {
      notes.push('Sales of securities priced in Canadian dollars are shown in Canadian dollars. The IRS wants cost and proceeds each converted at the rate on their own dates.');
    }
  }
  if (excluded.length) {
    notes.push(`${excluded.length} sale${excluded.length > 1 ? 's are' : ' is'} left out of the totals because the cost isn’t known. FinStore won’t guess one — your broker’s ${country === 'CA' ? 'records' : '1099-B'} or your own will have it.`);
  }
  return { method: country === 'CA' ? 'acb' : 'fifo', inclusionRate: country === 'CA' ? rate : undefined, securities, totals, excluded, notes };
}

// ---------- deductions and credits ----------

// A student loan payment: the bank says so, or it is a loan payment whose
// payee reads "student", or one the person has named as their lender's
// (quirks.js payee words for `studentLoan`: a servicer's name is theirs to add,
// not this file's to know). The words are bound as parameters, never written
// into the SQL: { where, params } for txRows.
const likePattern = (w) => `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
const studentLoanWhere = () => {
  const words = payeeHints('studentLoan');
  const clauses = words.map(() => ` OR t.name LIKE ? ESCAPE '\\' OR t.merchant LIKE ? ESCAPE '\\'`).join('');
  return {
    where: `(${detailIs('LOAN_PAYMENTS', 'STUDENT_LOAN_PAYMENT')} OR (t.category = 'LOAN_PAYMENTS' AND (t.name LIKE '%student%' OR t.merchant LIKE '%student%'${clauses})))`,
    params: words.flatMap((w) => [likePattern(w), likePattern(w)]),
  };
};
const studentLoanRows = (from, to) => {
  const { where, params } = studentLoanWhere();
  return txRows(from, to, where, params);
};
const BANK_CREDIT = /line of credit|\bLOC\b|\bline\b/i;
const MOVING = /\b(movers?|moving|u-?haul|two men and a truck|pods)\b/i;

// Contributions, as flows.js files them: a Roth conversion or a rollover is
// not a contribution and deducts nothing. Rows keep Plaid's sign (in negative).
function contributionsFor(accounts, pick, from, to, yearOf) {
  ensureInvestmentFlows();
  const stmt = db.prepare(`
    SELECT date, name, type, quantity, price, amount, flow FROM investment_transactions
    WHERE account_id = ? AND flow = 'contribution' AND date >= ? AND date <= ? ORDER BY date`);
  const rowsStmt = { all: (...args) => stmt.all(...args).map((r) => ({ date: r.date, name: r.name, amount: -moneyIn(r) })).filter((r) => r.amount < 0) };
  const historyStmt = db.prepare('SELECT COUNT(*) AS n FROM investment_transactions WHERE account_id = ?');
  return accounts.filter(pick).map((a) => {
    const blind = !historyStmt.get(a.id).n;
    const rows = blind ? [] : rowsStmt.all(a.id, from, to).filter((r) => yearOf(r, a));
    return {
      accountId: a.id, name: a.name, currency: a.currency, subtype: a.subtype,
      known: !blind, total: blind ? null : round2(rows.reduce((s, r) => s - r.amount, 0)), count: rows.length,
      payroll: round2(rows.filter((r) => /payroll|employer/i.test(r.name || '')).reduce((s, r) => s - r.amount, 0)),
    };
  });
}

const sumBy = (xs) => {
  const t = {};
  for (const x of xs) if (x.total != null) addTo(t, x.currency, x.total);
  return t;
};

function candidate(key, title, { groups = [], totals = null, status = 'seen', body = [], extra = {}, mine: own = [] } = {}) {
  return { key, title, status, totals: totals || totalsOf(groups), groups, body, mine: own, ...extra };
}

function canadaDeductions(year, from, to, accounts, figures, asOf) {
  const v = figures.values;
  const out = [];

  const gifts = byPayee(txRows(from, to, `${detailIs('GOVERNMENT_AND_NON_PROFIT', 'DONATIONS')} AND ${spendFilter('t')}`));
  if (gifts.length) {
    const low = v.donationLowRate == null
      ? 'the lowest federal rate on the first $200 (FinStore doesn’t have that figure for this year — check the current one)'
      : `${pct(v.donationLowRate)} on the first $200`;
    const high = v.donationHighRate == null ? 'a higher rate above it' : `${pct(v.donationHighRate)} above it`;
    const top = v.donationTopRate == null ? '' : ` (${pct(v.donationTopRate)} on the part of your income in the top bracket)`;
    const body = [
      `The federal credit has two tiers: ${low}, and ${high}${top}. Your province adds its own.`,
      'Only gifts to registered charities with an official receipt count. You can carry gifts forward up to five years, and spouses can pool their receipts on one return — usually better, since only one first $200 sits in the low tier.',
    ];
    if (gifts.some((g) => g.currency !== 'CAD')) {
      body.push('Gifts to US charities generally only count against US-source income, under the Canada–US tax treaty, and have to be converted to Canadian dollars.');
    }
    out.push(candidate('donations', 'Charitable donations', { groups: gifts, body }));
  }

  const medical = byPayee(txRows(from, to, `t.category = 'MEDICAL' AND ${spendFilter('t')}`));
  if (medical.length) {
    const fixed = v.medicalFixed == null ? 'a fixed amount FinStore doesn’t have for this year (check the current figure)' : money(v.medicalFixed, 'CAD');
    const share = v.medicalPct == null ? 'a share of your net income' : `${pct(v.medicalPct)} of your net income`;
    out.push(candidate('medical', 'Medical expenses', {
      groups: medical,
      body: [
        `Only the part above a threshold counts: the lesser of ${share} or ${fixed}. FinStore can’t see your net income — on a student income the percentage is usually the smaller of the two.`,
        'You can pick any 12-month period ending in the year, and claim for your spouse and dependent children too. Only what insurance didn’t pay back counts, and most over-the-counter purchases aren’t eligible — prescriptions, dental and vision usually are.',
      ],
    }));
  }

  const tuition = byPayee(txRows(from, to, `${detailIs('GENERAL_SERVICES', 'EDUCATION')} AND ${spendFilter('t')}`));
  if (tuition.length) {
    out.push(candidate('tuition', 'Tuition', {
      groups: tuition,
      body: [
        'Your T2202 is the real figure, not these payments: it covers fees for the courses you took in the calendar year, whichever year you paid them in. Many schools don’t mail it: look for it with the tax forms in your student account.',
        `Tuition you can’t use this year isn’t lost. You can transfer up to ${money(TUITION_TRANSFER_MAX, 'CAD')} of this year’s amount to a parent, grandparent or spouse, or carry it forward to a year when you earn more.`,
      ],
    }));
  }

  const loanRows = studentLoanRows(from, to);
  if (loanRows.length) {
    const groups = byPayee(loanRows);
    const looksBank = groups.filter((g) => BANK_CREDIT.test(g.payee));
    const body = [
      'Only the interest counts, and the bank feed shows one payment, not the split — your lender’s yearly statement has it. How much of this was interest?',
      'Only interest on government student loans qualifies: Canada Student Loans and your province’s student loans. The federal part has charged no interest since April 2023, so any interest is usually on the provincial part. Unused interest can be carried forward five years.',
    ];
    if (looksBank.length) {
      body.push(`${looksBank.map((g) => `“${g.payee}”`).join(', ')} looks like a bank’s student line of credit. Its interest doesn’t qualify, whatever the account is called.`);
    }
    out.push(candidate('studentLoan', 'Student loan interest', { groups, status: 'ask', body }));
  }

  const movingRows = txRows(from, to, `t.amount > 0 AND ${spendFilter('t')}`)
    .filter((r) => MOVING.test(r.payee) || MOVING.test(r.name));
  out.push(candidate('moving', 'Moving expenses', {
    groups: byPayee(movingRows),
    status: movingRows.length ? 'seen' : 'reminder',
    body: [
      `Moved at least ${MOVING_KM} km closer to a new school or job this year? The cost of the move can be deducted — for a full-time student only against taxable scholarship, bursary or research-grant income; for a job, against what that job pays.`,
      movingRows.length ? 'These charges look like a move. Keep the receipts; the distance is measured by the shortest normal route.' : 'FinStore didn’t spot anything that looks like a move. This is a reminder, not a finding.',
    ],
  }));

  // RRSP and FHSA, from the same contribution records registered.js reads, and
  // the same first-60-days rule.
  const rrspTo = rrspDeadline(year + 1);
  const rrsp = contributionsFor(accounts,
    (a) => a.type === 'investment' && bucketFor(a.subtype, a.name) === 'rrsp',
    `${year}-01-01`, rrspTo < asOf ? rrspTo : asOf, (r) => rrspYearOf(r, 'rrsp') === year);
  if (rrsp.length) {
    const body = [
      'The deduction is capped by your RRSP deduction limit, on your notice of assessment and on the RRSP contribution-room card. You don’t have to deduct it all this year — undeducted contributions carry forward, which can be worth it while your income is low.',
      `Contributions made in the first 60 days of ${year + 1}, up to the ${nice(rrspTo)} deadline, can count for ${year}; those made early in ${year} are counted for ${year - 1}.`,
    ];
    if (asOf < rrspTo) body.push(`The window for ${year} is still open until ${nice(rrspTo)}.`);
    if (rrsp.some((a) => !a.known)) body.push(`${rrsp.filter((a) => !a.known).map((a) => a.name).join(', ')} has no transaction history here, so its contributions aren’t known.`);
    out.push(candidate('rrsp', 'RRSP deduction', { totals: sumBy(rrsp), body, extra: { accounts: rrsp } }));
  }
  const fhsa = contributionsFor(accounts,
    (a) => a.type === 'investment' && bucketFor(a.subtype, a.name) === 'fhsa',
    `${year}-01-01`, to, () => true);
  if (fhsa.length) {
    out.push(candidate('fhsa', 'FHSA deduction', {
      totals: sumBy(fhsa), extra: { accounts: fhsa },
      body: [
        `FHSA contributions are deductible for ${year} only if made by December 31 — there is no 60-day window. Like the RRSP, you can hold the deduction back for a later year.`,
        'Your FHSA issuer sends a T4FHSA with the year’s contributions.',
      ],
    }));
  }

  const paid = byPayee(txRows(from, to, detailIs('GOVERNMENT_AND_NON_PROFIT', 'TAX_PAYMENT')));
  if (paid.length) {
    out.push(candidate('taxPaid', 'Tax payments', {
      groups: paid,
      body: [`If any of these were instalments toward ${year}, they go on line 47600 as tax already paid. A payment of an earlier year’s balance isn’t a credit for this one — CRA My Account lists which was which.`],
    }));
  }
  return { list: out };
}

function usDeductions(year, from, to, accounts, figures, asOf) {
  const v = figures.values;
  const out = [];
  const usd = (g) => g.currency === 'USD';

  const gifts = byPayee(txRows(from, to, `${detailIs('GOVERNMENT_AND_NON_PROFIT', 'DONATIONS')} AND ${spendFilter('t')}`));
  const medical = byPayee(txRows(from, to, `t.category = 'MEDICAL' AND ${spendFilter('t')}`));
  const salt = byPayee(txRows(from, to, `${detailIs('GOVERNMENT_AND_NON_PROFIT', 'TAX_PAYMENT')} AND ${spendFilter('t')}`));

  if (gifts.length) {
    const body = ['Deductible only if you itemise, and only gifts to qualifying US charities, with a written acknowledgement for any single gift of $250 or more.'];
    if (v.charityFloor != null) body.push(`From ${year}, only the part above ${pct(v.charityFloor)} of your AGI counts when itemising.`);
    if (v.charityNonItemizer != null) body.push(`From ${year}, up to ${money(v.charityNonItemizer, 'USD')} of cash gifts ($2,000 married filing jointly) can be deducted even if you take the standard deduction.`);
    if (gifts.some((g) => !usd(g))) body.push('Gifts to Canadian charities generally only count against Canadian-source income, under the Canada–US tax treaty.');
    out.push(candidate('donations', 'Charitable donations', { groups: gifts, body }));
  }
  if (medical.length) {
    const floor = v.medicalFloor == null ? 'a share of your AGI (check the current figure)' : `${pct(v.medicalFloor)} of your AGI`;
    out.push(candidate('medical', 'Medical expenses', {
      groups: medical,
      body: [`Only the part above ${floor} counts, and only if you itemise. FinStore can’t see your AGI, so it can’t say how much of this clears the bar. Anything reimbursed, or paid from an HSA, doesn’t count.`],
    }));
  }
  if (salt.length) {
    const cap = v.saltCap == null ? 'a cap (check the current figure)' : `${money(v.saltCap, 'USD')} (half that married filing separately)`;
    const body = [
      `State and local income (or sales) and property taxes, up to ${cap}. These rows are every tax payment FinStore saw — federal payments are in there too, and don’t count.`,
    ];
    if (v.saltPhaseoutFrom != null) body.push(`The cap shrinks for incomes above ${money(v.saltPhaseoutFrom, 'USD')}, but not below $10,000.`);
    out.push(candidate('salt', 'State and local taxes (SALT)', { groups: salt, body }));
  }

  // Itemising only helps if the total beats the standard deduction. FinStore can
  // bound the itemised total from above (every medical dollar counted, SALT at
  // its cap) and compare that — if even the ceiling is lower, the answer is clear.
  const sumUsd = (gs) => round2(Math.max(0, gs.filter(usd).reduce((s, g) => s + Math.max(0, g.total), 0)));
  const saltSeen = sumUsd(salt);
  const parts = {
    donations: sumUsd(gifts),
    medical: sumUsd(medical),
    salt: v.saltCap == null ? saltSeen : Math.min(saltSeen, v.saltCap),
  };
  const ceiling = round2(parts.donations + parts.medical + parts.salt);
  const standard = { single: v.standardSingle ?? null, joint: v.standardJoint ?? null, head: v.standardHead ?? null };
  const filing = getProfile().profile?.filingStatus;
  const stdKey = filing === 'married_joint' ? 'joint' : filing === 'head_of_household' ? 'head' : 'single';
  const stdLabel = stdKey === 'joint' ? 'married filing jointly' : stdKey === 'head' ? 'head of household' : 'a single filer';
  const stdAmount = standard[stdKey];
  const seenMine = [];
  const itemised = {
    parts, ceiling, standard,
    verdict: stdAmount == null ? null : ceiling < stdAmount ? 'standard' : 'compare',
    text: stdAmount == null
      ? `FinStore doesn’t have the ${year} standard deduction. Enter it below to compare.`
      : ceiling < stdAmount
        ? `Even counting every medical dollar, what FinStore saw comes to ${yours(seenMine, ceiling, 'USD')} — under the ${money(stdAmount, 'USD')} standard deduction for ${stdLabel}. The standard deduction is very likely the better choice.`
        : `What FinStore saw comes to as much as ${yours(seenMine, ceiling, 'USD')}, at or above the ${money(stdAmount, 'USD')} standard deduction for ${stdLabel}. Worth comparing properly — the medical part only counts above the AGI floor.`,
    mine: seenMine,
    note: [medical, gifts, salt].some((gs) => gs.some((g) => !usd(g))) ? 'Amounts in Canadian dollars aren’t in this comparison — convert them first.' : null,
  };

  const loanRows = studentLoanRows(from, to);
  if (loanRows.length) {
    const max = v.studentLoanInterestMax == null ? 'a yearly maximum' : `up to ${money(v.studentLoanInterestMax, 'USD')}`;
    out.push(candidate('studentLoan', 'Student loan interest', {
      groups: byPayee(loanRows), status: 'ask',
      body: [
        `Interest on a qualified student loan is deductible ${max} a year, without itemising, phasing out at higher incomes. The bank feed shows payments, not the interest inside them — your lender’s 1098-E has it if you paid $600 or more. How much was interest?`,
        'A Canadian lender won’t send a 1098-E; its yearly statement shows the interest instead.',
      ],
    }));
  }

  const tuition = byPayee(txRows(from, to, `${detailIs('GENERAL_SERVICES', 'EDUCATION')} AND ${spendFilter('t')}`));
  if (tuition.length) {
    out.push(candidate('education', 'Education credits', {
      groups: tuition,
      body: [
        'The American Opportunity credit (up to $2,500, first four years of undergraduate study) and the Lifetime Learning credit (up to $2,000, graduate study included) both start from the 1098-T.',
        'Universities outside the US usually don’t send a 1098-T. The credits can still apply if the school is eligible for US federal student aid — many Canadian universities are; look for it on the Federal School Code list — and you keep your own records of what you paid.',
      ],
    }));
  }

  // April 15, or the Monday after when it falls on a weekend.
  const iraTo = shiftForWeekend(`${year + 1}-04-15`);
  const end = iraTo < asOf ? iraTo : asOf;
  // Which tax year a contribution is for reads the account's institution's
  // words for it (quirks.js), exactly as the contribution-room card does.
  const forYear = (r, a) => usYearOf(r, taxYearPatterns(quirksFor(a.institution_id))) === year;
  const ira = contributionsFor(accounts, (a) => (a.subtype || '').toLowerCase() === 'ira', `${year}-01-01`, end, forYear);
  const roth = contributionsFor(accounts, (a) => (a.subtype || '').toLowerCase() === 'roth', `${year}-01-01`, end, forYear);
  // The limits for THIS tax year, published or entered (limits.js); null for a
  // year nobody has given FinStore figures for.
  const cfg = retirementConfig();
  const limits = retirementLimits(year);
  if (ira.length || roth.length) {
    const body = [];
    if (ira.length) body.push('Traditional IRA contributions may be deductible. If you or a spouse are covered by a workplace plan, the deduction phases out with income — FinStore can’t see either.');
    if (roth.length) body.push('Roth IRA contributions are never deductible. They’re listed because they share the same yearly limit and appear on the same Form 5498.');
    if (limits?.ira != null) body.push(`The ${year} limit is ${money(limits.ira, 'USD')} across traditional and Roth together (from the contribution-room card, where you can change it).`);
    body.push(`Contributions for ${year} can be made until ${nice(shiftForWeekend(iraTo))}; FinStore reads the “prior year” label brokers put on them.`);
    out.push(candidate('ira', 'IRA contributions', { totals: sumBy(ira), body, extra: { accounts: [...ira, ...roth.map((r) => ({ ...r, roth: true }))] } }));
  }
  const hsa = contributionsFor(accounts, (a) => (a.subtype || '').toLowerCase() === 'hsa', `${year}-01-01`, end, forYear);
  if (hsa.length) {
    const payroll = hsa.reduce((s, a) => s + (a.payroll || 0), 0);
    const body = ['Contributions you made yourself are deductible on Form 8889, without itemising.'];
    const own = [];
    if (payroll > 0) body.push(`${yours(own, payroll, 'USD')} of this looks like it came through payroll. That money was already left out of your W-2 wages (box 12, code W) — deducting it again would count it twice.`);
    const hsaLimit = cfg.hsaFamily ? limits.hsa_family : limits.hsa_self;
    if (hsaLimit != null) body.push(`The ${year} limit is ${money(hsaLimit, 'USD')} for ${cfg.hsaFamily ? 'family' : 'self-only'} coverage, including what your employer put in.`);
    out.push(candidate('hsa', 'HSA contributions', { totals: sumBy(hsa), body, mine: own, extra: { accounts: hsa } }));
  }

  return { list: out, itemised };
}

// ---------- foreign holdings ----------

// CAD per US dollar at the end of the tax year (or the latest rate kept
// before it) from the FX table — read, never fetched, so the tax page makes no
// network call of its own. Falls back to the single rate an older FinStore
// kept; with no rate at all the comparison falls back to the cautious
// direction and says so.
function cachedRate(year) {
  const found = rateOn('USD', 'CAD', `${year}-12-31`);
  const r = found?.rate ?? Number(getSetting('fx_usd_cad'));
  if (!(Number.isFinite(r) && r > 0)) return { rate: null, note: null };
  return {
    rate: r,
    // Nothing kept from before the year ended: a later rate stood in.
    note: found?.later ? `No USD/CAD rate from ${year} is kept, so the conversion uses the one from ${found.date}.` : null,
  };
}

function peakBalances(accounts, from, to, asOf = today()) {
  const inYear = db.prepare('SELECT MAX(balance) AS peak FROM balance_snapshots WHERE account_id = ? AND date >= ? AND date <= ?');
  const prior = db.prepare('SELECT balance FROM balance_snapshots WHERE account_id = ? AND date <= ? ORDER BY date DESC LIMIT 1');
  const anySnap = db.prepare('SELECT 1 FROM balance_snapshots WHERE account_id = ? LIMIT 1');
  const currentYear = asOf.slice(0, 4);
  const targetYear = to.slice(0, 4);
  return accounts.map((a) => {
    const p = inYear.get(a.id, from, to)?.peak;
    if (p != null) return { ...a, peak: p };
    const before = prior.get(a.id, to)?.balance;
    if (before != null) return { ...a, peak: before };
    // Only use live balance_current when viewing the current year (or later)
    // and no snapshots exist yet; never project today's balance back into a
    // prior year when the account didn't exist yet.
    const fallback = !anySnap.get(a.id) && targetYear >= currentYear ? a.balance_current : 0;
    return { ...a, peak: fallback };
  });
}

function foreignProperty(country, from, to, accounts, asOf = today()) {
  const { rate, note: rateNote } = cachedRate(Number(from.slice(0, 4)));
  const isCurrentYear = to.slice(0, 4) >= asOf.slice(0, 4);
  if (country === 'CA') {
    // US-dollar accounts that aren't retirement plans or HSAs, plus US-priced
    // shares sitting in Canadian non-registered accounts.
    const usdAccts = peakBalances(accounts.filter((a) => a.currency === 'USD' && !a.shelter
      && (a.type === 'depository' || a.type === 'investment')), from, to, asOf);
    const usdTotal = round2(usdAccts.reduce((s, a) => s + Math.max(0, a.peak || 0), 0));
    const cadTaxable = accounts.filter((a) => a.currency === 'CAD' && !a.shelter && a.type === 'investment' && !a.closed_at).map((a) => a.id);
    const usShareRows = cadTaxable.length ? db.prepare(`
      SELECT h.currency, COALESCE(SUM(h.value), 0) AS v FROM holdings h JOIN securities s ON s.id = h.security_id
      WHERE h.account_id IN (${cadTaxable.map(() => '?').join(',')}) AND (s.currency = 'USD' OR h.currency = 'USD')
        AND COALESCE(s.type, '') != 'cash'
      GROUP BY h.currency`).all(...cadTaxable) : [];
    const usSharesUsd = usShareRows.filter((r) => r.currency === 'USD').reduce((s, r) => s + r.v, 0);
    const usSharesCad = usShareRows.filter((r) => r.currency === 'CAD').reduce((s, r) => s + r.v, 0);
    const usSharesInUsd = round2(usSharesUsd + (rate ? usSharesCad / rate : usSharesCad / 1.25));
    const usd = round2(usdTotal + usSharesInUsd);
    const cad = rate ? round2((usdTotal + usSharesUsd) * rate + usSharesCad) : null;
    // No rate: count a US dollar as worth at least C$1.25 — on the low side of
    // where it has traded for a decade, so it understates rather than overstates
    // less often than any other single guess. Said out loud either way.
    const likely = (cad ?? ((usdTotal + usSharesUsd) * 1.25 + usSharesCad)) >= T1135_THRESHOLD_CAD;
    const own = [];
    const hasUsShares = usSharesUsd > 0 || usSharesCad > 0;
    return {
      usd, cad, rate, rateNote, likely, usShares: usSharesInUsd,
      text: `Your US-dollar accounts${hasUsShares ? ` and US-listed shares in Canadian non-registered accounts${isCurrentYear ? '' : ' (using current holdings)'}` : ''} peaked around ${yours(own, usd, 'USD')}${cad != null ? ` (≈ ${yours(own, cad, 'CAD')} at the latest rate FinStore has for the year)` : ''} this year. The T1135 is needed when the cost of foreign property is more than ${money(T1135_THRESHOLD_CAD, 'CAD')} at any time in the year — cost, not value, so this is a rough guide. Your US retirement accounts and HSA are left out; check whether yours count.`,
      mine: own,
    };
  }
  const cadAccts = peakBalances(accounts.filter((a) => a.currency === 'CAD' && (a.type === 'depository' || a.type === 'investment')), from, to, asOf);
  const cad = round2(cadAccts.reduce((s, a) => s + Math.max(0, a.peak || 0), 0));
  // No rate: treat a Canadian dollar as a US dollar. That overstates, which is
  // the safe direction for a filing requirement.
  const usd = rate ? round2(cad / rate) : cad;
  const own = [];
  return {
    cad, usd, rate, rateNote,
    fbar: usd > FBAR_THRESHOLD_USD,
    form8938: usd > FORM_8938.usEnd,
    text: `Your Canadian accounts peaked around ${yours(own, cad, 'CAD')} together this year${rate ? ` (≈ ${yours(own, usd, 'USD')})` : ''} — TFSAs, RRSPs and RESPs included, because the IRS counts them as foreign accounts. If you are a US taxpayer and they add up to more than ${money(FBAR_THRESHOLD_USD, 'USD')} at any point in the year, an FBAR is due. Form 8938 starts at ${money(FORM_8938.abroadEnd, 'USD')} at year end (${money(FORM_8938.abroadAny, 'USD')} at any time) for a single filer living abroad, and ${money(FORM_8938.usEnd, 'USD')} (${money(FORM_8938.usAny, 'USD')}) living in the US.`,
    mine: own,
  };
}

// ---------- the slip checklist ----------

function ticks() {
  try { return JSON.parse(getSetting('tax_checklist') || '{}'); } catch { return {}; }
}

export function setTick({ country, year, id, done }) {
  assertCountry(country);
  const y = Number(year);
  if (!Number.isInteger(y) || y < 2000 || y > 2100) throw badRequest('Year must be a four-digit year.');
  if (!id || typeof id !== 'string' || id.length > 40) throw badRequest('Which item?');
  const all = ticks();
  const k = `${country}-${y}`;
  const set = new Set(all[k] || []);
  if (done) set.add(id); else set.delete(id);
  all[k] = [...set];
  setSetting('tax_checklist', JSON.stringify(all));
  return all[k];
}

const SCHOLARSHIP = /scholarship|bursary|fellowship|award|grant/i;

function checklist(country, year, ctx) {
  const { income, gains, deductions, foreign, accounts, from, to } = ctx;
  const home = homeCurrency(country);
  const groups = income.groups;
  const of = (kind, home2) => groups.filter((g) => g.kind === kind && (home2 == null || (g.currency === home) === home2));
  const names = (gs) => [...new Set(gs.map((g) => g.payee))].slice(0, 4).join(', ');
  const has = (key) => deductions.list.find((d) => d.key === key && d.status !== 'reminder');
  const items = [];
  // `mine`: the person's own figures in `why`, as written there (see money).
  const add = (id, label, why, likely = true, own = []) => items.push({ id, label, why, likely, mine: own });
  const homeSales = Object.entries(gains.totals).some(([cur, t]) => cur === home && (t.sales + t.excluded) > 0);
  const awaySales = Object.entries(gains.totals).some(([cur, t]) => cur !== home && (t.sales + t.excluded) > 0);

  if (country === 'CA') {
    add('noa', 'Last year’s notice of assessment', 'It carries your RRSP deduction limit and any carry-forwards — unused tuition, donations, losses.');
    if (of('employment', true).length) add('t4', 'T4 from each employer', `Pay arrived from ${names(of('employment', true))}. Employers must send it by the end of February.`);
    const scholarship = txRows(from, to, incomeFilter('t'))
      .filter((r) => SCHOLARSHIP.test(r.name || '') || SCHOLARSHIP.test(r.payee || '')).length;
    if (of('selfEmployment', true).length || scholarship) {
      add('t4a', 'T4A', scholarship
        ? 'Scholarships, fellowships and bursaries come on a T4A. For a full-time student they are usually tax-free, but they still go on the return.'
        : 'Contract income may come on a T4A — or no slip at all, in which case your own records are the source.');
    }
    const t5 = groups.filter((g) => g.currency === home && (g.kind === 'interest' || (g.kind === 'dividends' && g.slip !== 'T3')));
    if (t5.length) add('t5', 'T5 for interest and dividends', `From ${names(t5)}. Only sent for $50 or more — smaller amounts still count.`);
    const t3 = groups.filter((g) => g.currency === home && g.slip === 'T3');
    if (t3.length) add('t3', 'T3 for fund distributions', `From ${names(t3)}. Usually arrives late, by the end of March.`);
    if (homeSales) add('t5008', 'T5008 or your broker’s gains report', 'You sold in a non-registered account. The T5008 often shows no cost, so the ACB here and your own records matter more than the slip.');
    if (groups.some((g) => g.currency !== home) || awaySales) {
      add('foreignSlips', 'US slips for foreign income (W-2, 1099s)', 'Income in US dollars goes on your Canadian return too, converted to Canadian dollars. US tax withheld may give you a foreign tax credit.');
    }
    if (has('tuition')) add('t2202', 'T2202 tuition slip', 'From your school, usually as a download from your student account rather than in the mail.');
    if (has('donations')) add('donationReceipts', 'Official donation receipts', 'One per registered charity, with its registration number.');
    if (has('medical')) add('medicalReceipts', 'Medical receipts', 'Keep the pharmacy, dental and vision receipts, and what insurance paid back.');
    if (has('studentLoan')) add('loanStatement', 'Student loan interest statement', 'From your federal and provincial student loan servicers — it shows the interest, which the bank feed can’t.');
    const rrsp = deductions.list.find((d) => d.key === 'rrsp');
    if (rrsp && Object.values(rrsp.totals).some((t) => t > 0)) add('rrspReceipts', 'RRSP contribution receipts', 'Usually two: one for March to December, one for the first 60 days of the next year.');
    if (accounts.some((a) => a.type === 'investment' && bucketFor(a.subtype, a.name) === 'fhsa')) add('t4fhsa', 'T4FHSA', 'From your FHSA issuer, with the year’s contributions.');
    add('t1135', 'T1135 foreign property form', foreign.text, foreign.likely, foreign.mine);
  } else {
    if (of('employment', true).length) add('w2', 'W-2 from each employer', `Pay arrived from ${names(of('employment', true))}. Due to you by January 31.`);
    if (of('selfEmployment', true).length) add('1099nec', '1099-NEC or 1099-K', 'For contract and freelance income. No form doesn’t mean nothing to report.');
    if (of('interest', true).length) add('1099int', '1099-INT', `From ${names(of('interest', true))}. Only sent for $10 or more.`);
    if (of('dividends', true).length) add('1099div', '1099-DIV', `From ${names(of('dividends', true))}. It says which dividends are qualified.`);
    if (homeSales) add('1099b', '1099-B', 'For the sales in taxable accounts. Check its cost basis and any wash-sale adjustment against the FIFO detail here.');
    if (groups.some((g) => g.currency !== home) || awaySales) {
      add('foreignSlips', 'Canadian slips for foreign income (T4, T5, T3)', 'Income in Canadian dollars goes on a US return too, converted to US dollars. Canadian tax paid may give you a foreign tax credit.');
    }
    if (has('education')) add('1098t', '1098-T, or your own tuition records', 'A university outside the US usually won’t send one; your fee statements do the same job.');
    if (has('studentLoan')) add('1098e', '1098-E', 'From your lender, if you paid $600 or more in interest.');
    const iraRow = deductions.list.find((d) => d.key === 'ira');
    if (iraRow) add('5498', 'Form 5498', 'Your IRA contributions for the year. It comes in May — after the filing deadline — so it’s a check rather than something to wait for.');
    if (deductions.list.find((d) => d.key === 'hsa')) add('5498sa', 'Form 5498-SA and W-2 box 12 (code W)', 'What went into your HSA, and how much of it came through payroll.');
    // Foreign-account reporting only for a US filer with money held in another
    // currency (profile.js `fbar`).
    if (ctx.showFbar) add('fbar', 'FBAR (FinCEN 114) — if you are a US taxpayer', foreign.text, foreign.fbar, foreign.mine);
    if (ctx.showFbar) add('8938', 'Form 8938 — if you are a US taxpayer', `For a single filer, foreign financial assets above ${money(FORM_8938.abroadEnd, 'USD')} at year end or ${money(FORM_8938.abroadAny, 'USD')} at any time if you live abroad — ${money(FORM_8938.usEnd, 'USD')} and ${money(FORM_8938.usAny, 'USD')} if you live in the US. Filed with the return, separately from the FBAR.`, foreign.form8938);
  }

  const done = new Set(ticks()[`${country}-${year}`] || []);
  const withDone = items.map((i) => ({ ...i, done: done.has(i.id) }));
  const counted = withDone.filter((i) => i.likely || i.done);
  return { items: withDone, done: counted.filter((i) => i.done).length, total: counted.length };
}

// ---------- the summary ----------

/** Countries to offer, from the currencies held — the bigger one first. */
export function countriesHeld() {
  const out = [];
  for (const c of activeCurrencies()) {
    if (c === 'CAD' && !out.includes('CA')) out.push('CA');
    if (c === 'USD' && !out.includes('US')) out.push('US');
  }
  return out.length ? out : ['CA', 'US'];
}

function yearsAvailable(asOf) {
  const first = db.prepare(`SELECT MIN(d) AS d FROM (
    SELECT MIN(date) AS d FROM transactions UNION ALL SELECT MIN(date) FROM investment_transactions)`).get()?.d;
  const now = Number(asOf.slice(0, 4));
  const start = first ? Math.max(Number(first.slice(0, 4)), now - 6) : now - 1;
  const out = [];
  for (let y = now; y >= start; y--) out.push(y);
  return out;
}

const LENS_NOTES = {
  CA: [
    'Your US 401(k), IRA, Roth and HSA are treated as sheltered here too. Retirement plans generally are under the Canada–US treaty, but a Roth IRA needs a one-time election to stay that way, and the CRA doesn’t recognise an HSA at all.',
    'US-dollar amounts are shown in US dollars. Income received through the year can usually be converted at the Bank of Canada’s annual average rate.',
  ],
  US: [
    'If you file a US return. TFSAs, RESPs and FHSAs are treated as sheltered here, as asked, but the IRS doesn’t recognise them: income inside a TFSA or RESP is generally taxable on a US return and may bring extra forms. An RRSP is covered by the treaty.',
    'Canadian-dollar amounts are shown in Canadian dollars. The IRS accepts its yearly average exchange rate for income received through the year.',
  ],
};

/**
 * Everything the page shows for one country and tax year. `asOf` exists so
 * tests can stand on any day.
 */
export function taxSummary({ country, year, asOf = today() } = {}) {
  const countries = countriesHeld();
  const c = country ? assertCountry(country) : countries[0];
  const defaultYear = defaultTaxYear(c, asOf);
  const y = year == null || year === '' ? defaultYear : Number(year);
  if (!Number.isInteger(y) || y < 2000 || y > Number(asOf.slice(0, 4))) throw badRequest('Pick a tax year that has started.');

  const from = `${y}-01-01`;
  const yearEnd = `${y}-12-31`;
  const to = asOf < yearEnd ? asOf : yearEnd;
  const accounts = loadAccounts();
  const figures = figuresFor(c, y);

  const income = incomeSeen(c, from, to, accounts);
  const gains = gainsSeen(c, y, from, to, accounts, figures);
  const deductions = c === 'CA' ? canadaDeductions(y, from, to, accounts, figures, asOf) : usDeductions(y, from, to, accounts, figures, asOf);
  const foreign = foreignProperty(c, from, to, accounts, asOf);
  const feat = features();
  const list = checklist(c, y, { income, gains, deductions, foreign, accounts, from, to, showFbar: feat.fbar });

  // Quarterly estimated-tax dates are for the self-employed (profile.js).
  const dates = keyDates(c, y, asOf).filter((d) => feat.estimatedTax || !ESTIMATED_TAX_KEYS.has(d.key));
  const next = dates.find((d) => !d.past) || null;
  const filing = dates.find((d) => d.key === 'filing');

  const sheltered = accounts.filter((a) => a.shelter).map((a) => a.name);
  const notes = [...LENS_NOTES[c]];
  if (foreign.rateNote) notes.push(foreign.rateNote);
  if (!figures.verified) notes.unshift(`FinStore’s yearly figures were last checked for ${figures.verifiedThrough}. None are filled in for ${y} — enter the ones you need from the ${c === 'CA' ? 'CRA' : 'IRS'}.`);

  return {
    country: c, year: y, asOf, ytd: to < yearEnd, window: { from, to },
    defaultYear, countries, years: yearsAvailable(asOf),
    figures: figures.list, verified: figures.verified, verifiedThrough: figures.verifiedThrough,
    dates, next, filing,
    income, gains,
    deductions: deductions.list, itemised: deductions.itemised || null,
    foreign,
    checklist: list,
    sheltered,
    notes,
  };
}

// ---------- CSV ----------

/** The summary as flat rows, for an accountant or tax software. */
export function taxCsvRows(summary) {
  const rows = [];
  const push = (section, item, detail, currency, amount, form, note) =>
    rows.push({ section, item, detail, currency: currency || '', amount: amount == null ? '' : amount, form: form || '', note: note || '' });
  const s = summary;
  push('About', `${s.country === 'CA' ? 'Canada' : 'United States'} — tax year ${s.year}`, `${s.window.from} to ${s.window.to}${s.ytd ? ' (year to date)' : ''}`, '', null, '', 'Gathered by FinStore from bank and broker feeds. Not tax advice; slips are the source of truth.');
  for (const g of s.income.groups) push('Income', g.label, g.payee + (g.account ? ` (${g.account})` : ''), g.currency, g.total, g.slip, `${g.count} deposit${g.count > 1 ? 's' : ''}`);
  for (const sec of s.gains.securities) {
    for (const x of sec.sells) {
      push('Capital gains', sec.ticker || sec.name, `${x.date} sold ${x.quantity} in ${x.account}`, x.currency, x.gain,
        s.country === 'CA' ? 'Schedule 3' : 'Form 8949',
        [x.gain == null ? `excluded: ${x.unknownReason}` : `proceeds ${x.proceeds}, ${s.country === 'CA' ? 'ACB' : 'basis'} ${x.cost}${x.term ? `, ${x.term}-term` : ''}`, x.flag?.text].filter(Boolean).join(' — '));
    }
  }
  for (const [cur, t] of Object.entries(s.gains.totals)) {
    push('Capital gains', 'Total', `${t.sales} sale(s) with known cost; ${t.excluded} excluded`, cur, t.gain, '',
      s.country === 'CA' ? (t.taxable == null ? 'inclusion rate not known' : `taxable part ${t.taxable}`) : `short-term ${t.shortTerm}, long-term ${t.longTerm}`);
  }
  for (const d of s.deductions) {
    if (d.status === 'reminder') continue;
    if (d.groups?.length) for (const g of d.groups) push('Worth checking', d.title, g.payee, g.currency, g.total, '', `${g.count} payment(s), ${g.first} to ${g.last}`);
    else for (const [cur, t] of Object.entries(d.totals || {})) push('Worth checking', d.title, '', cur, t, '', '');
  }
  if (s.itemised) push('Worth checking', 'Itemised vs standard deduction', `itemised at most ${s.itemised.ceiling}`, 'USD', s.itemised.standard.single, 'standard deduction (single)', s.itemised.text);
  for (const i of s.checklist.items) push('Checklist', i.label, i.done ? 'gathered' : i.likely ? 'to gather' : 'probably not needed', '', null, '', i.why);
  for (const f of s.figures) push('Figures used', f.label, f.basis || 'not known', f.kind === 'rate' ? '' : (s.country === 'CA' ? 'CAD' : 'USD'), f.value, '', f.source);
  return rows;
}
