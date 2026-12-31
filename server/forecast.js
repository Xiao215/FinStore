import db from './db.js';
import { detectStreams, upcoming, streamMatches, spendingAccountSql } from './recurring.js';
import {
  round2, median, today, addDays, daysBetween, lastWholeMonths, firstWholeMonth,
} from './analytics.js';
import { carryForwardSeries } from './series.js';
import { cashBuffer } from './cashbuffer.js';
import { cardDue } from './liabilities.js';

// Where the chequing account is headed.
//
// Two forces move it: the scheduled ones (rent, payroll, the card autopay) which
// recurring.js can name and date, and everything else — groceries, a taxi, a
// birthday present — which is unpredictable individually but stubbornly
// consistent in aggregate. Modelling only the first gives a balance that climbs
// forever; modelling only the second smears rent across thirty days and hides
// the day the balance actually dips. So: dated events on top of a daily drift.

const DAY = 30.4375;

// The accounts money is spent from: role 'spending' (classify.js), so savings,
// brokerage and cards stay out. An account the person left out of net worth
// (include_in_net_worth = 0) still counts here: whether it belongs in a
// net-worth total says nothing about whether its money can be spent this week.
function cashAccounts(currency) {
  return db.prepare(`
    SELECT a.id, a.name, a.balance_current, a.balance_available FROM accounts a
    WHERE a.currency = ? AND a.closed_at IS NULL AND ${spendingAccountSql('a')}
    ORDER BY a.id`).all(currency);
}

// Everything that moved through the chequing account and was NOT part of a
// recurring stream, per whole month. Median across months is the drift rate: it
// survives the month you bought a laptop, which a mean would bake into every
// future day.
function baselineDrift(currency, streams, { months = 3, asOf = today() } = {}) {
  const window = lastWholeMonths(months, asOf);
  const rows = db.prepare(`
    SELECT t.date, t.name, t.merchant, t.merchant_key, t.amount, t.currency, substr(t.date, 1, 7) AS month
    FROM transactions t JOIN accounts a ON a.id = t.account_id
    WHERE ${spendingAccountSql('a')} AND t.currency = ? AND t.pending = 0 AND t.split_of IS NULL
      AND (t.excluded = 0 OR EXISTS (SELECT 1 FROM transactions p WHERE p.split_of = t.id))
      AND COALESCE(t.kind, '') <> 'ignore'
      AND substr(t.date, 1, 7) IN (${window.map(() => '?').join(',')})`).all(currency, ...window);

  // A row that belongs to a scheduled stream is already a dated event; the
  // rest is drift. Matched by merchant AND amount band, so a one-off purchase
  // at a merchant you also subscribe to still counts as drift.
  const loose = rows.filter((r) => !streams.some((s) => streamMatches(s, r)));

  // A drift rate repeats every single day of the projection, so one exceptional
  // item — a $15k transfer into a brokerage, a car deposit — would quietly claim
  // it happens every month. Trim the tail, but only when there IS a tail: the cut
  // applies solely if the 95th percentile sits far above the typical transaction,
  // which is what a genuinely lumpy one-off looks like and a steady month doesn't.
  const magnitudes = loose.map((r) => Math.abs(r.amount)).sort((a, b) => a - b);
  const p95 = magnitudes.length ? magnitudes[Math.min(magnitudes.length - 1, Math.floor(magnitudes.length * 0.95))] : 0;
  const typical = median(magnitudes);
  const cut = typical > 0 && p95 >= typical * 4 ? p95 : Infinity;
  const oneOffs = [];

  const byMonth = new Map(window.map((m) => [m, { in: 0, out: 0 }]));
  for (const r of loose) {
    const dir = r.amount >= 0 ? 'out' : 'in';
    const b = byMonth.get(r.month);
    if (!b) continue;
    if (Math.abs(r.amount) > cut) {
      oneOffs.push({ date: r.date, name: r.merchant || r.name, amount: round2(Math.abs(r.amount)), direction: dir });
      continue;
    }
    if (dir === 'out') b.out += r.amount; else b.in += -r.amount;
  }
  // Months before the data starts would otherwise contribute a fake $0 month and
  // halve the estimate.
  // A ledger that starts mid-month only has part of that month, so it doesn't
  // count either.
  const firstRow = rows.map((r) => r.month).sort()[0];
  const whole = firstWholeMonth(currency);
  const usable = !rows.length || !whole ? [] : window.filter((m) => m >= firstRow && m >= whole);
  const monthlyOut = median(usable.map((m) => byMonth.get(m).out));
  const monthlyIn = median(usable.map((m) => byMonth.get(m).in));
  return {
    monthlyOut: round2(monthlyOut),
    monthlyIn: round2(monthlyIn),
    perDay: round2((monthlyIn - monthlyOut) / DAY),
    monthsUsed: usable.length,
    // Surfaced, not swallowed: the projection is deliberately ignoring these, and
    // the user is the only one who knows whether another is coming.
    excluded: oneOffs.sort((a, b) => b.amount - a.amount).slice(0, 5),
    excludedTotal: round2(oneOffs.reduce((s, o) => s + (o.direction === 'out' ? o.amount : -o.amount), 0)),
  };
}

/**
 * Project the cash balance forward.
 * Returns past actuals and future projection in one series so a chart can draw
 * the join, plus the dated events driving it.
 */
export function cashForecast({ currency = 'USD', days = 60, asOf = today(), history = 45 } = {}) {
  const accts = cashAccounts(currency);
  if (!accts.length) return { available: false, reason: 'no spending accounts in this currency', currency };

  const startBalance = round2(accts.reduce((s, a) => s + a.balance_current, 0));
  const streams = detectStreams({ scope: 'cash', asOf }).filter((s) => s.currency === currency);
  const drift = baselineDrift(currency, streams, { asOf });
  const events = upcoming({ within: days, asOf, scope: 'cash' }).filter((e) => e.currency === currency);

  // Past actuals for context — the projection should visibly continue a line the
  // user already recognises, not appear out of nowhere.
  const past = carryForwardSeries(accts.map((a) => a.id))
    .filter((p) => p.date >= addDays(asOf, -history) && p.date <= asOf)
    .map((p) => ({ date: p.date, actual: p.value }));

  const byDate = new Map();
  for (const e of events) {
    if (!byDate.has(e.date)) byDate.set(e.date, []);
    byDate.get(e.date).push(e);
  }

  const points = [];
  let balance = startBalance;
  const dated = [];
  for (let i = 0; i <= days; i++) {
    const date = addDays(asOf, i);
    // No drift on day zero — today's balance is already observed — but today's
    // events still land: upcoming() dates a bill that's due today, or one that
    // is running late, to today precisely so it isn't dropped. Skipping day zero
    // here used to drop it anyway, and the low point came out too high.
    if (i > 0) balance += drift.perDay;
    for (const e of byDate.get(date) || []) {
      balance += e.direction === 'in' ? e.amount : -e.amount;
      dated.push({ ...e, balanceAfter: round2(balance) });
    }
    points.push({ date, projected: round2(balance) });
  }

  // The number worth acting on is not the end balance but the dip on the way
  // there — the day rent and the card payment land before payday.
  const within30 = points.filter((p) => p.date <= addDays(asOf, 30));
  const low = within30.reduce((m, p) => (p.projected < m.projected ? p : m), within30[0]);
  const sum = (dir, n) => round2(events
    .filter((e) => e.direction === dir && e.date <= addDays(asOf, n))
    .reduce((s, e) => s + e.amount, 0));

  return {
    available: true,
    currency,
    asOf,
    startBalance,
    accounts: accts.map((a) => ({ id: a.id, name: a.name })),
    days,
    // One array: actuals carry `actual`, projection carries `projected`, and the
    // day they meet carries both so the two lines touch instead of jumping.
    series: [
      ...past.map((p) => (p.date === asOf ? { ...p, projected: points[0].projected } : p)),
      ...points.slice(past.some((p) => p.date === asOf) ? 1 : 0),
    ],
    events: dated,
    drift,
    incomeNext30: sum('in', 30),
    billsNext30: sum('out', 30),
    low: { date: low.date, balance: low.projected },
    endBalance: round2(balance),
    // A detected stream the person also added by hand is one bill, not two.
    streams: {
      income: streams.filter((s) => s.direction === 'in' && s.status === 'active' && !s.coveredBy).length,
      bills: streams.filter((s) => s.direction === 'out' && s.status === 'active' && !s.coveredBy).length,
    },
    // Everything here is an estimate; the UI should say how much to trust it.
    confidence: streams.length === 0 ? 'none'
      : drift.monthsUsed >= 3 && streams.length >= 3 ? 'good'
        : 'thin',
  };
}

// The same forecast cut to a shorter horizon: what cashForecast({ days })
// would have returned, without running it again. /api/forecast computes one
// forecast long enough for safe to spend (45 days) and shows a shorter one
// from it when asked.
export function trimForecast(f, days) {
  if (!f.available || days >= f.days) return f;
  const end = addDays(f.asOf, days);
  const in30 = addDays(f.asOf, Math.min(30, days));
  const series = f.series.filter((p) => p.date <= end);
  const events = f.events.filter((e) => e.date <= end);
  const ahead = series.filter((p) => p.projected != null && p.date >= f.asOf);
  const window = ahead.filter((p) => p.date <= in30);
  const low = window.reduce((m, p) => (p.projected < m.projected ? p : m), window[0]);
  const sum = (dir) => round2(events.filter((e) => e.direction === dir && e.date <= in30).reduce((s, e) => s + e.amount, 0));
  return {
    ...f, days, series, events,
    low: { date: low.date, balance: low.projected },
    endBalance: ahead[ahead.length - 1].projected,
    incomeNext30: sum('in'),
    billsNext30: sum('out'),
  };
}

// ---------- the cash buffer ----------
// Kept in cashbuffer.js, which profile.js reads without loading the forecast
// (and the series it draws on); exported from here as before.
export { DEFAULT_BUFFER, MAX_BUFFER, cashBuffer, setCashBuffer } from './cashbuffer.js';

// Which credit card each card-payment stream pays, from the pairs classify.js
// made: the chequing leg's merchant key → the card account on the other leg.
function cardsPaidBy(currency, asOf) {
  const map = new Map();
  const rows = db.prepare(`
    SELECT DISTINCT t.merchant_key AS key, o.account_id AS card
    FROM transactions t
    JOIN transactions o ON o.pair_id = t.pair_id AND o.id <> t.id
    JOIN accounts c ON c.id = o.account_id
    WHERE t.kind = 'card_payment' AND t.amount > 0 AND t.currency = ? AND t.pair_id IS NOT NULL
      AND COALESCE(c.role, c.type) = 'credit' AND t.date >= date(?, '-6 months')`).all(currency, asOf);
  for (const r of rows) {
    if (!r.key) continue;
    if (!map.has(r.key)) map.set(r.key, new Set());
    map.get(r.key).add(r.card);
  }
  return map;
}

// "Can I afford this?" in the only terms that matter: what is in the spending
// accounts now, less what has to leave them before the next pay deposit, less
// the buffer.
//
//   cash       available balance of the role-'spending' accounts (current where
//              the bank gives no available figure): holds and pending debits
//              are already out of it
//   bills      scheduled payments out dated on or before the next payday,
//              card payments excepted
//   cards      for each credit card: its balance, when its payment falls on or
//              before payday; a card with no payment schedule FinStore can see
//              is counted too, since when it's due can't be told. The whole
//              current balance, not a typical autopay: this month's payment is
//              what's owed, not what was owed last month. Where the bank sends
//              a due date and statement (or the person typed a due date), those
//              decide instead: the statement balance less what's been paid
//              since, or the minimum for someone who carries a balance
//              (liabilities.js cardDue).
//   until      the next deposit of a pay stream (salary: true in recurring.js) —
//              not interest, not a transfer in, not a refund
//
// No pay stream, or nothing scheduled at all: no figure (amount null), with the
// reason. A guess at "safe" without knowing when money next arrives is worse
// than none.
//
// `forecast`, when the caller already has one for this currency and day that
// looks at least 45 days ahead, is used instead of projecting again.
export function safeToSpend({ currency = 'USD', asOf = today(), buffer = null, forecast = null } = {}) {
  const f = forecast && forecast.available && forecast.currency === currency && forecast.asOf === asOf && forecast.days >= 45
    ? forecast
    : cashForecast({ currency, days: 45, asOf });
  if (!f.available) return f;
  const setting = cashBuffer();
  const buf = buffer ?? setting.amount;
  const accts = cashAccounts(currency);
  const cash = round2(accts.reduce((s, a) => s + (a.balance_available ?? a.balance_current), 0));
  const base = {
    available: true,
    currency,
    asOf,
    buffer: buf,
    bufferIsDefault: buffer == null && setting.isDefault,
    cash,
    accounts: accts.map((a) => ({ id: a.id, name: a.name, balance: round2(a.balance_available ?? a.balance_current) })),
  };
  const hidden = (reason) => ({
    ...base, amount: null, hidden: true, reason, confidence: 'none',
    until: null, nextIncome: null, trough: null, bills: [], billsDue: 0, cards: [], cardsDue: 0, shortfall: 0,
  });
  if (f.confidence === 'none') return hidden('No repeating pay or bills found yet, so there is nothing to plan to.');
  const nextIn = f.events.find((e) => e.direction === 'in' && e.salary);
  if (!nextIn) return hidden('No regular pay deposit found in these accounts, so there is no payday to count to.');
  const until = nextIn.date;

  const paidBy = cardsPaidBy(currency, asOf);
  const cardOf = (e) => (e.kind === 'card_payment' && e.merchantKey ? paidBy.get(e.merchantKey) : null);
  const dueBy = new Map(); // card id → first payment date in the window
  // `cash` is the AVAILABLE balance, which has already taken out what is
  // pending. A bill sitting pending is in there; the stream (read from posted
  // rows only) still shows it as due, and counting it again took a whole rent
  // off "safe to spend" for the days it was pending. Each pending charge
  // stands for one occurrence of a matching bill near its date.
  const withAvailable = accts.filter((a) => a.balance_available != null).map((a) => a.id);
  const pendingOut = withAvailable.length ? db.prepare(`
    SELECT merchant_key, amount, date FROM transactions
    WHERE pending = 1 AND amount > 0 AND currency = ? AND merchant_key IS NOT NULL
      AND account_id IN (${withAvailable.map(() => '?').join(',')})`).all(currency, ...withAvailable) : [];
  const alreadyOut = (e) => {
    const i = pendingOut.findIndex((r) => r.merchant_key === e.merchantKey
      && Math.abs(r.amount - e.amount) <= Math.max(1, e.amount * (e.variable ? 0.5 : 0.25))
      && Math.abs(daysBetween(r.date, e.due || e.date)) <= 7);
    if (i < 0) return false;
    pendingOut.splice(i, 1);
    return true;
  };
  const pendingCardPaid = new Map();
  const bills = [];
  for (const e of f.events) {
    if (e.direction !== 'out') continue;
    const cards = cardOf(e);
    const pendingHit = e.merchantKey ? alreadyOut(e) : false;
    if (cards?.size) {
      for (const id of cards) {
        if (!dueBy.has(id) || e.date < dueBy.get(id)) dueBy.set(id, e.date);
        // If this card payment is already pending out of chequing, balance_available
        // already reflects it; reduce the card's remaining owed so it isn't
        // subtracted a second time.
        if (pendingHit && cards.size === 1) {
          pendingCardPaid.set(id, (pendingCardPaid.get(id) || 0) + e.amount);
        }
      }
      continue;
    }
    if (pendingHit) continue;
    if (e.date <= until) bills.push({ date: e.date, merchant: e.merchant, amount: e.amount, variable: e.variable, late: !!e.late, source: e.source });
  }
  // A card the person left out of net worth (a parent's card they can see)
  // is not theirs to pay, so it is not held back from their cash either.
  const cards = db.prepare(`
    SELECT id, name, balance_current FROM accounts
    WHERE currency = ? AND closed_at IS NULL AND COALESCE(role, type) = 'credit' AND balance_current > 0
      AND include_in_net_worth != 0
    ORDER BY id`).all(currency).map((c) => {
    const known = cardDue(c, asOf);
    const due = known?.dueDate || dueBy.get(c.id) || null;
    const counted = !due || due <= until;
    const baseOwed = known ? known.amount : round2(c.balance_current);
    const pendingDeduct = pendingCardPaid.get(c.id) || 0;
    const owed = round2(Math.max(0, baseOwed - pendingDeduct));
    return {
      id: c.id, name: c.name, balance: round2(c.balance_current), dueDate: due, counted,
      // What is held back for it, and whether the bank's (or the person's)
      // due date decided that rather than the payment history.
      owed,
      dueFrom: known ? known.source : due ? 'history' : null,
      basis: known ? known.basis : 'balance',
      why: !due ? 'no payment schedule found' : counted ? 'paid before payday' : 'paid after payday',
    };
  });
  const billsDue = round2(bills.reduce((s, b) => s + b.amount, 0));
  const cardsDue = round2(cards.filter((c) => c.counted).reduce((s, c) => s + c.owed, 0));
  const left = round2(cash - billsDue - cardsDue - buf);

  // The projected low point before payday, kept for older readers.
  const before = f.series.filter((p) => p.projected != null && p.date <= until);
  const trough = before.reduce((m, p) => (p.projected < m.projected ? p : m), before[0]);
  return {
    ...base,
    hidden: false,
    reason: null,
    confidence: f.confidence,
    until,
    nextIncome: { date: nextIn.date, amount: nextIn.amount, merchant: nextIn.merchant },
    bills,
    billsDue,
    cards,
    cardsDue,
    trough: trough ? { date: trough.date, balance: trough.projected } : null,
    // Spend beyond this and the buffer is gone before payday.
    amount: Math.max(0, left),
    shortfall: left < 0 ? round2(-left) : 0,
  };
}
