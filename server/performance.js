import db, { getSetting, setSetting } from './db.js';
import { round2, addDays, daysBetween, isIsoDate, primaryCurrency, today } from './analytics.js';
import { bornInWindow, atOrBefore, ownSeries, accountMove } from './accountseries.js';
import { isCashHolding, symbolOf, resolveSecurity, loadMaster, allocationSplit, SEEDS } from './securities.js';
import { bucketFor } from './registered.js';
import { limitKeyFor } from './retirement.js';
import { externalFlows, flowRows } from './flows.js';
import { badRequest } from './errors.js';
import { hasKey, isReservedKey } from './validate.js';

// How the investments have done, and how far they sit from where you want them.
//
// /api/investments already shows value, a money-in baseline and period changes.
// What it does not answer is the question people actually ask of a portfolio:
// "how much of this did I put in, how much did the market add, and what rate is
// that?" — or the follow-up, "I have $2,000 to invest; where does it go?".
//
// Two rules shape everything below, and both come from the README:
//   1. Nothing is said without the history to back it. A return over nine days
//      is noise, an annualised rate over seven months is an extrapolation, and a
//      return across a deposit FinStore can't place in time is a guess. Each of
//      those is refused with a reason rather than printed.
//   2. USD and CAD are never mixed. Every figure here is for one currency.
//
// The rebalancing half never names a fund to buy and never assumes a tax
// situation. It works in asset classes, says which of your accounts already hold
// each one, and points out which trades could realise a gain. Choosing is yours.

// ---------- cash flows ----------

// Money moved in from OUTSIDE the account, and income paid by what it holds,
// are both read from each row's `flow` (flows.js), which settles once what a
// buy, a fund-to-fund transfer, a vest delivered as shares or a Roth conversion
// means. Money in is positive, a withdrawal negative.
//
// Income is part of market growth — it is the investments earning, not you
// contributing — but shown on its own line, because "the market added $3,000"
// reads differently once you know $800 of it arrived as dividends.

// ---------- how much history is enough ----------

// Under a month, a return is mostly the last few days' noise, and a percentage
// gives it a precision it does not have. The money figures still stand — what
// went in and what the balance did are facts at any length.
const RETURN_MIN_DAYS = 30;
// A rate per year is only quoted over at least a year. Seven good months,
// compounded out to twelve, is arithmetic, not a measurement.
const ANNUALISE_MIN_DAYS = 365;
// The time-weighted return needs the balance just before each deposit. With a
// snapshot a few days either side it is a close estimate and says so; with a
// month or more between them there is no telling what the market did to the
// money before it arrived, and the figure is withheld.
const TWR_ESTIMATE_GAP = 3;
const TWR_REFUSE_GAP = 31;
// A whole account moving by more than half within a week is, far more often than
// not, a deposit and the purchase it funded recorded on different days —
// brokerages routinely post the buy before the money that paid for it. Chaining
// across it would report a doubling, then a crash, that never happened. A real
// move that size refuses too; for a figure meant to describe the investments,
// saying nothing is the cheaper mistake.
const TWR_IMPLAUSIBLE = 0.5;

const EXPLAIN = 'Time-weighted return is how the investments themselves did, as if no money had moved in or out; '
  + 'money-weighted return is the rate your own dollars earned, so it includes the timing of when you added or took money out.';

// ---------- the arithmetic, kept pure so it can be tested on its own ----------

const npv = (rate, cfs, unit) => cfs.reduce((s, c) => s + c.amount / Math.pow(1 + rate, c.t / unit), 0);

/**
 * The rate r at which Σ amount / (1 + r)^(t / unit) = 0.
 *
 * `unit` is the length of one rate period in days: 365 gives an annual rate
 * (XIRR), the window length gives the rate over the window itself. Solving
 * directly in window terms matters for short windows — a 40-day gain expressed
 * as an annual rate first can run to thousands of percent and lose precision on
 * the way back.
 *
 * Bisection rather than Newton: it cannot wander off or divide by a vanishing
 * derivative, and cash flows with withdrawals in the middle can have more than
 * one root, where the bracket nearest zero is the only defensible answer.
 * Returns null when no rate fits.
 */
export function solveRate(cfs, unit = 365) {
  const flows = cfs.filter((c) => c.amount !== 0);
  if (!flows.some((c) => c.amount > 0) || !flows.some((c) => c.amount < 0)) return null;
  const f = (r) => npv(r, flows, unit);
  const grid = [-0.9999, -0.99, -0.9, -0.75, -0.5, -0.25, -0.1, 0, 0.1, 0.25, 0.5, 1, 2, 5, 10, 100, 1000];
  const roots = [];
  for (let i = 0; i < grid.length - 1; i++) {
    let lo = grid[i];
    let hi = grid[i + 1];
    let flo = f(lo);
    const fhi = f(hi);
    if (!Number.isFinite(flo) || !Number.isFinite(fhi)) continue;
    if (flo === 0) { roots.push(lo); continue; }
    if (flo * fhi > 0) continue;
    for (let k = 0; k < 200 && hi - lo > 1e-13; k++) {
      const mid = (lo + hi) / 2;
      const fm = f(mid);
      if (fm === 0) { lo = hi = mid; break; }
      if (flo * fm < 0) hi = mid; else { lo = mid; flo = fm; }
    }
    roots.push((lo + hi) / 2);
  }
  if (!roots.length) return null;
  return roots.reduce((best, r) => (Math.abs(r) < Math.abs(best) ? r : best));
}

/**
 * Annual internal rate of return over dated cash flows, Excel's XIRR. Amounts
 * are from the investor's side: money paid in is negative, money received (or
 * the closing value) positive.
 */
export function xirr(flows) {
  if (flows.length < 2 || flows.some((f) => !isIsoDate(f.date))) return null;
  const first = flows.map((f) => f.date).sort()[0];
  return solveRate(flows.map((f) => ({ t: daysBetween(first, f.date), amount: f.amount })), 365);
}

const pctOf = (r) => (r == null ? null : Math.round(r * 1e6) / 1e4);

function annualise(periodRate, days) {
  if (periodRate == null) return { annualised: false, annualisedPct: null };
  if (days < ANNUALISE_MIN_DAYS) {
    return { annualised: false, annualisedPct: null, annualisedNote: 'not annualised: under a year' };
  }
  if (1 + periodRate <= 0) {
    return { annualised: true, annualisedPct: periodRate === -1 ? -100 : null };
  }
  return { annualised: true, annualisedPct: pctOf(Math.pow(1 + periodRate, 365 / days) - 1) };
}

/**
 * Money-weighted return over one window: the single rate that turns the opening
 * value plus every deposit (less every withdrawal), each from its own date, into
 * the closing value. Flows are money-in positive.
 */
export function moneyWeighted({ start, end, startValue, endValue, flows }) {
  const days = daysBetween(start, end);
  if (days < RETURN_MIN_DAYS) return { available: false, reason: `under ${RETURN_MIN_DAYS} days of history in this window` };
  if (flows.some((f) => !isIsoDate(f.date))) return { available: false, reason: 'a deposit or withdrawal here has no usable date' };
  if (startValue <= 0 && !flows.some((f) => f.amount > 0)) return { available: false, reason: 'nothing was invested at the start of this window' };
  const cfs = [
    { t: 0, amount: -startValue },
    ...flows.map((f) => ({ t: daysBetween(start, f.date), amount: -f.amount })),
    { t: days, amount: endValue },
  ];
  const rate = solveRate(cfs, days);
  if (rate == null) return { available: false, reason: 'no single rate fits these deposits and withdrawals' };
  return { available: true, periodPct: pctOf(rate), days, ...annualise(rate, days) };
}

/**
 * Time-weighted return over one window, chained between balance snapshots.
 *
 * Each sub-period's return is value / (previous value + money that arrived in
 * between) — the deposit is treated as invested at the start of its day, which
 * is how reconstruct.js values a day's transactions, so the two agree on what a
 * day's closing value contains. Chaining those removes the size of every
 * deposit from the answer and leaves what the investments did on their own.
 *
 * `points` is the window's snapshots, ascending, starting at the opening value.
 */
export function timeWeighted({ points, flows }) {
  if (points.length < 2) return { available: false, reason: 'needs at least two balance snapshots' };
  const days = daysBetween(points[0].date, points[points.length - 1].date);
  if (days < RETURN_MIN_DAYS) return { available: false, reason: `under ${RETURN_MIN_DAYS} days of history in this window` };
  if (flows.some((f) => !isIsoDate(f.date))) return { available: false, reason: 'a deposit or withdrawal here has no usable date' };

  const sorted = [...flows].sort((a, b) => (a.date < b.date ? -1 : 1));
  let fi = 0;
  while (fi < sorted.length && sorted[fi].date <= points[0].date) fi++;

  let growth = 1;
  let widestGap = 0;
  let measured = false;
  for (let k = 1; k < points.length; k++) {
    const prev = points[k - 1];
    const cur = points[k];
    let flow = 0;
    while (fi < sorted.length && sorted[fi].date <= cur.date) flow += sorted[fi++].amount;
    const gap = daysBetween(prev.date, cur.date);
    if (flow !== 0) widestGap = Math.max(widestGap, gap);
    const base = prev.value + flow;
    // Nothing at risk yet — the days before an account's first deposit. There is
    // no return to measure, and skipping them is not the same as calling it 0%.
    if (base <= 0.005 && cur.value <= 0.005) continue;
    if (base <= 0.005) {
      return { available: false, reason: 'value appears here without a recorded deposit, so the investments’ own return can’t be separated out' };
    }
    const r = cur.value / base - 1;
    if (gap <= 7 && Math.abs(r) > TWR_IMPLAUSIBLE) {
      return { available: false, reason: `the balance moves by more than half within days around ${cur.date} — usually a deposit and what it bought recorded on different days — so the investments’ own return can’t be separated out` };
    }
    growth *= 1 + r;
    measured = true;
  }
  if (widestGap > TWR_REFUSE_GAP) {
    return { available: false, gap: widestGap, reason: `snapshots are ${widestGap} days apart around a deposit — too far to tell market movement from new money` };
  }
  if (!measured) return { available: false, reason: 'nothing was invested in this window' };
  const rate = growth - 1;
  return {
    available: true,
    periodPct: pctOf(rate),
    days,
    estimate: widestGap > TWR_ESTIMATE_GAP,
    ...annualise(rate, days),
  };
}

// ---------- reading the ledger ----------

// Which accounts are tax-sheltered, read through the same two modules that own
// the question for contribution room: registered.js for the Canadian four and
// retirement.js for 401(k)s, IRAs and HSAs. Selling inside one of these realises
// nothing for tax, which is the whole reason it matters for rebalancing.
const US_SHELTER = { workplace: '401(k)', ira: 'IRA', hsa_self: 'HSA', hsa_family: 'HSA' };
function shelterOf(account) {
  const ca = bucketFor(account.subtype, account.name);
  if (ca) return { sheltered: true, shelter: ca.toUpperCase() };
  const us = limitKeyFor(account.subtype);
  if (us) return { sheltered: true, shelter: (account.subtype || '').toLowerCase() === 'roth' ? 'Roth IRA' : US_SHELTER[us] };
  return { sheltered: false, shelter: null };
}

// The person's own portfolio: an account left out of net worth (someone
// else's they can see) is not theirs to measure or rebalance.
// `ids` picks particular accounts instead (one account's own page), counted or
// not.
function loadAccounts(currency, { ids = null } = {}) {
  const accounts = ids
    ? db.prepare(`
      SELECT a.id, a.name, a.subtype, a.currency, a.balance_current AS value, a.closed_at, i.institution_name, i.is_manual
      FROM accounts a JOIN items i ON i.id = a.item_id
      WHERE a.type = 'investment' AND a.currency = ? AND a.id IN (SELECT value FROM json_each(?))
      ORDER BY a.balance_current DESC`).all(currency, JSON.stringify(ids))
    : db.prepare(`
      SELECT a.id, a.name, a.subtype, a.currency, a.balance_current AS value, a.closed_at, i.institution_name, i.is_manual
      FROM accounts a JOIN items i ON i.id = a.item_id
      WHERE a.type = 'investment' AND a.currency = ? AND a.include_in_net_worth != 0
      ORDER BY a.balance_current DESC`).all(currency);
  const histStmt = db.prepare(`SELECT date, balance AS value, source FROM balance_snapshots WHERE account_id = ? ORDER BY date`);
  return accounts.map((a) => {
    let history = histStmt.all(a.id);
    // Born inside the transaction window: nothing the day before its first
    // transaction (accountseries.js bornInWindow says why).
    if (history.length && bornInWindow(a.id)) {
      history = [{ date: addDays(history[0].date, -1), value: 0, source: 'reconstructed' }, ...history];
    }
    return {
      ...a,
      manual: !!a.is_manual,
      ...shelterOf(a),
      history,
      flows: externalFlows(a.id),
      income: flowRows(a.id, { flows: ['income'] }).map((r) => ({ date: r.date, amount: r.moneyIn })),
    };
  });
}

// An account that closes (or is disconnected) drops to a 0 that is counting
// stopping, not money lost (series.js `departs`). Measured as it stands, the
// whole balance would read as a market loss: a closed $11,000 account turned a
// +$1,400 year into −$9,600. What it held when it left goes out as a
// withdrawal instead — less anything already recorded leaving since its last
// reading, so a real withdrawal before the close isn't counted twice.
function withDepartures(history, flows, closedAt) {
  const out = [...flows];
  for (let i = 1; i < history.length; i++) {
    const p = history[i];
    const prev = history[i - 1];
    if (p.value !== 0 || !(p.source === 'closed' || (closedAt && p.date >= closedAt))) continue;
    const since = flows.filter((f) => f.date > prev.date && f.date <= p.date).reduce((t, f) => t + f.amount, 0);
    const left = round2(prev.value + since);
    if (Math.abs(left) > 0.005) out.push({ date: p.date, amount: -left });
  }
  return out.length === flows.length ? flows
    : out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

const sumIn = (rows, from, to) => rows.filter((r) => r.date > from && r.date <= to);
const fmtLong = (d) => new Date(`${d}T12:00:00`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });

// Where each window starts. YTD opens on the evening of December 31 so that a
// deposit on January 1 counts inside the year it was made in.
const WINDOWS = [
  { key: 'ytd', label: 'Year to date', from: (end) => `${Number(end.slice(0, 4)) - 1}-12-31` },
  { key: '1y', label: 'Past year', from: (end) => addDays(end, -365) },
  { key: 'all', label: 'Since tracking began', from: null },
];

/**
 * Every figure for one window over a set of accounts that all have history at
 * or before `start`. Values between snapshots carry forward, which is exact for
 * the daily series reconstruct.js writes and an approximation the TWR's gap
 * check speaks up about for anything sparser.
 */
function windowFigures(accounts, start, end, { withSeries = false } = {}) {
  const days = daysBetween(start, end);
  const startValue = round2(accounts.reduce((s, a) => s + atOrBefore(a.history, start).value, 0));
  const endValue = round2(accounts.reduce((s, a) => s + (atOrBefore(a.history, end)?.value || 0), 0));
  const flowsOf = (a) => withDepartures(a.history, a.flows, a.closed_at);
  const flows = accounts.flatMap((a) => sumIn(flowsOf(a), start, end));
  const income = accounts.flatMap((a) => sumIn(a.income, start, end));
  const contributed = round2(flows.filter((f) => f.amount > 0).reduce((s, f) => s + f.amount, 0));
  const withdrawn = round2(-flows.filter((f) => f.amount < 0).reduce((s, f) => s + f.amount, 0));
  const net = round2(contributed - withdrawn);
  const growth = round2(endValue - startValue - net);
  const incomeTotal = round2(income.reduce((s, r) => s + r.amount, 0));

  // One combined series on the union of every account's snapshot dates.
  const dates = [...new Set([start, ...accounts.flatMap((a) => a.history.filter((h) => h.date > start && h.date <= end).map((h) => h.date))])].sort();
  const points = dates.map((date) => ({
    date,
    value: round2(accounts.reduce((s, a) => s + (atOrBefore(a.history, date)?.value || 0), 0)),
  }));

  // The gap check belongs to each account's own snapshots: a carried-forward
  // value is only as good as the account's last real reading.
  let twr = timeWeighted({ points, flows });
  if (twr.available) {
    for (const a of accounts) {
      const own = [atOrBefore(a.history, start), ...a.history.filter((h) => h.date > start && h.date <= end)];
      const check = timeWeighted({ points: own, flows: sumIn(flowsOf(a), start, end) });
      if (!check.available && check.gap) { twr = check; break; }
      if (check.estimate) twr = { ...twr, estimate: true };
    }
  }

  const out = {
    available: true,
    from: start,
    to: end,
    days,
    startValue,
    endValue,
    contributed,
    withdrawn,
    netContributions: net,
    growth,
    income: incomeTotal,
    // Growth with the payouts taken out — what prices alone did. Only meaningful
    // alongside the line above it, so it travels with it.
    priceGrowth: round2(growth - incomeTotal),
    twr,
    mwr: moneyWeighted({ start, end, startValue, endValue, flows }),
    reconstructed: accounts.some((a) => a.history.some((h) => h.date >= start && h.date <= end && h.source === 'reconstructed')),
  };

  if (withSeries) {
    // The money-in line starts at the opening value — capital that was there
    // before the window is still money in, just older — and steps up with every
    // deposit. The gap between it and the value line is the market's share.
    const byDate = new Map();
    for (const f of flows) byDate.set(f.date, (byDate.get(f.date) || 0) + f.amount);
    let invested = startValue;
    let fi = 0;
    const flowDates = [...byDate.keys()].sort();
    out.series = points.map((p) => {
      while (fi < flowDates.length && flowDates[fi] <= p.date) invested += byDate.get(flowDates[fi++]);
      return { date: p.date, value: p.value, invested: round2(invested) };
    });
  }
  return out;
}

function unavailable(reason, extra = {}) {
  return { available: false, reason, ...extra };
}

/**
 * Contributions against growth, and the two returns, for one currency — the
 * whole portfolio and each account, over YTD, the past year and since tracking
 * began.
 */
export function performance({ currency = primaryCurrency() } = {}) {
  const all = loadAccounts(currency);
  const withHistory = all.filter((a) => a.history.length >= 2);
  if (!all.length) return { available: false, currency, reason: `no ${currency} investment accounts yet`, explain: EXPLAIN };
  if (!withHistory.length) {
    return { available: false, currency, reason: 'only one balance snapshot so far — every sync adds a point', explain: EXPLAIN };
  }

  const end = withHistory.map((a) => a.history[a.history.length - 1].date).sort().pop();
  const notes = [];

  const windows = {};
  for (const w of WINDOWS) {
    let start;
    let included;
    let leftOut;
    if (w.from) {
      start = w.from(end);
      included = withHistory.filter((a) => a.history[0].date <= start);
      leftOut = withHistory.filter((a) => a.history[0].date > start)
        .map((a) => ({ id: a.id, name: a.name, reason: `history starts ${fmtLong(a.history[0].date)}` }));
    } else {
      // Since tracking began, for the portfolio as a whole, means since every
      // account in it has data. An account appearing mid-series would otherwise
      // add its whole balance in a day — as a fake gain, or as fake money in.
      // Accounts too new to say anything about are left out rather than allowed
      // to pull the start date up to last week.
      const settled = withHistory.filter((a) => daysBetween(a.history[0].date, end) >= RETURN_MIN_DAYS);
      const pool = settled.length ? settled : withHistory;
      start = pool.map((a) => a.history[0].date).sort().pop();
      included = pool;
      leftOut = withHistory.filter((a) => !pool.includes(a))
        .map((a) => ({ id: a.id, name: a.name, reason: `under ${RETURN_MIN_DAYS} days of history` }));
    }
    if (!included.length || start >= end) {
      windows[w.key] = unavailable(w.key === '1y'
        ? 'less than a year of history so far'
        : w.key === 'ytd' ? 'history starts after the beginning of this year' : 'not enough history yet',
      { key: w.key, label: w.label, leftOut });
      continue;
    }
    windows[w.key] = { key: w.key, label: w.label, ...windowFigures(included, start, end, { withSeries: true }), leftOut };
  }

  const accounts = all.map((a) => {
    const row = {
      id: a.id,
      name: a.name,
      institution: a.institution_name,
      subtype: a.subtype,
      value: round2(a.value),
      sheltered: a.sheltered,
      shelter: a.shelter,
      manual: a.manual,
      historyFrom: a.history[0]?.date || null,
      windows: {},
    };
    if (a.history.length < 2) {
      for (const w of WINDOWS) row.windows[w.key] = unavailable('only one balance snapshot so far');
      return row;
    }
    const last = a.history[a.history.length - 1].date;
    for (const w of WINDOWS) {
      const start = w.from ? w.from(last) : a.history[0].date;
      if (a.history[0].date > start || start >= last) {
        row.windows[w.key] = unavailable(`history starts ${fmtLong(a.history[0].date)}`);
        continue;
      }
      row.windows[w.key] = windowFigures([a], start, last);
    }
    return row;
  });

  if (Object.values(windows).some((w) => w.reconstructed)) {
    notes.push('Balances from before your first sync are rebuilt from transaction records and market prices, '
      + 'so figures reaching back that far are close estimates rather than statements.');
  }
  if (all.some((a) => a.manual)) {
    notes.push('An account you value yourself has no deposits FinStore can see, so every change in the value you enter '
      + 'counts as growth.');
  }
  notes.push('Market growth includes dividends and interest, which stay in the account; they are also shown on '
    + 'their own so you can see how much of the growth arrived as cash.');

  return { available: true, currency, asOf: end, explain: EXPLAIN, windows, accounts, notes };
}

// ---------- the headline: gain over a period ----------

// One definition of "gain", the headline wherever performance shows: what the
// accounts are worth at the end, less what they were worth at the start, less
// the money that went in (net of what came out) in between. It covers every
// counted investment account in the currency, including one that arrived
// part-way through: its first known balance is money in, not gain, the same
// way a newly linked account is not "pace" on the net-worth trend.
//
// It is the investment part of Home's "market" figure (home.js
// netWorthChange), measured by the same function (accountseries.js
// accountMove): each account on its own series as `value - joined`, less the
// money that crossed its edge (flows.js externalFlows) after the reading the
// period opens on. So an account linked mid-period counts from its first
// balance, one rebuilt from its first transaction starts from nothing, and one
// that closed takes its balance with it rather than reading it as a loss
// (unless the money landed in a counted account, when it moved). The 1M, 3M
// and 1Y figures here equal Home's 30-day, 90-day and year market figures when
// investment accounts are the only ones that move on their own. A test holds
// the two together (phase4-wealth.test.mjs).
export const GAIN_PERIODS = [
  { key: '1m', label: '1M', long: 'Past month', from: (end) => addDays(end, -30) },
  { key: '3m', label: '3M', long: 'Past three months', from: (end) => addDays(end, -90) },
  { key: 'ytd', label: 'YTD', long: 'Year to date', from: (end) => `${Number(end.slice(0, 4)) - 1}-12-31` },
  { key: '1y', label: '1Y', long: 'Past year', from: (end) => addDays(end, -365) },
  { key: 'all', label: 'All', long: 'Since tracking began', from: null },
];

/**
 * Gain over one period for a currency's counted investment accounts (or for
 * the accounts in `accountIds`, counted or not). Money figures only, to the
 * cent; the rates live in performance(). `withSeries` adds the daily value and
 * money-in line the headline's chart draws.
 */
export function periodGain({ currency = primaryCurrency(), period = '1y', accountIds = null, asOf = null, withSeries = false } = {}) {
  const p = GAIN_PERIODS.find((x) => x.key === period);
  if (!p) throw badRequest(`Period is one of ${GAIN_PERIODS.map((x) => x.key).join(', ')}.`);
  if (asOf != null && !isIsoDate(asOf)) throw badRequest('asOf is a date, YYYY-MM-DD.');
  const base = { currency, period: p.key, label: p.long };
  const accounts = loadAccounts(currency, { ids: accountIds });
  if (!accounts.length) return { ...base, available: false, reason: `no ${currency} investment accounts yet` };
  const tracked = accounts.filter((a) => a.history.length);
  if (!tracked.length) return { ...base, available: false, reason: 'no balance history yet — every sync adds a point' };

  // The period is counted back from today (or `asOf`), as Home counts it; it
  // ends at the last reading on or before that day, so a deposit that posted
  // after the last sync isn't read as a loss.
  const day = asOf || today();
  const own = ownSeries(tracked.map((a) => a.id), currency);
  const series = tracked.map((a) => ({ a, own: own.get(a.id).filter((x) => x.date <= day) }))
    .filter((x) => x.own.length);
  if (!series.length) return { ...base, available: false, reason: 'not enough history yet' };
  const end = series.map((x) => x.own[x.own.length - 1].date).sort().pop();
  // "All" opens the day before the first reading, so every account arrives
  // inside it and its opening balance is money in.
  const start = p.from ? p.from(day) : addDays(series.map((x) => x.own[0].date).sort()[0], -1);
  if (start >= end) return { ...base, available: false, reason: 'not enough history yet' };

  const rows = [];
  for (const { a, own: pts } of series) {
    const m = accountMove(pts, a.flows, start, end);
    rows.push({
      id: a.id,
      name: a.name,
      startValue: round2(m.startValue),
      endValue: round2(m.endValue),
      arrived: round2(m.arrived),
      left: round2(m.left),
      contributed: round2(m.contributed),
      withdrawn: round2(m.withdrawn),
      netContributions: round2(m.arrived - m.left + m.contributed - m.withdrawn),
      gain: round2(m.market),
      // What the holdings paid inside the period: part of the gain, not on top.
      income: round2(sumIn(a.income, start, end).reduce((t, r) => t + r.amount, 0)),
      joined: m.joinedOn,
    });
  }
  const sum = (k) => round2(rows.reduce((s, r) => s + r[k], 0));

  // The chart under the headline, over the same accounts and measured the same
  // way, so its last point is the headline: value is what they were worth that
  // day, and money in is that value less the gain so far. An account arriving
  // mid-period steps money in up by what it brought, as the headline counts it.
  const dates = [...new Set([start, ...series.flatMap((x) => x.own.filter((p) => p.date > start && p.date <= end).map((p) => p.date))])].sort();
  const chart = withSeries && dates.map((date) => {
    let value = 0;
    let market = 0;
    for (const { a, own: pts } of series) {
      value += atOrBefore(pts, date)?.value || 0;
      market += accountMove(pts, a.flows, start, date).market;
    }
    return { date, value: round2(value), invested: round2(value - market) };
  });

  return {
    ...base,
    available: true,
    from: start,
    to: end,
    startValue: sum('startValue'),
    endValue: sum('endValue'),
    contributed: sum('contributed'),
    withdrawn: sum('withdrawn'),
    arrived: sum('arrived'),
    left: sum('left'),
    netContributions: sum('netContributions'),
    gain: sum('gain'),
    income: sum('income'),
    accounts: rows,
    joined: rows.filter((r) => r.joined).map((r) => ({ id: r.id, name: r.name, date: r.joined, value: r.arrived })),
    ...(withSeries && { series: chart }),
  };
}

// ---------- target allocation ----------

// The classes a target can be set for. Regions rather than just stocks and bonds,
// because "80% stocks" says nothing about whether those stocks are all in one
// country, and home bias is the drift people most often don't notice.
// `blended` holds funds whose stock/bond split moves by design (target-date
// funds): FinStore doesn't know this year's split, so they are their own class
// rather than a guess at one.
export const CLASSES = {
  us_equity: 'US stocks',
  ca_equity: 'Canadian stocks',
  intl_equity: 'International stocks',
  bonds: 'Bonds',
  blended: 'Blended funds',
  cash: 'Cash',
  other: 'Other',
};
export const CLASS_ORDER = Object.keys(CLASSES);

// What each holding is comes from the securities master (securities.js): a
// fund's own published split by region where it has one (the Canadian
// all-in-one funds), else its class and region — an S&P 500 fund is US stocks,
// a bond fund is bonds, one company's stock is stocks wherever it is listed, a
// target-date fund is a blend. The splits of the seeded all-in-one funds, kept
// as an export so a test can hold them to their stock/bond mix.
export const FUND_CLASS_SPLITS = Object.fromEntries(Object.entries(SEEDS).filter(([, e]) => e.weights).map(([k, e]) => [k, e.weights]));

const DEFAULT_BAND = 5;

/**
 * What one holding is, in classes. Cash is cash; a ticker you assigned a class
 * here for this currency is what you said; otherwise the securities master
 * decides; null is unclassified, and reported as such.
 */
function classesOf(row, overrides, master) {
  if (isCashHolding(row)) return { cash: 1 };
  const sym = symbolOf(row.ticker);
  if (sym && hasKey(overrides, sym) && hasKey(CLASSES, overrides[sym])) return { [overrides[sym]]: 1 };
  return allocationSplit(resolveSecurity(row, master));
}

// Starting points, not recommendations. Each is a well-known shape people
// already use, written per currency because a Canadian portfolio with no
// Canadian stocks and a US one with a slice of them would both be odd defaults.
const PRESETS = {
  USD: [
    { key: 'global-80-20', label: '80/20 global', blurb: 'Stocks across the US and the rest of the world, a fifth in bonds.', targets: { us_equity: 48, intl_equity: 32, bonds: 20 } },
    { key: 'all-in-one', label: 'All-in-one ETF style', blurb: 'All stocks, split the way a global all-equity fund splits them.', targets: { us_equity: 60, intl_equity: 40 } },
    { key: '60-40', label: '60/40', blurb: 'The classic balanced mix: three-fifths stocks, two-fifths bonds.', targets: { us_equity: 36, intl_equity: 24, bonds: 40 } },
  ],
  CAD: [
    { key: 'global-80-20', label: '80/20 global', blurb: 'Stocks across Canada, the US and the rest of the world, a fifth in bonds.', targets: { us_equity: 36, ca_equity: 24, intl_equity: 20, bonds: 20 } },
    { key: 'all-in-one', label: 'All-in-one ETF style', blurb: 'All stocks, split roughly the way VEQT or XEQT splits them.', targets: { us_equity: 45, ca_equity: 30, intl_equity: 25 } },
    { key: '60-40', label: '60/40', blurb: 'The classic balanced mix: three-fifths stocks, two-fifths bonds.', targets: { us_equity: 27, ca_equity: 18, intl_equity: 15, bonds: 40 } },
  ],
};
const presetsFor = (currency) => PRESETS[currency] || PRESETS.USD;

function readConfig(currency) {
  let all = {};
  try { all = JSON.parse(getSetting('allocation_targets') || '{}'); } catch { /* corrupt → nothing set */ }
  const mine = all[currency] || {};
  return {
    targets: mine.targets && Object.keys(mine.targets).length ? mine.targets : null,
    band: Number(mine.band) > 0 ? Number(mine.band) : DEFAULT_BAND,
    preset: mine.preset || null,
    overrides: mine.overrides || {},
  };
}

/** Throws badRequest with a sentence a person can act on; returns the cleaned targets. */
export function validateTargets(targets) {
  if (targets == null || typeof targets !== 'object' || Array.isArray(targets)) throw badRequest('Targets must be a set of percentages by asset class.');
  const clean = {};
  for (const [key, raw] of Object.entries(targets)) {
    if (!hasKey(CLASSES, key)) throw badRequest(`"${key}" isn't an asset class FinStore knows. Use one of: ${CLASS_ORDER.join(', ')}.`);
    if (raw === '' || raw == null) continue;
    const v = Number(raw);
    if (!Number.isFinite(v) || v < 0 || v > 100) throw badRequest(`The target for ${CLASSES[key]} must be between 0 and 100.`);
    if (v > 0) clean[key] = Math.round(v * 100) / 100;
  }
  const sum = Object.values(clean).reduce((s, v) => s + v, 0);
  if (Math.abs(sum - 100) > 0.01) {
    throw badRequest(`Targets add up to ${Math.round(sum * 100) / 100}% — they need to make exactly 100%.`);
  }
  return clean;
}

/**
 * Save targets, the rebalancing band, and any classes you have assigned to
 * tickers FinStore doesn't recognise, for one currency. `targets: null` clears
 * the targets and keeps the rest.
 */
export function saveAllocation({ currency, targets, band, preset, overrides } = {}) {
  if (!/^[A-Z]{3}$/.test(currency || '')) throw badRequest('Say which currency these targets are for.');
  let all = {};
  try { all = JSON.parse(getSetting('allocation_targets') || '{}'); } catch { /* start over */ }
  const cur = all[currency] || {};
  const next = { ...cur };
  if (targets !== undefined) next.targets = targets === null ? null : validateTargets(targets);
  if (band !== undefined) {
    const b = Number(band);
    if (!Number.isFinite(b) || b < 0.5 || b > 50) throw badRequest('The rebalancing band must be between 0.5 and 50 points.');
    next.band = Math.round(b * 10) / 10;
  }
  if (preset !== undefined) {
    if (preset !== null && !presetsFor(currency).some((p) => p.key === preset)) throw badRequest(`Unknown preset "${preset}".`);
    next.preset = preset;
  }
  if (overrides !== undefined) {
    if (overrides === null || typeof overrides !== 'object') throw badRequest('Ticker classes must be a map of ticker to asset class.');
    const o = { ...(cur.overrides || {}) };
    for (const [ticker, cls] of Object.entries(overrides)) {
      const sym = symbolOf(ticker);
      if (!sym) continue;
      if (isReservedKey(sym)) throw badRequest(`"${ticker}" isn't a ticker.`);
      if (cls == null || cls === '') { delete o[sym]; continue; }
      if (!hasKey(CLASSES, cls)) throw badRequest(`"${cls}" isn't an asset class FinStore knows.`);
      o[sym] = cls;
    }
    next.overrides = o;
  }
  all[currency] = next;
  setSetting('allocation_targets', JSON.stringify(all));
  return allocation({ currency });
}

// Blended funds (target-date funds) are their own class because their
// stock/bond split moves by design. Against targets that give that class no
// share, every dollar in one would read as drift to sell — a target-date fund
// that is most of a 401(k) would come back as "sell all of it". So until the
// person sets a target for blended funds they are left out of the arithmetic,
// as an unclassified holding is, and listed so it is clear why.
const leavesOutBlended = (targets) => targets != null && !(Number(targets.blended) > 0);

function loadHoldings(currency, overrides, { leaveOutBlended = false } = {}) {
  const rows = db.prepare(`
    SELECT h.account_id, h.security_id, h.value, h.currency, s.ticker, s.name AS security_name, s.type AS security_type,
           a.name AS account_name, a.subtype
    FROM holdings h
    JOIN securities s ON s.id = h.security_id
    JOIN accounts a ON a.id = h.account_id
    WHERE h.currency = ? AND h.value > 0 AND a.include_in_net_worth != 0 AND a.closed_at IS NULL
    ORDER BY h.value DESC`).all(currency);

  const master = loadMaster();
  const accounts = new Map();
  const byClass = Object.fromEntries(CLASS_ORDER.map((k) => [k, 0]));
  const unclassified = new Map();
  const blendedOut = new Map();   // label → value of blended funds left out (leaveOutBlended)
  const multiFunds = new Set();   // labels of holdings that split across several classes
  let total = 0;

  for (const r of rows) {
    total += r.value;
    if (!accounts.has(r.account_id)) {
      accounts.set(r.account_id, {
        id: r.account_id,
        name: r.account_name,
        ...shelterOf({ subtype: r.subtype, name: r.account_name }),
        value: 0,
        byClass: {},
        funds: {},      // class → [labels of the holdings that give it]
        blended: {},    // class → true when it comes from a fund holding several classes
      });
    }
    const acct = accounts.get(r.account_id);
    acct.value += r.value;
    const split = classesOf(r, overrides, master);
    const label = isCashHolding(r) ? 'cash' : (r.ticker || r.security_name || r.security_id);
    if (!split) {
      const sym = symbolOf(r.ticker) || r.security_id;
      const u = unclassified.get(sym) || { symbol: sym, label, name: r.security_name, value: 0, accounts: [] };
      u.value += r.value;
      if (!u.accounts.includes(r.account_name)) u.accounts.push(r.account_name);
      unclassified.set(sym, u);
      continue;
    }
    const multi = Object.keys(split).length > 1;
    for (const [cls, w] of Object.entries(split)) {
      if (cls === 'blended' && leaveOutBlended) {
        blendedOut.set(label, (blendedOut.get(label) || 0) + r.value * w);
        continue;
      }
      byClass[cls] += r.value * w;
      acct.byClass[cls] = (acct.byClass[cls] || 0) + r.value * w;
      acct.funds[cls] ||= [];
      if (!acct.funds[cls].includes(label)) acct.funds[cls].push(label);
      if (multi) acct.blended[cls] = true;
      if (multi) multiFunds.add(label);
    }
  }
  return {
    total: round2(total),
    byClass,
    accounts: [...accounts.values()],
    unclassified: [...unclassified.values()].map((u) => ({ ...u, value: round2(u.value) })).sort((a, b) => b.value - a.value),
    blendedOut: [...blendedOut].map(([label, value]) => ({ label, value: round2(value) })).sort((a, b) => b.value - a.value),
    multiFunds,
  };
}

function blendedOutNote(list, { rebalancing = false } = {}) {
  if (!list.length) return null;
  const one = list.length === 1;
  return `${list.map((b) => b.label).join(', ')} ${one ? 'is a blended fund' : 'are blended funds'} (a stock/bond mix that moves by design), `
    + `so ${one ? 'it is' : 'they are'} left out of these ${rebalancing ? 'suggestions' : 'percentages'} until you set a target for blended funds. `
    + 'Without one, every dollar in a blended fund would read as drift to sell.';
}

/**
 * Current mix against your targets, for one currency. Percentages are measured
 * over the holdings FinStore can classify; anything it can't is listed with its
 * value and kept out of the arithmetic, because counting it as any class would
 * be a guess and counting it as none would make every target unreachable.
 */
export function allocation({ currency = primaryCurrency() } = {}) {
  const cfg = readConfig(currency);
  const h = loadHoldings(currency, cfg.overrides, { leaveOutBlended: leavesOutBlended(cfg.targets) });
  const classified = round2(Object.values(h.byClass).reduce((s, v) => s + v, 0));
  const base = {
    currency,
    classes: CLASS_ORDER.map((key) => ({ key, label: CLASSES[key] })),
    presets: presetsFor(currency),
    targets: cfg.targets,
    band: cfg.band,
    preset: cfg.preset,
    overrides: cfg.overrides,
  };
  if (!h.total) return { ...base, available: false, reason: `no ${currency} holdings yet` };
  if (!classified) {
    return {
      ...base,
      available: false,
      total: h.total,
      unclassified: h.unclassified,
      blendedLeftOut: h.blendedOut,
      reason: h.blendedOut.length && !h.unclassified.length
        ? `Your ${currency} holdings are all blended funds, which are left out until you set a target for blended funds.`
        : `FinStore doesn't recognise any of your ${currency} holdings yet. Tell it what each one is below and the mix will appear.`,
    };
  }

  const rows = CLASS_ORDER
    .filter((key) => h.byClass[key] > 0.005 || (cfg.targets && cfg.targets[key] > 0))
    .map((key) => {
      const value = round2(h.byClass[key]);
      const pct = round2((value / classified) * 100);
      const targetPct = cfg.targets ? (cfg.targets[key] || 0) : null;
      const driftPts = targetPct == null ? null : round2(pct - targetPct);
      return {
        key,
        label: CLASSES[key],
        value,
        pct,
        targetPct,
        driftPts,
        driftValue: targetPct == null ? null : round2(value - (classified * targetPct) / 100),
        outsideBand: driftPts != null && Math.abs(driftPts) > cfg.band,
      };
    });

  const notes = [];
  if (h.unclassified.length) {
    notes.push(`${h.unclassified.map((u) => u.label).join(', ')} ${h.unclassified.length === 1 ? 'isn’t' : 'aren’t'} classified by region yet, so `
      + `${h.unclassified.length === 1 ? 'it is' : 'they are'} left out of these percentages rather than guessed at. Tell FinStore what `
      + `${h.unclassified.length === 1 ? 'it is' : 'each one is'} and ${h.unclassified.length === 1 ? 'it counts' : 'they count'}.`);
  }
  const leftOut = blendedOutNote(h.blendedOut);
  if (leftOut) notes.push(leftOut);
  const allInOne = [...h.multiFunds].filter((l) => !cfg.overrides[symbolOf(l)]);
  if (allInOne.length) {
    notes.push(`${allInOne.join(', ')} ${allInOne.length === 1 ? 'is' : 'are'} split by region at ${allInOne.length === 1 ? 'its' : 'their'} published `
      + 'target mix, rounded. The fund’s own factsheet is the authority on what it holds today.');
  }
  notes.push(`Measured over the ${currency} holdings FinStore has line by line. An account kept as a single balance has no `
    + 'lines to sort into classes, so it is not in these figures.');

  const overridden = Object.keys(cfg.overrides).filter((s) => cfg.overrides[s]);
  return {
    ...base,
    available: true,
    total: h.total,
    classifiedTotal: classified,
    hasTargets: !!cfg.targets,
    rows,
    maxDriftPts: cfg.targets ? Math.max(...rows.map((r) => Math.abs(r.driftPts))) : null,
    needsRebalance: rows.some((r) => r.outsideBand),
    unclassified: h.unclassified,
    unclassifiedCount: h.unclassified.length,
    blendedLeftOut: h.blendedOut,
    assigned: overridden.map((s) => ({ symbol: s, cls: cfg.overrides[s], label: CLASSES[cfg.overrides[s]] })),
    accounts: h.accounts.map((a) => ({ id: a.id, name: a.name, sheltered: a.sheltered, shelter: a.shelter, value: round2(a.value) })),
    notes,
  };
}

/**
 * Split new money across classes without selling anything: fill the largest
 * gaps first, raising the most underweight class until it meets the next one,
 * then both together, and so on — the order that shrinks the worst drift fastest
 * for every dollar. Gaps are measured against the portfolio as it will be AFTER
 * the money lands, so the amounts always add up to exactly the money in hand.
 */
export function splitNewMoney(current, targets, amount) {
  const total = Object.values(current).reduce((s, v) => s + v, 0) + amount;
  const gaps = Object.entries(targets)
    .map(([key, pct]) => [key, Math.max(0, (total * pct) / 100 - (current[key] || 0))])
    .filter(([, g]) => g > 1e-9)
    .sort((a, b) => b[1] - a[1]);
  const buys = {};
  if (!gaps.length || amount <= 0) return buys;
  let level = 0;
  let cum = 0;
  for (let k = 0; k < gaps.length; k++) {
    cum += gaps[k][1];
    const L = (cum - amount) / (k + 1);
    const next = k + 1 < gaps.length ? gaps[k + 1][1] : 0;
    if (L >= next) { level = Math.max(0, L); break; }
  }
  for (const [key, g] of gaps) if (g > level) buys[key] = g - level;
  // Round to cents and hand the rounding remainder to the largest buy, so what
  // is shown adds up to what was typed.
  const keys = Object.keys(buys);
  for (const k of keys) buys[k] = round2(buys[k]);
  const diff = round2(amount - keys.reduce((s, k) => s + buys[k], 0));
  if (keys.length && diff) buys[keys[0]] = round2(buys[keys[0]] + diff);
  return buys;
}

const sheltersFirst = (a, b) => (a.sheltered === b.sheltered ? 0 : a.sheltered ? -1 : 1);

/**
 * Rebalancing suggestions for one currency.
 *
 * mode 'new-money' (the default): buys only, from `amount`. Nothing is sold, so
 * nothing is realised for tax.
 * mode 'full': buys and sells to land every class on target, plus `amount` if
 * given. Sells are taken from tax-sheltered accounts first, where selling costs
 * nothing at tax time, and the proceeds are spent in the account they came from
 * — money can't move between accounts without a withdrawal, and a TFSA or IRA
 * withdrawal has rules of its own.
 */
export function rebalance({ currency = primaryCurrency(), amount = 0, mode = 'new-money' } = {}) {
  if (!['new-money', 'full'].includes(mode)) throw badRequest('Mode must be "new-money" or "full".');
  const amt = Number(amount ?? 0);
  if (!Number.isFinite(amt) || amt < 0) throw badRequest('The amount to invest must be zero or more.');
  if (mode === 'new-money' && !(amt > 0)) throw badRequest('Enter an amount to invest.');

  const cfg = readConfig(currency);
  if (!cfg.targets) throw badRequest(`Set target percentages for ${currency} first.`);
  const h = loadHoldings(currency, cfg.overrides, { leaveOutBlended: leavesOutBlended(cfg.targets) });
  const current = Object.fromEntries(CLASS_ORDER.map((k) => [k, h.byClass[k] || 0]));
  const classified = Object.values(current).reduce((s, v) => s + v, 0);
  if (!classified && !amt) throw badRequest(`Nothing in ${currency} that FinStore can sort into classes yet.`);

  const heldIn = (cls) => h.accounts
    .filter((a) => (a.byClass[cls] || 0) > 0.005)
    .sort((a, b) => sheltersFirst(a, b) || (b.byClass[cls] - a.byClass[cls]))
    .map((a) => ({ accountId: a.id, name: a.name, sheltered: a.sheltered, shelter: a.shelter, funds: a.funds[cls] || [] }));

  const trades = [];
  const notes = [];

  let fromCash = 0;
  if (mode === 'new-money') {
    // Cash already sitting uninvested in the accounts is money to invest too, and
    // often it is the very money being typed in: a deposit lands as cash and
    // waits to be spent. Counting it once as a cash holding and again as new
    // money planned around money that isn't there. So the cash above its own
    // target is spent first, as part of the amount, and only the rest needs to
    // come in. The cash target is measured on the portfolio as it will be once
    // the new part has arrived: c − u = p·(total + amount − u), solved for u.
    const p = (cfg.targets.cash || 0) / 100;
    const spare = p >= 1 ? 0 : (current.cash - p * (classified + amt)) / (1 - p);
    fromCash = round2(Math.min(amt, Math.max(0, spare)));
    if (fromCash > 0) {
      const legs = [];
      let left = fromCash;
      for (const a of [...h.accounts].sort((x, y) => (y.byClass.cash || 0) - (x.byClass.cash || 0))) {
        const take = round2(Math.min(left, a.byClass.cash || 0));
        if (take <= 0) continue;
        legs.push({ accountId: a.id, name: a.name, sheltered: a.sheltered, shelter: a.shelter, amount: take });
        left = round2(left - take);
      }
      trades.push({ key: 'cash', label: CLASSES.cash, action: 'use', amount: fromCash, legs });
    }
    const buys = splitNewMoney({ ...current, cash: current.cash - fromCash }, cfg.targets, amt);
    for (const key of CLASS_ORDER) {
      if (!(buys[key] > 0)) continue;
      trades.push({ key, label: CLASSES[key], action: 'buy', amount: buys[key], legs: [], heldIn: heldIn(key) });
    }
    notes.push('Nothing is sold, so nothing is realised for tax. If the money is not enough to reach every target, it goes '
      + 'to the classes furthest below theirs first.');
    if (fromCash > 0) {
      notes.push('Cash already sitting uninvested in your accounts is spent first, as part of the amount you entered, '
        + 'so only the rest needs to be deposited. It is not added on top: the same dollars would otherwise be counted '
        + 'once as cash you hold and again as money to invest.');
    }
  } else {
    const after = classified + amt;
    const delta = Object.fromEntries(CLASS_ORDER.map((k) => [k, (after * (cfg.targets[k] || 0)) / 100 - current[k]]));
    const sold = new Map(); // `${accountId}:${cls}` → amount already sold
    const proceeds = new Map(); // accountId → cash freed up

    const sells = CLASS_ORDER.filter((k) => delta[k] < -0.005).sort((a, b) => delta[a] - delta[b]);
    for (const key of sells) {
      let need = -delta[key];
      const legs = [];
      for (const a of [...h.accounts].sort((x, y) => sheltersFirst(x, y) || ((y.byClass[key] || 0) - (x.byClass[key] || 0)))) {
        const room = (a.byClass[key] || 0) - (sold.get(`${a.id}:${key}`) || 0);
        if (room <= 0.005 || need <= 0.005) continue;
        const take = Math.min(room, need);
        need -= take;
        sold.set(`${a.id}:${key}`, (sold.get(`${a.id}:${key}`) || 0) + take);
        proceeds.set(a.id, (proceeds.get(a.id) || 0) + take);
        legs.push({
          accountId: a.id, name: a.name, sheltered: a.sheltered, shelter: a.shelter, amount: round2(take),
          funds: a.funds[key] || [], blended: !!a.blended[key],
          // Spending cash realises nothing; selling a holding in a taxable
          // account can.
          realisesGains: !a.sheltered && key !== 'cash',
        });
      }
      trades.push({ key, label: CLASSES[key], action: key === 'cash' ? 'use' : 'sell', amount: round2(-delta[key]), legs });
    }

    const buyNeed = Object.fromEntries(CLASS_ORDER.filter((k) => delta[k] > 0.005).map((k) => [k, delta[k]]));
    const buyLegs = Object.fromEntries(Object.keys(buyNeed).map((k) => [k, []]));
    const fund = (accountId, name, sheltered, shelter, money, prefer) => {
      let left = money;
      // Spend in the account where the money is, and within it, on classes the
      // account already holds a fund for before anything it would need a new
      // fund for; then largest remaining need first.
      while (left > 0.005) {
        const open = Object.keys(buyNeed).filter((k) => buyNeed[k] > 0.005);
        if (!open.length) break;
        open.sort((a, b) => ((prefer?.[b] ? 1 : 0) - (prefer?.[a] ? 1 : 0)) || (buyNeed[b] - buyNeed[a]));
        const key = open[0];
        const take = Math.min(left, buyNeed[key]);
        buyNeed[key] -= take;
        left -= take;
        buyLegs[key].push({ accountId, name, sheltered, shelter, amount: round2(take) });
      }
    };
    const byId = new Map(h.accounts.map((a) => [a.id, a]));
    for (const [id, money] of [...proceeds].sort((x, y) => sheltersFirst(byId.get(x[0]), byId.get(y[0])))) {
      const a = byId.get(id);
      fund(a.id, a.name, a.sheltered, a.shelter, money, a.byClass);
    }
    if (amt > 0) fund(null, 'New money', null, null, amt, null);

    for (const key of CLASS_ORDER) {
      if (!buyLegs[key]) continue;
      // Merge legs landing in the same account.
      const merged = new Map();
      for (const l of buyLegs[key]) {
        const m = merged.get(l.accountId) || { ...l, amount: 0 };
        m.amount = round2(m.amount + l.amount);
        merged.set(l.accountId, m);
      }
      trades.push({ key, label: CLASSES[key], action: key === 'cash' ? 'keep' : 'buy', amount: round2(delta[key]), legs: [...merged.values()], heldIn: heldIn(key) });
    }

    const taxable = trades.flatMap((t) => t.legs.filter((l) => l.realisesGains).map((l) => l.name));
    if (taxable.length) {
      notes.push(`Selling in ${[...new Set(taxable)].join(' and ')} can realise a capital gain, and a tax bill with it. `
        + 'Accounts like a TFSA, RRSP, FHSA, 401(k), IRA or HSA are the cheapest place to rebalance, so sells are taken from '
        + 'those first wherever they hold the class; what is left had nowhere sheltered to come from.');
    } else if (sells.length) {
      notes.push('Every sell here falls inside a tax-sheltered account or is cash being spent, so none of it realises a gain.');
    }
    const blendedSells = trades.flatMap((t) => t.legs.filter((l) => l.blended).flatMap((l) => l.funds.filter((f) => h.multiFunds.has(f))));
    if (blendedSells.length) {
      notes.push(`${[...new Set(blendedSells)].join(', ')} holds several classes in one fund, so selling part of it sells all of them `
        + 'together. The result will land near the targets rather than exactly on them.');
    }
    notes.push('Proceeds are spent in the account they came from: moving money between accounts means a withdrawal, '
      + 'and withdrawals from sheltered accounts have rules of their own.');
  }

  // Where every class lands once the suggestion is followed.
  const moved = Object.fromEntries(CLASS_ORDER.map((k) => [k, 0]));
  for (const t of trades) moved[t.key] += ['sell', 'use'].includes(t.action) ? -t.amount : t.amount;
  // Sells and the buys they fund cancel; what is left is the money that arrives.
  const afterTotal = classified + CLASS_ORDER.reduce((s, k) => s + moved[k], 0);
  const after = CLASS_ORDER
    .filter((k) => current[k] > 0.005 || cfg.targets[k] > 0 || moved[k])
    .map((k) => {
      const value = round2(current[k] + moved[k]);
      const pct = afterTotal ? round2((value / afterTotal) * 100) : 0;
      const targetPct = cfg.targets[k] || 0;
      return { key: k, label: CLASSES[k], value, pct, targetPct, driftPts: round2(pct - targetPct), outsideBand: Math.abs(pct - targetPct) > cfg.band };
    });

  const leftOut = blendedOutNote(h.blendedOut, { rebalancing: true });
  if (leftOut) notes.push(leftOut);
  if (h.unclassified.length) {
    notes.push(`${h.unclassified.map((u) => u.label).join(', ')} ${h.unclassified.length === 1 ? 'is' : 'are'} left exactly as `
      + `${h.unclassified.length === 1 ? 'it is' : 'they are'} — FinStore can't rebalance what it can't classify.`);
  }

  return {
    currency, mode, amount: round2(amt), band: cfg.band,
    // How much of the amount comes out of cash already held, and how much has to
    // be deposited — the two always add up to the amount.
    fromCash, newMoney: round2(amt - fromCash),
    trades, after, notes,
    blendedLeftOut: h.blendedOut,
  };
}
