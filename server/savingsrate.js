import db from './db.js';
import {
  SPEND_FILTER, INCOME_FILTER, round2, today, addDays, daysBetween, monthOf, shiftMonth,
  monthStart, monthEnd, daysInMonth, primaryCurrency, isIsoDate,
} from './analytics.js';
import { flowRows } from './flows.js';
import { limitKeyFor, workplaceSources, estimateMatch } from './retirement.js';
import { getProfile } from './profile.js';
import { loadMaster, resolveSecurity } from './securities.js';
import { rateOn } from './fx.js';
import { badRequest } from './errors.js';

// The true savings rate (Phase 5).
//
// The old rate was (income − spending) ÷ income, read off the cash ledger
// alone. It never saw the money that is saved before it reaches chequing: the
// deferrals payroll sends to a workplace plan, the employer's match, stock
// that vests into a brokerage. For someone whose saving happens mostly there,
// it was the least true number in the app. This is the one definition now;
// Home, the Spending page, the flow, the month review and the year in review
// all read it from here.
//
//   saved = kept         income less spending, from the ledger (known)
//         + payroll      pre-tax, Roth and after-tax deferrals entered for a
//                        workplace plan (workplace_sources), spread evenly over
//                        the months of their year
//         + match        the employer match: entered dollars, or the
//                        profile's formula as an estimate; its own line
//         + vests        vested stock: part A's equity view when plugged in
//                        (setVestSource), else shares of employer stock (or
//                        rows that say "vest" / "stock release") delivered in
//                        kind into an investment account
//         + other        contributions reaching counted investment accounts
//                        that the ledger didn't send (the ledger's own
//                        transfers to them are already in `kept`)
//
//   rate  = saved ÷ (spending + saved)
//
// The denominator is everything FinStore can see you had to spend or save:
// with nothing beyond chequing, spending + saved is income, and the rate is
// exactly the old one. Each part says whether it is known or an estimate.

export const DEFINITION = 'Savings rate = saved ÷ (spending + saved). Saved is pay kept after spending, '
  + 'plus what payroll sent to workplace plans (your deferrals and the employer match), vested stock, '
  + 'and other money that reached your investment accounts from outside the accounts FinStore sees. '
  + 'With nothing beyond chequing it is the share of income kept.';

// ---------- the hook for vested stock ----------
//
// Part A's equity view (server/equity.js) knows each vest's value. When it is
// ready it plugs in with one line, wherever it is convenient to call:
//
//   setVestSource(({ currency, from, to }) => ({ amount, known: true, basis: 'Vests recorded in Equity' }));
//
// The function is given an inclusive date range and a currency and returns the
// value vested in it, or null to fall back to the deliveries below. Nothing
// here imports equity.js, so the two can land in either order.
let vestSource = null;
export function setVestSource(fn) {
  vestSource = typeof fn === 'function' ? fn : null;
}

const pad = (n) => String(n).padStart(2, '0');
const earlier = (a, b) => (a < b ? a : b);
const later = (a, b) => (a > b ? a : b);

// The first day the ledger has anything for a currency (spending.js keeps the
// same query; it isn't imported, because spending.js reads this module).
const firstLedgerDay = (currency) => db.prepare('SELECT MIN(date) AS d FROM transactions WHERE currency = ?').get(currency)?.d ?? null;

/**
 * The share of `year` that [from, to] covers, month by month: each month is a
 * twelfth, and a month partly covered counts for the days it covers. A year's
 * figure is spread this way because pay is monthly or close to it, and a
 * statement's annual total says nothing about which month it came in.
 */
export function shareOfYear(year, from, to) {
  let f = 0;
  for (let m = 1; m <= 12; m++) {
    const ym = `${year}-${pad(m)}`;
    const a = later(from, monthStart(ym));
    const b = earlier(to, monthEnd(ym));
    if (a > b) continue;
    f += (daysBetween(a, b) + 1) / daysInMonth(ym) / 12;
  }
  return f;
}

const yearsIn = (from, to) => {
  const out = [];
  for (let y = Number(from.slice(0, 4)); y <= Number(to.slice(0, 4)); y++) out.push(y);
  return out;
};

function ledgerTotals(currency, { from, to }) {
  const r = db.prepare(`
    SELECT
      SUM(CASE WHEN ${SPEND_FILTER} THEN amount ELSE 0 END) AS spend,
      SUM(CASE WHEN ${INCOME_FILTER} THEN -amount ELSE 0 END) AS income,
      SUM(CASE WHEN pending = 0 THEN 1 ELSE 0 END) AS n
    FROM transactions WHERE currency = ? AND date BETWEEN ? AND ?`).get(currency, from, to);
  return { spend: round2(r?.spend || 0), income: round2(r?.income || 0), rows: r?.n || 0 };
}

// Counted investment accounts in the currency (left out of net worth: left out
// of this too, as everywhere since Phase 2).
const investmentAccounts = (currency) => db.prepare(`
  SELECT id, name, subtype FROM accounts
  WHERE type = 'investment' AND currency = ? AND include_in_net_worth != 0`).all(currency);

const profileMatch = () => {
  try { return getProfile().profile.workplacePlan?.match ?? null; } catch { return null; }
};

/**
 * What payroll sent to workplace plans over the range, and the match, from
 * the sources entered per plan and year. Returns the parts plus the set of
 * account-years that have sources (their feed contributions are then not
 * counted again as "other").
 */
function payrollParts(currency, range) {
  const plans = investmentAccounts(currency).filter((a) => limitKeyFor(a.subtype) === 'workplace');
  const sourced = new Set();
  const deferrals = { pretax: 0, roth: 0, after_tax: 0 };
  let match = 0;
  let matchKnown = true;
  let matchUpTo = 0;
  let anyMatch = false;
  let whole = true;
  let missing = 0;
  const pm = profileMatch();
  for (const y of yearsIn(range.from, range.to)) {
    const share = shareOfYear(y, range.from, range.to);
    if (!(share > 0)) continue;
    let yearEnteredMatch = false;
    let yearDeferrals = 0;
    let yearHasSourced = false;
    for (const a of plans) {
      const s = workplaceSources(a.id, y);
      if (!s) { missing++; continue; }
      sourced.add(`${a.id}|${y}`);
      yearHasSourced = true;
      if (Math.abs(share - 1) > 1e-9) whole = false;
      for (const k of Object.keys(deferrals)) deferrals[k] += (s[k] || 0) * share;
      yearDeferrals += (s.pretax || 0) + (s.roth || 0);
      if (s.match != null) {
        yearEnteredMatch = true;
        anyMatch = true;
        match += s.match * share;
      }
    }
    if (yearHasSourced && !yearEnteredMatch) {
      // No match entered for the year across any plan: apply the profile's
      // match once per year so a multi-plan user isn't double-counted.
      const est = estimateMatch(pm, { deferrals: yearDeferrals });
      if (est && !est.upperBound) { anyMatch = true; matchKnown = false; match += est.amount * share; }
      else if (est) matchUpTo += est.amount * share;
    }
  }
  const total = deferrals.pretax + deferrals.roth + deferrals.after_tax;
  return {
    plans: plans.length,
    sourced,
    payroll: {
      amount: round2(total),
      pretax: round2(deferrals.pretax),
      roth: round2(deferrals.roth),
      afterTax: round2(deferrals.after_tax),
      known: whole && sourced.size > 0,
      entered: sourced.size > 0,
      missing,
    },
    match: {
      amount: round2(match),
      known: anyMatch && matchKnown && whole,
      estimated: anyMatch && !matchKnown,
      upTo: matchUpTo > 0 ? round2(matchUpTo) : null,
    },
  };
}

const VEST = /\bstock\s+release\b|\bvest(?:ed|ing)?\b|\brsu\b/i;

/**
 * Vested stock over the range: part A's figure when plugged in, else shares
 * delivered in kind that are employer stock (the securities master's flag) or
 * that say they are a vest. A whole account moved in from another broker is
 * also "in kind", and is not a vest, so account transfers are left out.
 */
function vestPart(currency, range) {
  if (vestSource) {
    const v = vestSource({ currency, from: range.from, to: range.to });
    if (v && Number.isFinite(Number(v.amount))) {
      return { amount: round2(Number(v.amount)), known: v.known !== false, basis: v.basis || 'Vests recorded in Equity', source: 'equity' };
    }
  }
  const accounts = investmentAccounts(currency);
  if (!accounts.length) return { amount: 0, known: true, basis: null, source: null };
  const master = loadMaster();
  const secs = new Map(db.prepare('SELECT id, ticker, name, type, currency FROM securities').all().map((s) => [s.id, s]));
  const isEmployer = (id) => {
    const s = id ? secs.get(id) : null;
    return !!s && !!resolveSecurity({ security_id: s.id, ticker: s.ticker, name: s.name, type: s.type, currency: s.currency }, master).employer_stock;
  };
  const toCurrency = (amt, fromCur, date) => {
    if (!fromCur || fromCur === currency) return amt;
    const fx = rateOn(fromCur, currency, date);
    return fx ? amt * fx.rate : null;
  };
  let amount = 0;
  let found = 0;
  for (const a of accounts) {
    for (const r of flowRows(a.id, { flows: ['in_kind'], from: range.from, to: range.to })) {
      if ((r.subtype || '').toLowerCase() === 'account transfer') continue;
      if (!(r.moneyIn > 0)) continue;
      if (!isEmployer(r.security_id) && !VEST.test(r.name || '')) continue;
      const v = toCurrency(r.moneyIn, r.currency, r.date);
      if (v == null) continue;
      amount += v;
      found++;
    }
  }
  const held = db.prepare(`
    SELECT h.security_id, s.ticker, s.name, s.type, s.currency FROM holdings h
    JOIN securities s ON s.id = h.security_id JOIN accounts a ON a.id = h.account_id
    WHERE a.currency = ? AND a.include_in_net_worth != 0 AND a.closed_at IS NULL`).all(currency)
    .some((h) => resolveSecurity(h, master).employer_stock);
  if (!found) {
    return {
      amount: 0,
      known: !held,
      basis: held ? 'No vests found in this period: employer stock is held, but no shares were delivered in kind, so any vest is left out.' : null,
      source: null,
    };
  }
  return { amount: round2(amount), known: false, basis: 'Employer stock delivered into your accounts, at its value on the day', source: 'deliveries' };
}

// A contribution and the ledger row that paid for it are booked within a few
// days of each other. Money the classifier calls investing is known to be
// headed for a brokerage, which can take a week or two to settle it, so it
// gets the wider window. A plain transfer could be going anywhere, so it
// gets the narrower one, and fewer unrelated same-amount pairs match.
const INVEST_DAYS = 10;
const TRANSFER_DAYS = 5;
const windowOf = (o) => (o.kind === 'investment' ? INVEST_DAYS : TRANSFER_DAYS);
const sameMoney = (a, b) => Math.abs(a - b) <= Math.max(0.01, 0.001 * Math.abs(a));

/**
 * Contributions reaching counted investment accounts that the ledger didn't
 * send. A transfer isn't spending, so money the ledger sent to a brokerage is
 * already in `kept`; counting the brokerage's side too would count it twice.
 *
 * 1. Each contribution is matched to a ledger outflow of the same amount
 *    nearby in time: one the classifier calls investing, or a transfer with
 *    no other side (the brokerage's leg lives in its activity, not the
 *    ledger, so the classifier often can't pair it).
 * 2. An unmatched unpaired transfer then uses up unmatched contributions
 *    booked on its day or within INVEST_DAYS after it, when in date order
 *    they add up to its amount: a deposit booked late or in pieces. Only nearby ones, because a
 *    transfer to an outside bank says nothing about a payroll contribution
 *    weeks away.
 * 3. Unmatched investing outflows in the period are taken off what is left,
 *    wherever it falls: their destination is known.
 *
 * Plans whose sources are entered for the year are counted under payroll
 * instead.
 */
function otherPart(currency, range, sourced) {
  const contributions = [];
  for (const a of investmentAccounts(currency)) {
    for (const r of flowRows(a.id, { flows: ['contribution'], from: range.from, to: range.to })) {
      if (sourced.has(`${a.id}|${Number(r.date.slice(0, 4))}`)) continue;
      if (!(r.moneyIn > 0)) continue;
      const fx = r.currency && r.currency !== currency ? rateOn(r.currency, currency, r.date) : null;
      if (r.currency && r.currency !== currency && !fx) continue;
      const val = fx ? round2(r.moneyIn * fx.rate) : r.moneyIn;
      contributions.push({ date: r.date, amount: val, left: val });
    }
  }
  if (!contributions.length) return { amount: 0, contributed: 0, fromLedger: 0, known: false };
  contributions.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const outflows = db.prepare(`
    SELECT t.date, t.amount, t.kind FROM transactions t JOIN accounts a ON a.id = t.account_id
    WHERE t.currency = ? AND t.date BETWEEN ? AND ? AND t.amount > 0 AND t.pending = 0 AND t.excluded = 0
      AND a.type != 'investment'
      AND (t.kind = 'investment' OR (t.kind = 'transfer' AND t.pair_id IS NULL))
    ORDER BY t.date`).all(currency, addDays(range.from, -INVEST_DAYS), addDays(range.to, INVEST_DAYS));

  // 1. One-to-one matches.
  const used = new Set();
  for (const c of contributions) {
    let best = -1;
    for (let i = 0; i < outflows.length; i++) {
      const o = outflows[i];
      if (used.has(i) || !sameMoney(c.amount, o.amount)) continue;
      const gap = Math.abs(daysBetween(o.date, c.date));
      if (gap > windowOf(o)) continue;
      if (best < 0 || gap < Math.abs(daysBetween(outflows[best].date, c.date))) best = i;
    }
    if (best >= 0) { used.add(best); c.left = 0; }
  }

  // 2. An unpaired transfer pays for the deposits booked just after it, but
  // only when, taken in date order, they add up to it (one deposit booked
  // late, or the transfer booked in pieces). Deposits that don't add up to it
  // are payroll or other money that happened to land nearby, and stay saved.
  outflows.forEach((o, i) => {
    if (used.has(i) || o.kind !== 'transfer') return;
    const last = addDays(o.date, INVEST_DAYS);
    const picked = [];
    let sum = 0;
    for (const c of contributions) {
      if (c.left <= 0 || c.date < o.date || c.date > last) continue;
      picked.push(c);
      sum += c.left;
      if (sameMoney(o.amount, sum)) { for (const p of picked) p.left = 0; return; }
      if (sum > o.amount) return;
    }
  });

  // 3. Investing the ledger sent in the period, against whatever is left.
  const outside = contributions.reduce((s, c) => s + c.left, 0);
  const investing = outflows.filter((o, i) => !used.has(i) && o.kind === 'investment' && o.date >= range.from && o.date <= range.to)
    .reduce((s, o) => s + o.amount, 0);
  const contributed = contributions.reduce((s, c) => s + c.amount, 0);
  const amount = Math.max(0, outside - investing);
  return {
    amount: round2(amount),
    contributed: round2(contributed),
    fromLedger: round2(contributed - amount),
    known: false,
  };
}

const pct = (n, d) => (d > 0 ? round2((n / d) * 100) : null);

/**
 * The savings rate over an inclusive range of dates, in one currency.
 *
 * Rows after `asOf` haven't happened, so the range stops there; and nothing
 * before the ledger's first day is counted, so a year that starts before the
 * ledger isn't credited with payroll for months whose spending was never
 * recorded. A range with no ledger rows at all has no rate: null, never 0.
 */
export function savingsRate({ currency = primaryCurrency(), from, to, asOf = today() } = {}) {
  const asked = { from, to };
  const start = firstLedgerDay(currency);
  const range = { from: start ? later(from, start) : from, to: earlier(to, asOf) };
  const base = { currency, from: range.from, to: range.to, asked, definition: DEFINITION };
  const ledger = range.from <= range.to ? ledgerTotals(currency, range) : { spend: 0, income: 0, rows: 0 };
  if (!start || range.from > range.to || !ledger.rows) {
    return {
      ...base, available: false, rate: null, rateWithoutMatch: null, cashOnlyRate: null, saved: null, spending: null, parts: [],
      reason: 'Nothing recorded in this period.',
    };
  }

  const kept = round2(ledger.income - ledger.spend);
  const pay = payrollParts(currency, range);
  const vests = vestPart(currency, range);
  const other = otherPart(currency, range, pay.sourced);

  const parts = [
    { key: 'kept', label: 'Kept from income', amount: kept, known: true, basis: 'Income less spending in your accounts' },
  ];
  if (pay.payroll.entered || pay.plans) {
    parts.push({
      key: 'payroll',
      label: 'Payroll to workplace plans',
      amount: pay.payroll.amount,
      known: pay.payroll.known,
      basis: !pay.payroll.entered
        ? 'Not entered: add your plan’s pre-tax, Roth and after-tax dollars in Plan → Contribution room.'
        : pay.payroll.known ? 'Entered for the year' : 'Entered for the year, spread evenly over its months',
      detail: { pretax: pay.payroll.pretax, roth: pay.payroll.roth, afterTax: pay.payroll.afterTax },
      missing: !pay.payroll.entered,
    });
  }
  if (pay.match.amount || pay.match.upTo) {
    parts.push({
      key: 'match',
      label: 'Employer match',
      amount: pay.match.amount,
      known: pay.match.known,
      basis: pay.match.estimated ? 'Estimated from the match in your profile'
        : pay.match.amount ? (pay.match.known ? 'Entered for the year' : 'Entered for the year, spread evenly over its months')
          : 'Not counted: your profile’s match has a cap FinStore can’t apply without your pay',
      upTo: pay.match.upTo,
    });
  }
  if (vests.amount || vests.basis) {
    parts.push({ key: 'vests', label: 'Vested stock', amount: vests.amount, known: vests.known, basis: vests.basis, source: vests.source });
  }
  if (other.amount) {
    parts.push({
      key: 'other',
      label: 'Other contributions',
      amount: other.amount,
      known: false,
      basis: 'Money that reached your investment accounts beyond what your bank accounts sent them',
    });
  }

  const saved = round2(parts.reduce((s, p) => s + p.amount, 0));
  const whole = round2(ledger.spend + saved);
  const matchAmt = pay.match.amount;
  return {
    ...base,
    available: true,
    partial: range.from > from || range.to < to,
    spending: ledger.spend,
    income: ledger.income,
    kept,
    saved,
    rate: whole > 0 ? pct(saved, whole) : null,
    rateWithoutMatch: whole - matchAmt > 0 ? pct(saved - matchAmt, whole - matchAmt) : null,
    // The old, chequing-only figure: income less spending over income. Kept
    // for comparison only; nothing shows it as "the" rate.
    cashOnlyRate: pct(kept, ledger.income),
    match: matchAmt,
    estimated: parts.some((p) => !p.known),
    parts,
  };
}

/**
 * A named period as dates, as of `asOf`:
 *   'month'   the month so far (or a given YYYY-MM: all of it, or so far)
 *   'ytd'     January 1st to today
 *   '12m'     the twelve whole months before this one
 *   'year'    a calendar year (YYYY): all of it, or so far
 */
export function periodRange(period, { month = null, year = null, asOf = today() } = {}) {
  const cur = monthOf(asOf);
  switch (period) {
    case 'month': {
      const m = month || cur;
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m) || !isIsoDate(`${m}-01`)) throw badRequest('A month is YYYY-MM.');
      if (m > cur) throw badRequest('That month hasn’t started.');
      return { from: monthStart(m), to: earlier(monthEnd(m), asOf), label: m };
    }
    case 'ytd': return { from: `${asOf.slice(0, 4)}-01-01`, to: asOf, label: 'ytd' };
    case '12m': return { from: monthStart(shiftMonth(cur, -12)), to: monthEnd(shiftMonth(cur, -1)), label: '12m' };
    case 'year': return { from: `${year}-01-01`, to: earlier(`${year}-12-31`, asOf), label: String(year) };
    default: throw badRequest('period is month, ytd or 12m.');
  }
}

/** The rate for a named period. */
export function savingsRateFor({ currency = primaryCurrency(), period = 'month', month = null, asOf = today() } = {}) {
  const r = periodRange(period, { month, asOf });
  return { period, ...savingsRate({ currency, from: r.from, to: r.to, asOf }) };
}

/** The three Home shows: this month so far, the year so far, the last twelve whole months. */
export function savingsRates({ currency = primaryCurrency(), asOf = today() } = {}) {
  const brief = (s) => ({
    from: s.from, to: s.to, available: s.available, rate: s.rate, saved: s.saved, estimated: !!s.estimated,
  });
  return {
    month: savingsRateFor({ currency, period: 'month', asOf }),
    ytd: brief(savingsRateFor({ currency, period: 'ytd', asOf })),
    last12: brief(savingsRateFor({ currency, period: '12m', asOf })),
  };
}
