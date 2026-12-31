import db from './db.js';
import {
  median, daysBetween as days, addDays, round2, today as localToday, spendFilter, NON_SPEND_CATEGORIES,
  daysInMonth, incomeKind,
} from './analytics.js';
import { billOverlay, namesMatch } from './bills.js';

// Recurring-charge detection.
//
// Everything forward-looking in FinStore — upcoming bills, the cash-flow
// forecast, "your subscription went up" — rests on one question: which of these
// transactions is a repeating commitment rather than a one-off? Plaid sells an
// answer (the Recurring Transactions product, billed per account); this derives
// it locally from transactions already on disk, which costs nothing and works
// the same in demo mode.
//
// The shape of the answer: group by merchant and amount band, look at the GAPS
// between charges, and accept a stream when most of those gaps fit one named
// cadence. Real bank data is never perfectly regular — a skipped month, an
// off-cycle pay deposit, a bill paid early because the 1st was a Sunday — so a
// stream is judged on the majority of its gaps, not on every one of them.
// What the person said about a stream (bills.js) is applied on top.

// ---------- merchant normalization ----------
// Bank descriptors carry per-charge junk — Zelle confirmation codes, PPD ids,
// store numbers, dates. Left alone, every charge from the same merchant lands in
// its own group and nothing ever looks recurring.
const NOISE = /\b(?:ppd|ccd|id|ach|pos|purchase|payment|recurring|autopay|auto pay|debit|card|xxxx|x{2,})\b/gi;

// Payment apps and bank transfers to people. The descriptor names the app; the
// person, when the bank includes them, follows.
export const P2P = /\b(zelle|interac|e-?transfer|etransfer|venmo|cash ?app|paypal|wise|remitly|wealthsimple cash|send money|payment from|payment to|transfer (from|to))\b/i;
// Only the rails people use to pay each other — not PayPal or "payment to",
// which merchants use too ("PAYPAL *NETFLIX", "Payment to Chase Card").
export const PERSON_RAIL = /\b(zelle|venmo|cash ?app|interac|e-?transfer|etransfer|wealthsimple cash|send money)\b/i;
// The words around the person's name in a payment-app descriptor. Kept, they
// fill the four-word key ("interac e transfer to") and every recipient
// collapses into one merchant.
const P2P_FILLER = new Set(['e', 'transfer', 'to', 'from', 'sent', 'received', 'send', 'money', 'request', 'autodeposit', 'deposit', 'the']);

const baseKey = (name) => {
  let s = String(name || '').toLowerCase();
  s = s.replace(/[#*]/g, ' ');
  s = s.replace(/\b[a-z]*\d[a-z0-9]*\b/g, ' '); // any token containing a digit: ids, store numbers, dates
  s = s.replace(NOISE, ' ');
  return s.replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
};

export function merchantKey(name) {
  const words = baseKey(name).split(' ').filter(Boolean);
  // Long descriptors keep their first words — enough to identify the
  // counterparty, short enough to survive a changed suffix. A payment to a
  // person keeps the app and the person.
  const kept = P2P.test(String(name || '')) ? words.filter((w) => !P2P_FILLER.has(w)) : words;
  return kept.slice(0, 4).join(' ');
}

// A payment-app key that names no one ("interac", "zelle"): every unnamed
// e-transfer shares it, in both directions, so a rule on it would sweep up rent,
// a friend's repayment and a refund alike.
const RAIL_WORDS = new Set(['zelle', 'interac', 'etransfer', 'venmo', 'cash', 'app', 'paypal', 'wise', 'remitly', 'wealthsimple', 'payment']);
export const isBareRailKey = (key) => !!key && key.split(' ').every((w) => RAIL_WORDS.has(w) || P2P_FILLER.has(w));

// The key before payment-app recipients were kept apart. Rules made then are
// stored under it; rules.js moves them to the new key.
export const legacyMerchantKey = (name) => baseKey(name).split(' ').slice(0, 4).join(' ');

// Bank descriptors are written for reconciliation, not for reading: "ACME PAYROLL
// PPD ID: 9876543210" names a real stream badly. The normalized key
// already holds the meaningful words, so a name that carries obvious machine
// junk gets rebuilt from it; a name that reads fine is left exactly as the bank
// wrote it.
const ACRONYMS = new Set(['llc', 'inc', 'ltd', 'usa', 'atm', 'irs', 'hsa', 'ira', 'uk', 'us', 'tv', 'nyc']);
const titleCase = (s) => s.split(' ').filter(Boolean)
  .map((w) => (ACRONYMS.has(w) ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1)))
  .join(' ');

export function prettyName(raw, key) {
  const s = String(raw || '').trim();
  const junky = /\b[a-z]*\d[a-z0-9]{4,}\b/i.test(s) || /\b(ppd|ccd)\b/i.test(s) || s.length > 34;
  if (!junky || !key) return s;
  return titleCase(key) || s;
}

// ---------- cadence ----------
// Named cadences with the gap range one period may take. A gap of two or three
// periods is a skipped charge (up to `skips` periods), a gap shorter than one is
// an extra event between two on-rhythm ones. perYear is what "monthly" is
// computed from: a monthly bill is its amount a month, not amount × 30.44 ÷ the
// last gap (which made a $100 bill read $98.19 after a 31-day month).
// `long` cadences need more than a year to show three charges, so they are
// fitted on the long window (LONG_MONTHS).
export const CADENCES = [
  { key: 'weekly', label: 'weekly', days: 7, min: 6, max: 8.5, perYear: 52, skips: 3 },
  { key: 'biweekly', label: 'every 2 weeks', days: 14, min: 12, max: 16.5, perYear: 26, skips: 3 },
  { key: 'semimonthly', label: 'twice a month', days: 365.25 / 24, min: 12, max: 19, perYear: 24, skips: 3, months: 1 },
  { key: 'monthly', label: 'monthly', days: 30.4375, min: 25, max: 35, perYear: 12, skips: 3, months: 1 },
  { key: 'quarterly', label: 'quarterly', days: 91.3125, min: 76, max: 106, perYear: 4, skips: 2, months: 3 },
  { key: 'semiannual', label: 'twice a year', days: 182.625, min: 160, max: 205, perYear: 2, skips: 1, months: 6, long: true },
  { key: 'annual', label: 'yearly', days: 365.25, min: 330, max: 400, perYear: 1, skips: 1, months: 12, long: true },
];
export const CADENCE_KEYS = CADENCES.map((c) => c.key);
export const cadenceByKey = (key) => CADENCES.find((c) => c.key === key) || null;

// Annual and twice-yearly charges need three appearances, so three years.
export const LONG_MONTHS = 36;

const MONTH = 30.4375;
export const monthlyFor = (amount, cadenceKey) => {
  const c = cadenceByKey(cadenceKey);
  return c ? round2((amount * c.perYear) / 12) : 0;
};

// ---------- calendar anchors ----------
// Bills are set to a day of the month ("rent on the 1st"), pay to two days
// ("the 15th and the last day"), and both drift a day or two for weekends.
// Stepping 30.44 days from the last charge walks a schedule off its day within a
// few months; anchoring to the day of the month keeps it there.
const pad2 = (n) => String(n).padStart(2, '0');
const monthIdx = (date) => Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1;
const ymFromIdx = (i) => `${Math.floor(i / 12)}-${pad2((i % 12) + 1)}`;
// Day `d` of a month, clamped: anchor 31 is "the last day" in every month.
const onDay = (ym, d) => `${ym}-${pad2(Math.min(d, daysInMonth(ym)))}`;

// Days from `date` to the nearest date carrying anchor day `d`. A due date on
// a weekend paid the Friday before or the Monday after is on time. `rolled`
// says the match needed that weekend excuse: a charge on Monday the 30th is
// exactly on the 30th, and only by a roll on Saturday the 28th, so the 30th
// must win the tie.
const dow = (date) => new Date(`${date}T12:00:00Z`).getUTCDay();
function anchorDistance(date, d) {
  const i = monthIdx(date);
  let best = { e: Infinity, rolled: 0 };
  for (const j of [i - 1, i, i + 1]) {
    const c = onDay(ymFromIdx(j), d);
    const gap = days(c, date);
    const w = dow(c);
    const rolled = (w === 6 && (gap === -1 || gap === 2)) || (w === 0 && (gap === -2 || gap === 1));
    const cand = rolled ? { e: 0, rolled: 1 } : { e: Math.abs(gap), rolled: 0 };
    if (cand.e < best.e || (cand.e === best.e && cand.rolled < best.rolled)) best = cand;
  }
  return best;
}

// Is `date` on the rhythm a charge on `anchorDate` sets? Within three days of
// the anchor's day of the month (a weekend roll counts as on time) for a
// cadence in months, within two days of a whole number of steps for one in
// days. Twice a month has two days and one anchor, so it can't be told.
export function onRhythm(date, cadenceKey, anchorDate) {
  const cad = cadenceByKey(cadenceKey);
  if (!cad || cadenceKey === 'semimonthly') return true;
  if (cad.months) return anchorDistance(date, Number(anchorDate.slice(8, 10))).e <= 3;
  const r = ((days(anchorDate, date) % cad.days) + cad.days) % cad.days;
  return Math.min(r, cad.days - r) <= 2;
}

// The day(s) of the month that best explain the most recent dates. Ties go to
// the smaller worst miss, then to fewer weekend-rolled matches.
function fitAnchors(dates, count) {
  const recent = dates.slice(-12);
  const score = (anchors) => {
    let total = 0; let worst = 0; let rolled = 0;
    for (const x of recent) {
      let m = null;
      for (const a of anchors) {
        const c = anchorDistance(x, a);
        if (!m || c.e < m.e || (c.e === m.e && c.rolled < m.rolled)) m = c;
      }
      total += m.e; worst = Math.max(worst, m.e); rolled += m.rolled;
    }
    return { total, worst, rolled };
  };
  let best = null;
  const consider = (anchors) => {
    const s = score(anchors);
    if (!best || s.total < best.total
      || (s.total === best.total && (s.worst < best.worst || (s.worst === best.worst && s.rolled < best.rolled)))) {
      best = { days: anchors, ...s };
    }
  };
  if (count === 1) for (let d = 1; d <= 31; d++) consider([d]);
  else for (let a = 1; a <= 21; a++) for (let b = a + 10; b <= Math.min(31, a + 20); b++) consider([a, b]);
  return { days: best.days, mean: best.total / recent.length, worst: best.worst };
}

// A schedule: either a fixed step in days (weekly, every two weeks, a biller
// that charges every 30 days) or a step in months on anchor days.
export function scheduleFor(cadenceKey, dates) {
  const cad = cadenceByKey(cadenceKey);
  const last = dates[dates.length - 1];
  if (!cad.months) {
    // The phase that best fits the recent charges, so one pay date moved for a
    // holiday doesn't shift every one after it.
    const step = cad.days;
    const offs = dates.slice(-6).map((d) => {
      const r = ((days(last, d) % step) + step) % step;
      return r > step / 2 ? r - step : r;
    });
    return { type: 'days', step, base: addDays(last, Math.round(median(offs))) };
  }
  const a = fitAnchors(dates, cadenceKey === 'semimonthly' ? 2 : 1);
  if (cadenceKey === 'monthly' && a.mean > 3) {
    // Not tied to a day of the month: every-N-days billing.
    const gaps = dates.slice(1).map((d, i) => days(dates[i], d)).filter((g) => g >= cad.min && g <= cad.max);
    return { type: 'days', step: Math.round(median(gaps)) || 30, base: last };
  }
  // The month the last charge belongs to: a bill due on the 1st and paid on the
  // 30th belongs to the next month.
  let base = last; let dist = Infinity;
  const i = monthIdx(last);
  for (const j of [i - 1, i, i + 1]) {
    for (const d of a.days) {
      const c = onDay(ymFromIdx(j), d);
      const e = Math.abs(days(c, last));
      if (e < dist) { dist = e; base = c; }
    }
  }
  return { type: 'months', step: cad.months, days: a.days, base };
}

// The first scheduled date strictly after `after`.
export function nextOccurrence(sch, after) {
  if (sch.type === 'days') {
    const k = Math.floor(days(sch.base, after) / sch.step) + 1;
    return addDays(sch.base, Math.round(k * sch.step));
  }
  const baseIdx = monthIdx(sch.base);
  const start = monthIdx(after) - 1;
  for (let i = start; i <= start + sch.step * 2 + 2; i++) {
    if ((((i - baseIdx) % sch.step) + sch.step) % sch.step !== 0) continue;
    const ym = ymFromIdx(i);
    for (const c of sch.days.map((d) => onDay(ym, d)).sort()) if (c > after) return c;
  }
  return null;
}

// The next due date after a charge that landed on `lastDate`: anything within
// half a period of it is the charge itself, posted early or late.
export const nextAfterCharge = (sch, cadenceKey, lastDate) =>
  nextOccurrence(sch, addDays(lastDate, Math.floor(cadenceByKey(cadenceKey).days / 2)));

// ---------- fitting ----------
// Walk the events keeping a running gap from the last on-rhythm one. A gap that
// fits one period is a hit; two or three periods is a hit with skipped charges;
// short of one period is an extra event (absorbed, the next gap continues from
// the same anchor); anything else breaks the rhythm and starts again.
function fitGaps(events, cad, elastic) {
  let acc = 0; let fit = 0; let skipped = 0; let extra = 0; let missed = 0;
  const single = [];
  const on = [events[0]];
  for (let i = 1; i < events.length; i++) {
    acc += days(events[i - 1].date, events[i].date);
    if (acc < cad.min) { extra++; continue; }
    let k = 0;
    for (let m = 1; m <= cad.skips; m++) if (acc >= cad.min * m && acc <= cad.max * m) { k = m; break; }
    if (k) { fit++; skipped += k - 1; if (k === 1) single.push(acc); } else missed++;
    on.push(events[i]);
    acc = 0;
  }
  if (fit < 2) return null;
  // The majority, and a clear one.
  if (fit / (fit + missed + extra) < 0.7) return null;
  if (skipped > Math.max(1, Math.floor(fit / 3))) return null;
  // A merchant you buy from between subscription charges is a habit, not an
  // extra event; payroll can have an off-cycle deposit or two.
  if (extra > Math.max(1, Math.floor(fit * (elastic ? 0.5 : 0.25)))) return null;
  return { cad, fit, skipped, extra, missed, single, on, score: fit - missed - extra - skipped };
}

// Twice a month and every two weeks overlap in gap length; they differ in the
// average gap (15.2 days against 14) and in landing on the same two days of
// every month.
function chooseCadence(fits) {
  let best = null;
  for (const f of fits) if (f && (!best || f.score > best.score)) best = f;
  if (!best || !['biweekly', 'semimonthly'].includes(best.cad.key)) return best;
  const bi = fits.find((f) => f?.cad.key === 'biweekly');
  const semi = fits.find((f) => f?.cad.key === 'semimonthly');
  if (semi) {
    const anchors = fitAnchors(semi.on.map((e) => e.date), 2);
    const meanGap = semi.single.length ? semi.single.reduce((s, g) => s + g, 0) / semi.single.length : 0;
    if (anchors.mean <= 1.5 && anchors.worst <= 4 && meanGap > 14.5) return semi;
  }
  return bi || null;
}

// ---------- streams ----------
// scope decides which transactions are even eligible:
//   'spend' — what you're spending on: rows of kind spend (classify.js), so a
//             card autopay never double-counts the purchases behind it.
//   'cash'  — what actually moves through the spending accounts (role
//             'spending'): here the card autopay IS the event, and payroll
//             arrives. Savings accounts are left out: a transfer landing in
//             savings is not income.
// Bounded on both sides by asOf: a stream judged "as of" a date must not see
// the charges that came after it.
export const spendingAccountSql = (a = 'a') =>
  `COALESCE(${a}.role, CASE WHEN ${a}.type = 'depository' AND lower(COALESCE(${a}.subtype, '')) NOT LIKE '%sav%' AND lower(COALESCE(${a}.subtype, '')) NOT IN ('cd', 'gic', 'money market', 'hsa', 'tfsa', 'rrsp', 'fhsa', 'resp', 'rdsp', 'cash management') THEN 'spending' END) = 'spending'`;

function rowsFor(scope, months, asOf) {
  const since = `date(?, '-${months} months') AND t.date <= ?`;
  const cols = `t.id, t.account_id, t.date, t.name, t.merchant, t.merchant_key, t.display_name, t.amount, t.currency,
    t.category, t.category_detail, t.kind`;
  if (scope === 'cash') {
    return db.prepare(`
      SELECT ${cols}
      FROM transactions t JOIN accounts a ON a.id = t.account_id
      WHERE t.pending = 0 AND t.split_of IS NULL AND ${spendingAccountSql('a')}
        AND (t.excluded = 0 OR EXISTS (SELECT 1 FROM transactions p WHERE p.split_of = t.id))
        AND COALESCE(t.kind, '') <> 'ignore' AND t.date >= ${since}
      ORDER BY t.date`).all(asOf, asOf);
  }
  return db.prepare(`
    SELECT ${cols}
    FROM transactions t
    WHERE ${spendFilter('t')} AND t.amount > 0 AND t.date >= ${since}
    ORDER BY t.date`).all(asOf, asOf);
}

// A row's kind, or for a row not classified yet, the bank category's reading.
const NON_SPEND = new Set(NON_SPEND_CATEGORIES);
const kindOfRow = (r) => r.kind
  || (r.amount < 0 && r.category === 'INCOME' ? 'income' : NON_SPEND.has(r.category) ? 'transfer' : 'spend');

// Card payments, transfers and paycheques are scheduled but never the same
// amount twice; they're judged on rhythm alone, and are not split into bands.
const ELASTIC_KINDS = new Set(['income', 'transfer', 'card_payment', 'investment', 'reimbursement']);

function modal(values) {
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) || 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

// Two charges on one day are one event with a doubled amount as far as cadence
// is concerned (the duplicate itself is an insight elsewhere).
export function collapseSameDay(txs) {
  const byDate = new Map();
  for (const t of txs) {
    const cur = byDate.get(t.date);
    if (cur) { cur.amount += t.amount; cur.count += 1; } else byDate.set(t.date, { ...t, amount: t.amount, count: 1 });
  }
  return [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
}

// Amount bands within one merchant: two subscriptions at one merchant, or rent
// and utilities to one landlord, are two streams. Amounts are cut where one is
// 30% (and $2) above the next; two neighbouring bands that never overlap in
// time are one stream whose price changed, and are joined again.
function amountBands(rows) {
  const sorted = [...rows].sort((a, b) => Math.abs(a.amount) - Math.abs(b.amount));
  const bands = [[sorted[0]]];
  for (let i = 1; i < sorted.length; i++) {
    const prev = Math.abs(sorted[i - 1].amount); const cur = Math.abs(sorted[i].amount);
    if (cur > prev * 1.3 && cur - prev > 2) bands.push([]);
    bands[bands.length - 1].push(sorted[i]);
  }
  const span = (b) => [b.reduce((m, r) => (r.date < m ? r.date : m), b[0].date), b.reduce((m, r) => (r.date > m ? r.date : m), b[0].date)];
  let merged = true;
  while (merged && bands.length > 1) {
    merged = false;
    for (let i = 0; i < bands.length - 1; i++) {
      const [a0, a1] = span(bands[i]); const [b0, b1] = span(bands[i + 1]);
      if (a1 < b0 || b1 < a0) { bands.splice(i, 2, [...bands[i], ...bands[i + 1]]); merged = true; break; }
    }
  }
  return bands;
}

export const groupKey = (dir, currency, mkey) => `${dir}|${currency}|${mkey}`;

// The rhythm part of a second stream's key at one merchant: 'monthly@5',
// 'semimonthly@1+15', 'weekly@fri', 'monthly@30d' for every-30-days billing.
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
function bandTag(s) {
  const sch = s.schedule;
  if (sch.type === 'months') return `${s.cadence}@${sch.days.join('+')}`;
  if (Math.round(sch.step) % 7 === 0) return `${s.cadence}@${WEEKDAYS[dow(sch.base)]}`;
  return `${s.cadence}@${Math.round(sch.step)}d`;
}
const rowKey = (r) => r.merchant_key || merchantKey(r.merchant || r.name);

// Does a ledger row belong to this stream? Same merchant, direction and
// currency, and (for a fixed-price stream) an amount inside its band.
export function streamMatches(s, row) {
  // A bill added by hand has no merchant key; its payments are the rows whose
  // name it names, at about its amount (bills.js, as duplicateOf reads them).
  // Unmatched, they stayed in the forecast's drift and the bill was counted
  // twice — and bills are added by hand exactly when the detector missed them.
  if (!s.merchantKey && s.source === 'manual') {
    if ((row.amount >= 0 ? 'out' : 'in') !== s.direction || (row.currency && row.currency !== s.currency)) return false;
    return namesMatch(s.merchant, rowKey(row) || row.merchant || row.name)
      && Math.abs(Math.abs(row.amount) - s.amount) <= Math.max(1, s.amount * 0.15);
  }
  if (!s.merchantKey || rowKey(row) !== s.merchantKey) return false;
  if ((row.amount >= 0 ? 'out' : 'in') !== s.direction || (row.currency && row.currency !== s.currency)) return false;
  if (s.elastic) return true;
  const a = Math.abs(row.amount);
  return a >= s.minAmount * 0.75 && a <= s.maxAmount * 1.33;
}

// Pay is a deposit of kind income, on a pay-like rhythm, big enough to live on,
// and not interest, dividends or a tax refund.
const PAY_CADENCES = new Set(['weekly', 'biweekly', 'semimonthly', 'monthly']);
const isPay = ({ direction, kind, cadence, amount, detail }) => direction === 'in' && kind === 'income'
  && PAY_CADENCES.has(cadence) && amount >= 100 && !['investment', 'refund'].includes(incomeKind(detail));

/**
 * Describe a stream from its on-rhythm events. Shared by detection and by
 * bills.js, which rebuilds a confirmed stream the detector no longer finds.
 */
// What the stream charges now, and whether that is a change.
//
// The amount a forecast, safe to spend and a bill reminder plan with is the
// recent level: the median of the last three on-rhythm charges, so a raise or
// a price rise is used from the second charge at the new level instead of
// after half the window has moved over (a median of everything), and one odd
// charge is not. A fixed-price stream that steps (every charge before the
// latest run at one price, the run at another) is at the new price from its
// first charge: that is what a price rise looks like, and the next charge
// will be the same. Money coming in is never moved up on one deposit.
//
// `priceChange` is the same level against the one before it: `to` is always
// the stream's amount, `from` the typical charge before the change, and
// `since` the first charge at the new level.
const PRIOR_N = 6;
function amountLevel(events, { elastic, dir }) {
  const amounts = events.map((e) => Math.abs(e.amount));
  const lastAmt = amounts[amounts.length - 1];
  const near = (a, b) => Math.abs(a - b) <= Math.max(0.01, b * 0.005);
  const changed = (from, to) => from > 0 && Math.abs(to - from) / from >= 0.05 && Math.abs(to - from) >= 1;
  // A pay date that posts as three rows one time and one row the next changes
  // the collapsed total without anything actually changing price.
  const sameShape = (events[events.length - 1].count || 1) === median(events.map((e) => e.count || 1));

  // A step: the trailing run at the latest price, a steady price before it.
  let r = amounts.length - 1;
  while (r > 0 && near(amounts[r - 1], lastAmt)) r--;
  const prior = amounts.slice(Math.max(0, r - PRIOR_N), r);
  const priorMed = median(prior);
  const steady = prior.length >= 2 && prior.every((a) => Math.abs(a - priorMed) <= priorMed * 0.02);
  if (!elastic && dir === 'out' && sameShape && steady && changed(priorMed, lastAmt) && amounts.length - r <= PRIOR_N) {
    return {
      level: lastAmt,
      priceChange: { from: round2(priorMed), to: round2(lastAmt), pct: round2(((lastAmt - priorMed) / priorMed) * 100), since: events[r].date },
    };
  }

  // Otherwise the recent level, against the charges before those three.
  const level = median(amounts.slice(-3));
  const before = amounts.slice(-3 - PRIOR_N, -3);
  const from = median(before);
  if (!sameShape || before.length < 2 || !changed(from, level)) return { level, priceChange: null };
  // The first of the latest charges that sits nearer the new level.
  let i = amounts.length - 1;
  while (i > 0 && Math.abs(amounts[i - 1] - level) < Math.abs(amounts[i - 1] - from)) i--;
  return {
    level,
    priceChange: { from: round2(from), to: round2(level), pct: round2(((level - from) / from) * 100), since: events[i].date },
  };
}

export function buildStream({ key, dir, currency, mkey, events, cadenceKey, asOf, scope, elastic, extra = 0, skipped = 0, kind = null }) {
  const cad = cadenceByKey(cadenceKey);
  const last = events[events.length - 1];
  const amounts = events.map((e) => Math.abs(e.amount));
  const typical = median(amounts);
  const spread = typical ? median(amounts.map((a) => Math.abs(a - typical))) / typical : 0;
  const { level: medAmt, priceChange } = amountLevel(events, { elastic, dir });
  const schedule = scheduleFor(cadenceKey, events.map((e) => e.date));
  const sinceLast = days(last.date, asOf);
  // Overdue past 1.6 cycles reads as cancelled rather than late: a monthly
  // charge missing for seven weeks has skipped a billing date entirely.
  // For the long cadences 1.6 cycles is months of "owed today" for a bill that
  // has stopped (two months for a quarterly one), so a month past due is the
  // most any bill waits.
  const status = sinceLast > Math.min(cad.days * 1.6 + 3, cad.days + 30) ? 'ended' : 'active';
  const nextDate = status === 'active' ? nextAfterCharge(schedule, cadenceKey, last.date) : null;

  const lastAmt = amounts[amounts.length - 1];
  const k = kind || modal(events.map(kindOfRow));
  const detail = modal(events.map((e) => e.category_detail));
  const rawMerchant = last.merchant || last.name;
  return {
    key,
    merchant: last.display_name || prettyName(rawMerchant, mkey),
    rawMerchant,
    merchantKey: mkey,
    currency,
    direction: dir,
    category: modal(events.map((e) => e.category)),
    kind: k,
    accountId: last.account_id,
    cadence: cad.key,
    cadenceLabel: cad.label,
    cadenceDays: round2(cad.days),
    n: events.length,
    amount: round2(medAmt),
    lastAmount: round2(lastAmt),
    // Per charge, not per day: two $65 lines billed the same day are one $130
    // event, but each ledger row is $65, and matching rows against $130 left
    // both of them in the forecast's drift on top of the event.
    minAmount: round2(Math.min(...events.map((e) => Math.abs(e.amount) / (e.count || 1)))),
    maxAmount: round2(Math.max(...amounts)),
    // A stream whose amount wanders (a utility bill) is still a real commitment
    // — it just can't be quoted to the cent, and the UI says so.
    variable: spread > 0.08,
    elastic: !!elastic,
    firstDate: events[0].date,
    lastDate: last.date,
    nextDate,
    // The next due date has passed with no charge yet.
    late: !!nextDate && nextDate < asOf,
    daysSinceLast: sinceLast,
    status,
    priceChange,
    monthly: monthlyFor(medAmt, cad.key),
    salary: isPay({ direction: dir, kind: k, cadence: cad.key, amount: medAmt, detail }),
    incomeType: dir === 'in' ? incomeKind(detail) : null,
    schedule,
    anchorDays: schedule.type === 'months' ? schedule.days : null,
    skipped,
    extra,
    band: 0,
    scope,
    source: 'detected',
    confirmed: false,
    billId: null,
    // Kept for the older Spending-page card, which reads these names.
    avg_amount: round2(medAmt),
    last_date: last.date,
  };
}

/**
 * Detect recurring streams, with what the person said about them applied.
 * @param {object} opts
 * @param {'spend'|'cash'} opts.scope    which ledger question is being asked
 * @param {number} opts.months           how far back to look for most cadences
 *                                       (twice-yearly and yearly: LONG_MONTHS)
 * @param {string} opts.asOf             treat this date as "today" (tests)
 * @param {boolean} opts.withBills       apply confirmed, rejected and manual bills (default true)
 * @param {boolean} opts.includeRejected keep rejected streams, flagged rejected: true
 * @returns {Array} streams, biggest monthly equivalent first
 */
export function detectStreams({ scope = 'spend', months = 12, asOf = null, withBills = true, includeRejected = false } = {}) {
  const today = asOf || localToday();
  // A year of slack past the three years: on the day a yearly bill's fourth
  // charge is due the first one would otherwise slide out of the window, and
  // the bill vanish from the forecast just before it lands.
  const longMonths = Math.max(months, LONG_MONTHS + 12);
  const rows = rowsFor(scope, longMonths, today);
  const recentFrom = addDays(today, -Math.round(months * MONTH));

  const groups = new Map();
  for (const r of rows) {
    const dir = r.amount >= 0 ? 'out' : 'in';
    if (scope === 'spend' && dir === 'in') continue;
    const name = rowKey(r);
    if (!name) continue; // descriptor was all digits — nothing left to group on
    const key = groupKey(dir, r.currency, name);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(r);
  }

  const out = [];
  for (const [key, txs] of groups) {
    if (txs.length < 3) continue;
    const [dir, currency, mkey] = key.split('|');
    const kind = modal(txs.map(kindOfRow));
    const elastic = ELASTIC_KINDS.has(kind);
    const bands = elastic ? [txs] : amountBands(txs);
    const found = [];
    for (const band of bands) {
      if (band.length < 3) continue;
      const all = collapseSameDay(band);
      const recent = all.filter((e) => e.date >= recentFrom);
      const fits = CADENCES.map((cad) => {
        const pool = cad.long ? all : recent;
        return pool.length >= 3 ? fitGaps(pool, cad, elastic) : null;
      });
      const fit = chooseCadence(fits);
      if (!fit) continue;

      // Amounts must also agree — a merchant charged monthly at wildly different
      // amounts is a habit, not a subscription. The spread is measured against
      // the median so one price change doesn't sink an otherwise steady stream.
      // Payments and paycheques are judged on rhythm: a card autopay differs
      // every month by definition and is the event a cash forecast most needs.
      const amounts = fit.on.map((e) => Math.abs(e.amount));
      const medAmt = median(amounts);
      if (!medAmt) continue;
      const spread = median(amounts.map((a) => Math.abs(a - medAmt))) / medAmt;
      if (spread > (elastic ? 0.6 : 0.25)) continue;

      found.push(buildStream({
        key, dir, currency, mkey, events: fit.on, cadenceKey: fit.cad.key, asOf: today, scope, elastic,
        extra: fit.extra, skipped: fit.skipped,
      }));
    }
    // Two streams from one merchant: the one seen most keeps the merchant's key
    // (so ids built on it stay put), the others carry their rhythm too: the
    // cadence and the day(s) of the month (or of the week) they land on. Not
    // their amount, which moves with every price change and took every id
    // built on the key (a price-rise finding, a dismissal) with it.
    found.sort((a, b) => b.n - a.n);
    // `band` says which: 0 for the merchant's main stream.
    const taken = new Set();
    found.forEach((s, i) => {
      s.band = i;
      if (i > 0) {
        let k = `${key}|${bandTag(s)}`;
        for (let j = 2; taken.has(k); j++) k = `${key}|${bandTag(s)}#${j}`;
        s.key = k;
      }
      taken.add(s.key);
      out.push(s);
    });
  }

  const streams = withBills ? billOverlay(out, { scope, asOf: today, groups, includeRejected }) : out;
  return streams.sort((a, b) => b.monthly - a.monthly);
}

// Bills due in the next N days, one entry per expected charge (a weekly stream
// occurring four times in a month shows up four times — a schedule, not a list
// of merchants).
//
// A due date that has passed with no charge:
//   - a payment out is still owed, so it lands today (flagged late), and the
//     schedule then carries on from its own dates, not from today;
//   - money in is not counted until it arrives: pay that is late is not cash,
//     and pulling it to today is how a forecast tells you to spend money you
//     don't have yet. The next regular date is.
export function upcoming({ within = 45, asOf = null, scope = 'cash' } = {}) {
  const today = asOf || localToday();
  const horizon = addDays(today, within);
  const events = [];
  for (const s of detectStreams({ scope, asOf })) {
    if (s.status !== 'active' || !s.nextDate || !s.schedule) continue;
    // A detected stream the person also added by hand (bills.js duplicateOf)
    // is scheduled once, on the dates they gave.
    if (s.coveredBy) continue;
    const ev = (date, extra) => ({
      date,
      merchant: s.merchant,
      currency: s.currency,
      direction: s.direction,
      amount: s.amount,
      variable: s.variable,
      cadenceLabel: s.cadenceLabel,
      category: s.category,
      kind: s.kind,
      salary: s.salary,
      key: s.key,
      merchantKey: s.merchantKey,
      accountId: s.accountId,
      source: s.source,
      billId: s.billId,
      late: false,
      ...extra,
    });
    let d = s.nextDate;
    let guard = 0;
    if (d < today) {
      if (s.direction === 'out') events.push(ev(today, { projected: false, late: true, due: d }));
      while (d && d < today && guard++ < 400) d = nextOccurrence(s.schedule, d);
      if (s.direction === 'out' && d === today) d = nextOccurrence(s.schedule, d);
    }
    let first = !events.some((e) => e.key === s.key);
    guard = 0;
    while (d && d <= horizon && guard < 60) {
      if (s.endDate && d > s.endDate) break;
      // Only the first occurrence is a real observation-backed prediction;
      // later ones are the schedule repeating.
      events.push(ev(d, { projected: !first }));
      first = false;
      guard++;
      d = nextOccurrence(s.schedule, d);
    }
  }
  return events.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}
