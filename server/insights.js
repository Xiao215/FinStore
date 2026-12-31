import db, { getSetting, setSetting } from './db.js';
import {
  SPEND_FILTER, spendFilter, round2, median, today, addDays, daysBetween,
  monthOf, monthStart, monthEnd, lastWholeMonths, activeCurrencies, categoryLabel,
} from './analytics.js';
import { detectStreams, merchantKey } from './recurring.js';
import { budgetStatus } from './budgets.js';
import { cashForecast } from './forecast.js';
import { contributionStatus } from './retirement.js';
import { goalsWithStatus } from './goals.js';
import { debtAccounts, debtPlan, simulate } from './debt.js';
import { overdueDebts } from './liabilities.js';
import { listManual } from './manual.js';
import { registeredStatus, rrspDeadline } from './registered.js';
import { badRequest } from './errors.js';
import { freshness, staleIn } from './freshness.js';
import { sameDaysWindows, monthToDate } from './compare.js';
import { usualWindows } from './spending.js';
import { features } from './profile.js';

// The insights engine: the few things FinStore noticed that a person would act
// on, ranked.
//
// The bar for including a finding is that something HAPPENED and there is
// something to do about it: cash projected to run out, a budget heading over,
// a charge taken twice, a fixed-price subscription that went up, a bank that
// stopped syncing. A finding that restates a card ("$1,804 a month in repeating
// charges", "biggest charge this month", "you kept 46%") is evergreen: it is
// true every week, so it is noise every week, and the cards already say it.
// Those were cut in Phase 2.6. Rules for what remains:
//
//   * Never state a comparison the data can't support. Every generator checks
//     how much history it has before it opens its mouth, and a month in
//     progress is compared with the same days of other months (compare.js).
//   * Say the number. "Spending is up" is a horoscope; "up $340 on travel,
//     mostly one flight" is a fact someone can do something about.
//   * "A lot" is the person's own: thresholds scale with their usual monthly
//     spending (spendScale), not with a dollar figure picked for someone else.
//   * Rank by consequence, not by category. A $12 subscription increase should
//     never outrank a projected overdraft.
//   * Stable ids. An id names the event (this price, this pay cycle, this
//     fee), not the month it was noticed in, so a dismissal holds until
//     something new happens.

const SEVERITY_WEIGHT = { alert: 1000, watch: 500, good: 250, info: 100 };

const dismissedSet = () => {
  try { return new Set(JSON.parse(getSetting('insights_dismissed') || '[]')); } catch { return new Set(); }
};
export function dismissInsight(id) {
  const s = dismissedSet();
  s.delete(id); // re-added at the end, so the bound below drops the oldest
  s.add(id);
  // Bounded: only the recent ones can still match a live insight id.
  setSetting('insights_dismissed', JSON.stringify([...s].slice(-300)));
}
export function undismissAll() {
  setSetting('insights_dismissed', '[]');
  setSetting('insights_snoozed', '{}');
}
// The undo for one dismissal or one snooze: brings back that finding and no
// other ("Undo" on one card used to restore every finding ever dismissed).
export function undismissInsight(id) {
  const s = dismissedSet();
  if (s.delete(id)) setSetting('insights_dismissed', JSON.stringify([...s]));
  const m = snoozedMap();
  if (Object.hasOwn(m, id)) {
    delete m[id];
    setSetting('insights_snoozed', JSON.stringify(m));
  }
}

// Snooze is the other half of dismiss. Dismiss says "I know, stop telling me";
// snooze says "not now" — a finding that's still true when the date comes round
// comes back, which is what "remind me next month" means to a person.
const snoozedMap = () => {
  try { return JSON.parse(getSetting('insights_snoozed') || '{}'); } catch { return {}; }
};
export function snoozeInsight(id, days = 30, asOf = today()) {
  const n = Number(days);
  if (!Number.isInteger(n) || n < 1 || n > 366) throw badRequest('days must be 1–366');
  const m = snoozedMap();
  for (const [k, until] of Object.entries(m)) if (until <= asOf) delete m[k];
  m[id] = addDays(asOf, n);
  setSetting('insights_snoozed', JSON.stringify(m));
}

// What "a lot" means to this person: the median of their recent whole months
// of spending. A $75 swing in a category is news on $1,500 a month and noise on
// $15,000, so every threshold below that used to be a fixed dollar figure is a
// share of this instead, with a small floor for a ledger too young to say.
export function spendScale(currency, asOf = today()) {
  const months = lastWholeMonths(6, asOf);
  const totals = db.prepare(`
    SELECT substr(date, 1, 7) AS m, SUM(amount) AS total FROM transactions
    WHERE ${SPEND_FILTER} AND currency = ? AND date BETWEEN ? AND ?
    GROUP BY m`).all(currency, monthStart(months[0]), monthEnd(months[months.length - 1]))
    .map((r) => r.total).filter((t) => t > 0);
  const monthly = totals.length ? median(totals) : 0;
  return { monthly: round2(monthly), daily: round2(monthly / 30.44), months: totals.length };
}

// Mid-sentence, so lower case: "food & drink is up $120".
const catLabel = (c) => categoryLabel(c).toLowerCase();

// ---------- generators ----------
// Each returns zero or more insights. They are deliberately independent: a
// generator that can't say anything useful returns nothing rather than a hedge.

const spendTotal = (currency, { from, to }) => db.prepare(`
  SELECT SUM(amount) AS total FROM transactions
  WHERE ${SPEND_FILTER} AND currency = ? AND date BETWEEN ? AND ?`).get(currency, from, to)?.total || 0;

// Running well ahead of a usual month, measured like for like: the 1st to the
// Nth of this month against the 1st to the Nth of the six before it. Only the
// "ahead" side is a finding — being under pace asks nothing of anyone — and
// only once the gap is a real share of a month, not a fixed dollar figure.
function spendPace(ctx) {
  const { currency, asOf, month, scale } = ctx;
  const day = Number(asOf.slice(8, 10));
  if (day < 6) return []; // too early to read anything into

  // Months before the ledger starts would be a fake $0 and drag "usual" down,
  // and the month it starts in mid-way would be a fake part-month.
  const past = usualWindows(currency, sameDaysWindows(asOf, 6))
    .map((w) => ({ sameDays: spendTotal(currency, w), whole: spendTotal(currency, { from: w.from, to: monthEnd(w.month) }) }));
  if (past.length < 2) return [];

  const cur = spendTotal(currency, monthToDate(asOf));
  const typical = median(past.map((p) => p.sameDays));
  if (typical < 50) return [];
  const extra = cur - typical;
  if (extra / typical < 0.25 || extra < Math.max(50, scale.monthly * 0.1)) return [];

  // Where the month lands if the rest of it goes the way the rest of a month
  // usually does — not this month's pace stretched over the days left, which
  // turns rent on the 1st into a projection of thirty rents.
  const projected = round2(cur + median(past.map((p) => p.whole - p.sameDays)));
  return [{
    id: `pace-${currency}-${month}`,
    kind: 'spend_pace',
    severity: 'watch',
    title: `Spending is ${Math.round((extra / typical) * 100)}% ahead of your usual pace`,
    detail: `${money(cur, currency)} by day ${day}, against ${money(typical, currency)} by the same day of a typical month. If the rest of the month goes as usual, it lands near ${money(projected, currency)}.`,
    amount: round2(extra),
    currency,
    link: { page: 'Month' },
  }];
}

// A category moving well away from its usual, by the same day of the month.
// Worth knowing on the Month page; it is not an event, so it never asks for
// attention on its own (info, not watch).
function categoryShifts(ctx) {
  const { currency, asOf, month, scale } = ctx;
  const byCat = new Map();
  const windows = sameDaysWindows(asOf, 6);
  const grouped = ({ from, to }) => db.prepare(`
    SELECT COALESCE(category, 'OTHER') AS category, SUM(amount) AS total, COUNT(*) AS n
    FROM transactions
    WHERE ${SPEND_FILTER} AND currency = ? AND date BETWEEN ? AND ?
    GROUP BY 1`).all(currency, from, to);
  for (const w of windows) {
    for (const r of grouped(w)) {
      if (!byCat.has(r.category)) byCat.set(r.category, new Map());
      byCat.get(r.category).set(w.month, r.total);
    }
  }
  if (!byCat.size) return [];

  const minTypical = Math.max(25, scale.monthly * 0.02);
  const minDiff = Math.max(50, scale.monthly * 0.04);
  const out = [];
  for (const c of grouped(monthToDate(asOf))) {
    const hist = byCat.get(c.category);
    // Two months minimum, and only months since this category first appeared —
    // a category you started using in June has no May baseline to be "up" from.
    if (!hist || hist.size < 2) continue;
    const first = [...hist.keys()].sort()[0];
    const vals = windows.filter((w) => w.month >= first).map((w) => hist.get(w.month) || 0);
    const typical = median(vals);
    const diff = c.total - typical;
    if (typical < minTypical || Math.abs(diff) < minDiff || Math.abs(diff / typical) < 0.35) continue;
    out.push({
      id: `cat-${currency}-${c.category}-${month}`,
      kind: 'category_shift',
      severity: diff > 0 ? 'info' : 'good',
      title: `${cap(catLabel(c.category))} is ${diff > 0 ? 'up' : 'down'} ${money(Math.abs(diff), currency)} this month`,
      detail: `${money(c.total, currency)} so far across ${c.n} charge${c.n === 1 ? '' : 's'}, against a typical ${money(typical, currency)} by the same day of the month.`,
      amount: round2(diff),
      currency,
      link: { page: 'Transactions', params: { month, category: c.category } },
    });
  }
  return out.sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount)).slice(0, 3);
}

// One price, then a higher one: every charge before the latest sat at the old
// price (none more than 2% under it) and the latest is the highest. A flight
// booked every quarter at whatever the fare was is a stream, but its fare
// "going up" is weather, not a price rise.
const fixedPrice = (s) => !s.variable
  && s.minAmount >= s.priceChange.from * 0.98
  && s.maxAmount <= s.priceChange.to + 0.005;

// The group a stream was built on: the merchant key in `out|USD|<key>`.
const streamGroup = (s) => String(s.key).split('|')[2];

function subscriptions(ctx) {
  const { currency, asOf } = ctx;
  const streams = ctx.spendStreams().filter((s) => s.currency === currency);
  const out = [];

  for (const s of streams) {
    // A price rise only means something on a stream that charges one fixed
    // amount; a utility bill that wanders is not "going up" every other month.
    // The id names the stream and the new price, not the date of the latest
    // charge: that moved every month, so the same rise came back each month
    // and a dismissal never held.
    if (s.priceChange && s.priceChange.pct > 0 && s.status === 'active' && fixedPrice(s)) {
      out.push({
        id: `price-${s.key}-${Math.round(s.priceChange.to * 100)}`,
        kind: 'price_increase',
        severity: 'watch',
        title: `${s.merchant} went up to ${money(s.priceChange.to, currency)}`,
        detail: `Was ${money(s.priceChange.from, currency)} ${s.cadenceLabel}, charged ${money(s.priceChange.to, currency)} on ${dfmt(s.priceChange.since)} — ${Math.round(s.priceChange.pct)}% more, about ${money((s.priceChange.to - s.priceChange.from) * (30.44 / s.cadenceDays) * 12, currency)} a year.`,
        amount: round2(s.priceChange.to - s.priceChange.from),
        currency,
        link: { page: 'Transactions', params: { q: s.merchant.slice(0, 18) } },
      });
    }
    if (s.status === 'ended' && s.n >= 3 && s.daysSinceLast < 400) {
      out.push({
        id: `ended-${s.key}-${s.lastDate}`,
        kind: 'ended_subscription',
        severity: 'info',
        title: `${s.merchant} stopped charging you`,
        detail: `Was ${money(s.amount, currency)} ${s.cadenceLabel} until ${dfmt(s.lastDate)}. Nothing since — cancelled, or a card that needs updating.`,
        amount: round2(s.monthly),
        currency,
      });
    }
    // Recently started: three charges in, still inside its first stretch.
    if (s.status === 'active' && daysBetween(s.firstDate, asOf) <= Math.max(100, s.cadenceDays * 3.5)) {
      out.push({
        id: `new-${s.key}-${s.firstDate}`,
        kind: 'new_subscription',
        severity: 'info',
        title: `New repeating charge: ${s.merchant}`,
        detail: `${money(s.amount, currency)} ${s.cadenceLabel} since ${dfmt(s.firstDate)} — ${money(s.monthly, currency)} a month, ${money(s.monthly * 12, currency)} a year if it stays.`,
        amount: round2(s.monthly),
        currency,
      });
    }
  }
  return out;
}

// Same merchant, same amount, within three days: a double-tap at a terminal or
// a retried payment. Unless that is simply what this person does there: two
// coffees a day, a lunch on most weekdays, a transit card topped up with the
// same $20 a couple of times a week. Flagging a habit every week taught people
// to ignore the one real double charge. Over the 90 days around the pair, the
// same amount at the same merchant is a habit when it usually comes round about
// as often as the pair did (median gap within three days of the pair's own), or
// when close repeats like this one have happened there at least twice before.
// A monthly subscription taken twice in a day is still caught: its usual gap is
// a month and it has never repeated within days.
function isHabit(ctx, r) {
  const others = db.prepare(`
    SELECT date FROM transactions
    WHERE currency = ? AND COALESCE(merchant, name) = ? AND ABS(amount - ?) < 0.01
      AND ${SPEND_FILTER} AND split_of IS NULL AND id NOT IN (?, ?)
      AND date BETWEEN date(?, '-90 days') AND ?
    ORDER BY date`).all(ctx.currency, r.name, r.amount, r.id1, r.id2, r.d1, ctx.asOf).map((x) => x.date);
  if (others.length < 2) return false;
  const pairGap = Math.abs(daysBetween(r.d1, r.d2));
  const gaps = others.slice(1).map((d, i) => daysBetween(others[i], d));
  return median(gaps) <= pairGap + 3 || gaps.filter((g) => g <= Math.max(3, pairGap)).length >= 2;
}

function duplicates(ctx) {
  const { currency, asOf, scale } = ctx;
  // Under a fifth of a percent of a month (and never under $5) a second charge
  // isn't worth anyone's attention; from 1% of a month (and at least $20) it is
  // money worth a phone call.
  const floor = Math.max(5, scale.monthly * 0.002);
  const loud = Math.max(20, scale.monthly * 0.01);
  // Every pair in the window, habits filtered out as they come: a cap on the
  // pairs read before the habit test let a weekday $20 parking habit fill
  // every slot and hide the one real double charge below it. A habit is a
  // fact about a merchant and an amount, so it is tested once for each, and
  // a window full of daily habits costs one test per habit, not per pair.
  const rows = db.prepare(`
    SELECT a.id AS id1, b.id AS id2, a.date AS d1, b.date AS d2, a.amount, COALESCE(a.merchant, a.name) AS name, a.account_id
    FROM transactions a JOIN transactions b
      ON a.account_id = b.account_id AND a.id < b.id
     AND COALESCE(a.merchant, a.name) = COALESCE(b.merchant, b.name)
     AND ABS(a.amount - b.amount) < 0.01
     AND ABS(julianday(b.date) - julianday(a.date)) <= 3
    WHERE a.currency = ? AND a.amount >= ? AND ${spendFilter('a')} AND ${spendFilter('b')}
      AND a.split_of IS NULL AND b.split_of IS NULL
      AND a.date >= date(?, '-45 days') AND a.date <= ? AND b.date <= ?
    ORDER BY a.amount DESC, a.date DESC, a.id, b.id`).all(currency, floor, asOf, asOf, asOf);

  const used = new Set();
  const out = [];
  const habit = new Map(); // name|amount → is a habit
  for (const r of rows) {
    if (out.length >= 3) break;
    if (used.has(r.id1) || used.has(r.id2)) continue;
    const hk = `${r.name}|${round2(r.amount)}`;
    if (!habit.has(hk)) habit.set(hk, isHabit(ctx, r));
    if (habit.get(hk)) continue;
    used.add(r.id1);
    used.add(r.id2);
    const [first, second] = [r.d1, r.d2].sort();
    out.push({
      id: `dup-${r.account_id}-${r.name}-${r.d1}-${r.amount}`,
      kind: 'duplicate_charge',
      severity: r.amount >= loud ? 'alert' : 'watch',
      title: `${money(r.amount, currency)} charged twice by ${r.name}`,
      detail: `Identical amounts on ${dfmt(first)}${first === second ? ', twice' : ` and ${dfmt(second)}`}, and not a charge you make there every few days. Sometimes it's genuinely two purchases — worth a look if it isn't.`,
      amount: round2(r.amount),
      currency,
      link: { page: 'Transactions', params: { q: String(r.name).slice(0, 18) } },
    });
  }
  return out;
}

// Bank fees from the last thirty days that are not part of a schedule. A
// monthly account fee is a recurring charge (and listed with them); an
// overdraft or a wire fee is an event, and the most reliably refundable line on
// any statement. The id is the first fee of the episode (below), so the
// finding does not come back while one fee ages out of a window, and a second
// fee joins the same finding (with a bigger number) rather than starting
// another.
function fees(ctx) {
  const { currency, asOf } = ctx;
  const scheduled = new Set(ctx.spendStreams().filter((s) => s.currency === currency).map(streamGroup));
  // A year of fees, for where this run of them began.
  const all = db.prepare(`
    SELECT date, name, merchant, amount FROM transactions
    WHERE currency = ? AND category = 'BANK_FEES' AND amount > 0 AND pending = 0 AND excluded = 0
      AND split_of IS NULL AND date BETWEEN date(?, '-365 days') AND ?
    ORDER BY date, id`).all(currency, asOf, asOf)
    .filter((r) => !scheduled.has(merchantKey(r.merchant || r.name)));
  const from = addDays(asOf, -30);
  const rows = all.filter((r) => r.date >= from);
  if (!rows.length) return [];
  // A fee the bank already gave back ("OVERDRAFT FEE REVERSAL") is not one to
  // ask about: the window's fee credits come off, and once they cover the
  // fees there is nothing to say.
  const refunded = -db.prepare(`
    SELECT COALESCE(SUM(amount), 0) AS s FROM transactions
    WHERE currency = ? AND category = 'BANK_FEES' AND amount < 0 AND pending = 0 AND excluded = 0
      AND split_of IS NULL AND date BETWEEN ? AND ?`).get(currency, from, asOf).s;
  const total = round2(rows.reduce((s, r) => s + r.amount, 0) - refunded);
  if (total <= 0) return [];
  const last = rows[rows.length - 1].date;
  // The episode: fees no more than 30 days apart, back from the first in the
  // window. Its first fee names it, so the id holds while an early fee ages
  // out of the window and the finding stays dismissed; a fee after a clear
  // month starts a new episode, which is news again.
  let start = all.indexOf(rows[0]);
  while (start > 0 && daysBetween(all[start - 1].date, all[start].date) <= 30) start--;
  return [{
    id: `fees-${currency}-${all[start].date}`,
    kind: 'fees',
    severity: 'alert',
    title: `${money(total, currency)} in bank fees in the last 30 days`,
    detail: `${rows.length} fee${rows.length === 1 ? '' : 's'}, most recently ${dfmt(last)}${refunded > 0 ? `, after ${money(refunded, currency)} already refunded` : ''}. Fees are the most reliably refundable line on any statement — banks waive them when asked.`,
    amount: total,
    currency,
    link: { page: 'Transactions', params: { category: 'BANK_FEES' } },
  }];
}

// Cash projected to run out, or to dip under a week of the person's own usual
// spending, before the next money in.
//
// The id names the pay cycle — the first money in after the low point — not the
// low point's date. The low point moves every day the forecast is re-run (a
// day's drift, a bill dated a day later), and an id built on it was a new
// finding every morning that nobody could dismiss for good.
function cashflow(ctx) {
  const { currency, asOf, scale } = ctx;
  const f = cashForecast({ currency, days: 45, asOf });
  if (!f.available || f.confidence === 'none') return [];
  const cycle = (f.events || []).find((e) => e.direction === 'in' && e.date > f.low.date)?.date || 'open';
  if (f.low.balance < 0) {
    return [{
      id: `overdraft-${currency}-${cycle}`,
      kind: 'low_balance',
      severity: 'alert',
      title: `Cash is projected to run out around ${dfmt(f.low.date)}`,
      detail: `Scheduled bills and your usual spending take the balance to ${money(f.low.balance, currency)} before the next money in. Projection, not prophecy — but worth moving something across.`,
      amount: round2(f.low.balance),
      currency,
      link: { page: 'Home' },
    }];
  }
  const week = round2(scale.daily * 7);
  if (week > 0 && f.low.balance < week && f.low.balance < f.startBalance) {
    return [{
      id: `dip-${currency}-${cycle}`,
      kind: 'low_balance',
      severity: 'watch',
      title: `Cash dips to ${money(f.low.balance, currency)} around ${dfmt(f.low.date)}`,
      detail: `Down from ${money(f.startBalance, currency)} today, as scheduled bills land before the next income — less than a week of your usual spending (about ${money(week, currency)}).`,
      amount: round2(f.low.balance),
      currency,
      link: { page: 'Home' },
    }];
  }
  return [];
}

// Budgets that are over, or on track to be. (The "no budgets yet" nudge is
// gone: the month card on Home already offers to set them.)
function budgets(ctx) {
  const { currency, asOf, month } = ctx;
  const st = budgetStatus({ month, currency, asOf });
  if (!st.hasBudgets) return [];
  return st.categories
    .filter((c) => c.budget != null && (c.status === 'over' || c.status === 'at-risk'))
    .sort((a, b) => (b.spent - b.budget) - (a.spent - a.budget))
    .slice(0, 3)
    .map((c) => ({
      id: `budget-${currency}-${c.category}-${month}`,
      kind: 'budget',
      severity: c.status === 'over' ? 'alert' : 'watch',
      title: c.status === 'over'
        ? `Over budget on ${catLabel(c.category)} by ${money(c.spent - c.budget, currency)}`
        : `${cap(catLabel(c.category))} is on track to overrun by ${money(c.projected - c.budget, currency)}`,
      detail: c.status === 'over'
        ? `${money(c.spent, currency)} spent against a ${money(c.budget, currency)} budget, with ${st.daysInMonth - st.dayOfMonth} days left.`
        : `${money(c.spent, currency)} of ${money(c.budget, currency)} used by day ${st.dayOfMonth}. Staying under means about ${money(c.dailyAllowance || 0, currency)} a day from here.`,
      amount: round2(c.status === 'over' ? c.spent - c.budget : c.projected - c.budget),
      currency,
      link: { page: 'Month', params: { focus: 'budgets' } },
    }));
}

// Cut in Phase 2.6, because the cards already say them and they were true every
// week: the pay cycle, the subscription total, last month's savings rate, net
// worth over 30 days, the biggest charge of the month, money that came back,
// months of expenses in cash, and income that stayed in cash.

function contributionRoom(ctx) {
  const { currency, asOf } = ctx;
  // US 401(k), IRA and HSA room is for someone who files in the US (profile.js).
  if (!ctx.features().usRetirement) return [];
  const st = contributionStatus({ asOf });
  const out = [];
  for (const b of st.buckets) {
    if (b.currency !== currency || b.limit == null) continue;
    // The plan's total ceiling is the one a mega backdoor can genuinely break:
    // the excess comes back out as a corrective distribution, and the paperwork
    // is the employer's to untangle. Worth saying above everything else here.
    if (b.key === 'workplace' && b.totalOver) {
      out.push({
        id: `contrib-total-over-${st.year}`,
        kind: 'contribution_room',
        severity: 'alert',
        title: `Everything into your 401(k) is over the ${st.year} total limit`,
        detail: `${money(b.allIn, currency)} went in — deferrals, match and after-tax together — against the ${money(b.totalLimit, currency)} ceiling. Plans usually stop after-tax contributions at the cap; if yours didn't, ask HR about a corrective distribution.`,
        amount: round2(b.allIn - b.totalLimit),
        currency,
        link: { page: 'Plan', params: { tab: 'room' } },
      });
    }

    // Room left under the plan's total limit, said only to someone already using
    // a mega backdoor — for them it's the one lever left once deferrals are
    // maxed, and it disappears on December 31. Everyone else would hear about a
    // feature their plan may not even offer.
    if (b.key === 'workplace' && b.afterTaxConverted > 0 && b.totalLimit != null && !b.totalOver) {
      const left = round2(b.totalLimit - b.allIn);
      if (left > b.totalLimit * 0.1 && st.daysLeftInYear < 210) {
        out.push({
          id: `contrib-mbr-room-${st.year}`,
          kind: 'contribution_room',
          severity: st.daysLeftInYear < 75 ? 'watch' : 'info',
          title: `Up to ${money(left, currency)} of mega backdoor room left in ${st.year}`,
          detail: `${money(b.allIn, currency)} of the ${money(b.totalLimit, currency)} total limit is used, ${money(b.afterTaxConverted, currency)} of it after-tax money converted to Roth. Raising your after-tax percentage fills more of it before December 31 — if your plan caps that percentage, the cap is the real limit.`,
          amount: left,
          currency,
          link: { page: 'Plan', params: { tab: 'room' } },
        });
      }
    }
    if (b.over) {
      out.push({
        id: `contrib-over-${b.key}-${st.year}`,
        kind: 'contribution_room',
        severity: 'watch',
        title: `${b.label} is over its ${st.year} limit`,
        detail: b.key === 'workplace' || b.key === 'workplace_457'
          // Only entered sources can make a workplace plan over (retirement.js):
          // the feed's figure alone is a question, never this finding.
          ? `${money(b.total, currency)} counted against your ${money(b.limit, currency)} deferral limit, from the pre-tax and Roth dollars you entered for your workplace plan. If that looks wrong, check them against the plan’s statement: the workplace plan card under Plan → Contribution room lists the sources you entered — choose “change” there. The match and after-tax money have lines of their own and don’t count toward this limit.`
          : `${money(b.total, currency)} recorded against a ${money(b.limit, currency)} limit. Rollovers and conversions look like contributions in the data but don't count — adjust it under Plan → Contribution room if that's what happened.`,
        amount: round2(b.total - b.limit),
        currency,
        link: { page: 'Plan', params: { tab: 'room' } },
      });
      continue;
    }
    // Worth raising in the back half of the year, when there's still time to act
    // but not so much that it's noise.
    if (st.daysLeftInYear < 210 && b.remaining > b.limit * 0.15) {
      out.push({
        id: `contrib-${b.key}-${st.year}`,
        kind: 'contribution_room',
        severity: st.daysLeftInYear < 75 ? 'watch' : 'info',
        title: `${money(b.remaining, currency)} of your ${st.year} ${b.shortLabel} room is unused`,
        detail: `${money(b.total, currency)} of ${money(b.limit, currency)} used with ${st.daysLeftInYear} days left in the year${b.anyBlind ? ' — and part of the year is outside what your provider reports, so this is a floor, not a total' : ''}.`,
        amount: round2(b.remaining),
        currency,
        link: { page: 'Plan', params: { tab: 'room' } },
      });
    }
  }
  return out;
}

// The Canadian half of the same question, and it is not the same shape.
//
// contributionRoom above can say "use it or lose it" because an IRA's year really
// does end on December 31. Say that about a TFSA and it is simply false: unused
// TFSA room accumulates for as long as you are eligible, and a card telling
// someone to rush C$40,000 in before New Year would be the most damaging thing on
// this page. So the deadlines here are only the two that exist — the FHSA's room,
// which carries forward exactly one year and then goes, and the RRSP's DEDUCTION,
// which is against a tax year rather than against the room.
//
// The over-contribution is the one worth the top of the list. The CRA charges 1%
// of the excess every month it sits there, it compounds by doing nothing, and
// almost nobody finds out until a letter arrives.
function registeredRoom(ctx) {
  const { currency, asOf } = ctx;
  if (currency !== 'CAD') return [];
  // RRSP, TFSA and FHSA room is for someone who files in Canada (profile.js).
  if (!ctx.features().caRegistered) return [];
  const st = registeredStatus({ asOf });
  const out = [];

  for (const b of st.buckets) {
    if (b.over) {
      const excess = round2(b.contributed - b.limit);
      // The RRSP alone comes with a cushion: the first C$2,000 over is penalty-free
      // (undeductible, but not charged). Calling that an emergency would be crying
      // wolf at the one bucket where the rule is kinder.
      const cushion = b.key === 'rrsp' ? 2000 : 0;
      const penalised = round2(excess - cushion);
      out.push({
        id: `cra-over-${b.key}-${st.year}`,
        kind: 'registered_room',
        severity: penalised > 0 ? 'alert' : 'watch',
        title: `${b.label} is over its ${st.year} room by ${money(excess, currency)}`,
        detail: `${money(b.contributed, currency)} contributed against ${money(b.limit, currency)} of room. ${
          cushion
            ? penalised > 0
              ? `The first ${money(cushion, currency)} over is a permitted cushion; the CRA charges 1% a month on the rest — ${money(penalised * 0.01, currency)} a month — until it comes out.`
              : `That is inside the ${money(cushion, currency)} cushion the CRA allows, so no penalty, but none of the excess is deductible.`
            : `The CRA charges 1% of the excess every month it stays in — ${money(excess * 0.01, currency)} a month here — and it runs until the money comes back out.`
        }${b.limitBasis === 'accumulated' ? ' This is measured against every annual amount since 2009 added up, which is the most anyone could have — so the ceiling being generous is not what went wrong.' : ''}${b.contributedFloor ? ' Some of these accounts report no transactions, so what is shown as contributed is a floor.' : ''}${!b.contributedFloor && b.partialHistory ? ' Some of these accounts report only a recent window of history, so what is shown as contributed is a floor.' : ''}`,
        amount: excess,
        currency,
        link: { page: 'Plan', params: { tab: 'room' } },
      });
    }

    // A TFSA withdrawal is the rule Canadians get wrong most expensively: the room
    // comes back, but not until January. Nothing to say until money has actually
    // come out, and nothing worth interrupting anyone for under a thousand dollars.
    if (b.key === 'tfsa' && b.withdrawnThisYear >= 1000 && b.roomReturnsOn) {
      out.push({
        id: `cra-tfsa-withdrawal-${st.year}`,
        kind: 'registered_room',
        severity: 'watch',
        title: `${money(b.withdrawnThisYear, currency)} came out of your TFSA — that room returns in January, not now`,
        detail: `Putting it back before ${dfmt(b.roomReturnsOn)} spends ${b.upperBound ? 'whatever room you have left' : `the ${money(b.remaining, currency)} you have left`} rather than the room you just freed, and the CRA charges 1% a month on anything over. On ${dfmt(b.roomReturnsOn)} the whole ${money(b.withdrawnThisYear, currency)} is yours again.`,
        amount: b.withdrawnThisYear,
        currency,
        link: { page: 'Plan', params: { tab: 'room' } },
      });
    }

    // The FHSA is the one bucket where "use it or lose it" is literally true, and
    // only for the part above a single year's carry-forward. Stated against an
    // entered CRA figure only — inventing the room and then telling someone they
    // are about to lose it would be the same mistake twice.
    if (b.key === 'fhsa' && b.limitBasis === 'noa' && !b.contributedFloor && b.annualLimit && st.daysLeftInYear <= 120) {
      const lost = round2(Math.max(0, b.remaining - b.annualLimit));
      if (lost >= 500) {
        out.push({
          id: `cra-fhsa-${st.year}`,
          kind: 'registered_room',
          severity: st.daysLeftInYear <= 45 ? 'watch' : 'info',
          title: `${b.partialHistory ? 'Up to ' : ''}${money(lost, currency)} of FHSA room won't carry into ${st.year + 1}`,
          detail: `${money(b.contributed, currency)} of ${money(b.limit, currency)} used with ${st.daysLeftInYear} days left in the year. Only one year of unused FHSA room carries forward — ${money(b.annualLimit, currency)} of it — and the rest is gone on December 31. TFSA room stacks; this does not.${b.partialHistory ? ' One of these accounts reports only a recent window of history, so what is shown as used is a floor and the room is a ceiling.' : ''}`,
          amount: lost,
          currency,
          link: { page: 'Plan', params: { tab: 'room' } },
        });
      }
    }

    // The RRSP's room never expires. What expires is the chance to deduct a
    // contribution against a tax year, on the 60th day of the next one. That date
    // is read off `asOf` rather than off the card's year: from January 1 the card
    // has moved on to the new year, while the deadline that matters — last year's
    // — is still weeks away, and that stretch is the whole RRSP season.
    if (b.key === 'rrsp' && b.limitBasis === 'noa' && !b.contributedFloor && b.remaining > 0) {
      const calYear = Number(asOf.slice(0, 4));
      const deadline = asOf <= rrspDeadline(calYear) ? rrspDeadline(calYear) : rrspDeadline(calYear + 1);
      const taxYear = Number(deadline.slice(0, 4)) - 1;
      const daysLeft = daysBetween(asOf, deadline);
      if (daysLeft >= 0 && daysLeft <= 75) {
        out.push({
          id: `cra-rrsp-${taxYear}`,
          kind: 'registered_room',
          severity: daysLeft <= 30 ? 'watch' : 'info',
          title: `${daysLeft} days to put anything against your ${taxYear} taxes`,
          detail: `${b.partialHistory ? 'At most ' : ''}${money(b.remaining, currency)} of RRSP room left, and a contribution counts against ${taxYear} only if it lands by ${dfmt(deadline)}. After that it counts against ${taxYear + 1}. The room itself carries forward either way — the deduction against ${taxYear}'s income is the part with a date on it.${b.partialHistory ? ' One of these accounts reports only a recent window of history, so anything paid in before it began is invisible here.' : ''}`,
          amount: b.remaining,
          currency,
          link: { page: 'Plan', params: { tab: 'room' } },
        });
      }
    }
  }
  return out;
}

function goalProgress(ctx) {
  const { currency } = ctx;
  const out = [];
  for (const g of goalsWithStatus()) {
    if (g.currency !== currency) continue;
    if (g.reached) {
      out.push({
        id: `goal-done-${g.id}`,
        kind: 'goal',
        severity: 'good',
        title: `Goal reached: ${g.name}`,
        detail: `${money(g.current, currency)} against a target of ${money(g.target, currency)}.`,
        currency,
        link: { page: 'Plan' },
      });
    } else if (g.deadline?.onTrack === false && g.deadline.daysLeft > 0) {
      out.push({
        // The goal and its deadline, not the month: behind is behind until the
        // deadline moves, and a dismissal should hold until then.
        id: `goal-off-${g.id}-${g.deadline.date}`,
        kind: 'goal',
        severity: 'watch',
        title: `${g.name} is behind its pace`,
        detail: `${money(g.remaining, currency)} to go by ${dfmt(g.deadline.date)}, which needs ${money(g.deadline.requiredPerMonth, currency)} a month. Recent pace is ${money(g.perMonth || 0, currency)}.`,
        amount: round2(g.deadline.shortfallPerMonth || 0),
        currency,
        link: { page: 'Plan' },
      });
    }
  }
  return out;
}

// Utilisation is reported by band, and the id carries the band, so one
// dismissal holds until the card crosses into a higher one instead of coming
// back every month. A card at 40% between two statements is how a card that is
// paid in full looks most of the month, so only a card close to its limit (90%,
// where a purchase can be declined) asks for attention. A card the person took
// out of net worth (someone else's, visible to them) is not theirs to pay down.
const UTIL_BANDS = [90, 50, 30];
function creditUtilization(ctx) {
  const { currency } = ctx;
  const cards = db.prepare(`
    SELECT id, name, balance_current, credit_limit FROM accounts
    WHERE type = 'credit' AND currency = ? AND credit_limit > 0
      AND closed_at IS NULL AND include_in_net_worth != 0`).all(currency);
  const out = [];
  for (const c of cards) {
    const pct = (c.balance_current / c.credit_limit) * 100;
    const band = UTIL_BANDS.find((b) => pct >= b);
    if (!band) continue;
    out.push({
      // By account id: two cards can share a name, and a shared id is a card
      // the dedupe below silently drops.
      id: `util-${c.id}-${band}`,
      kind: 'credit_utilization',
      severity: band >= 90 ? 'watch' : 'info',
      title: `${c.name} is at ${Math.round(pct)}% of its limit`,
      detail: `${money(c.balance_current, currency)} against a ${money(c.credit_limit, currency)} limit. ${band >= 90
        ? 'Close enough that a purchase could be declined; paying some of it down now also helps the credit score fastest.'
        : 'Utilisation over 30% is the part of a credit score that responds fastest to being paid down.'}`,
      amount: round2(c.balance_current),
      currency,
      link: { page: 'Wealth', params: { tab: 'debt' } },
    });
  }
  return out;
}

// A card paid off in full every month is not carrying debt, whatever balance the
// sync happened to catch: interest is charged on what stays, and a transactor pays
// none of it. `observedPayment` — the median of what actually left the chequing
// account towards this debt — is the closest thing FinStore has to knowing, and a
// payment that covers most of the balance every month is a person who never sees
// an interest line. Loans carry by construction.
//
// This is a fact about a debt rather than about an insight, so it belongs in
// debt.js beside observedPayment; it lives here only because that file is in
// flight, and should move the next time it's open.
const carriesBalance = (a) => {
  if (a.type !== 'credit') return true;
  if (a.observedPayment == null) return true; // no payment history: take the balance at face value
  return a.observedPayment < a.balance * 0.75;
};

const spanLabel = (months) => (months < 24 ? `${months} months` : `${Math.round(months / 12)} years`);

// What the debt costs while nothing happens.
//
// There are two true sentences here and they are the same finding told twice, so
// only one is ever shown. "This is costing C$56 a day" is the right one for money
// genuinely being carried. "At the minimum, this card isn't paid off until 2040"
// is the right one when the minimum is a treadmill, and it is far more arresting
// whenever it's true — a date needs no explaining and a percentage does.
function debtCost(ctx) {
  const { currency } = ctx;
  const plan = debtPlan({ currency });
  if (!plan.available) return [];
  const carried = plan.accounts.filter((a) => a.balance > 0 && a.apr != null && a.minimum != null && carriesBalance(a));
  if (!carried.length) return [];

  // Cards only. A 25-year mortgage clearing in 25 years is the plan working, not
  // news, and the same sentence about one would be scaremongering with arithmetic.
  const run = plan.runs?.minimums;
  const treadmill = run ? carried
    .filter((a) => a.type === 'credit' && a.balance >= 500)
    .map((a) => ({ a, line: run.accounts.find((r) => r.id === a.id) }))
    .filter(({ line }) => line && (line.clearedMonth == null || line.clearedMonth >= 120))
    .sort((x, y) => y.a.balance - x.a.balance)[0] : null;

  if (treadmill) {
    const { a, line } = treadmill;
    const never = line.clearedMonth == null;
    const faster = simulate([a], { extra: a.minimum });
    return [{
      // The card, not the month: the treadmill is the same finding until the
      // balance or the minimum changes it, and a dismissal should hold.
      id: `debt-minimum-${a.id}`,
      kind: 'debt_cost',
      severity: 'watch',
      title: never
        ? `At the minimum, ${a.name} never clears`
        : `At the minimum, ${a.name} isn't paid off until ${line.clearedOn.slice(0, 4)}`,
      detail: `${money(a.balance, currency)} at ${a.apr}%, against ${
        a.minimumEstimated
          ? `a minimum FinStore puts at ${money(a.minimum, currency)} — issuers don't publish theirs, so that part is an estimate`
          : `its ${money(a.minimum, currency)} minimum`
      }. ${
        never
          ? `The interest is ${money(a.monthlyInterest, currency)} a month and the payment barely covers it, so the balance stops falling.`
          : `That's ${money(line.interest, currency)} of interest over ${spanLabel(line.clearedMonth)}.`
      }${
        faster && faster.months && !faster.never
          ? ` Paying twice the minimum — ${money(a.minimum * 2, currency)} a month — clears it in ${spanLabel(faster.months)} for ${money(faster.totalInterest, currency)}.`
          : ''
      }`,
      amount: never ? a.balance : round2(line.interest),
      currency,
      link: { page: 'Wealth', params: { tab: 'debt' } },
    }];
  }

  const interest = round2(carried.reduce((s, a) => s + a.monthlyInterest, 0));
  // Under fifty dollars a month the daily figure is a rounding error in a headline
  // voice: true, and not worth interrupting anyone for.
  if (interest < 50) return [];
  const owed = carried.reduce((s, a) => s + a.balance, 0);
  const rate = round2(carried.reduce((s, a) => s + a.apr * a.balance, 0) / owed);
  const top = [...carried].sort((x, y) => y.monthlyInterest - x.monthlyInterest)[0];
  return [{
    // By size rather than by month: dismissed, it stays dismissed until the
    // monthly interest doubles.
    id: `debt-cost-${currency}-${Math.floor(Math.log2(interest / 50))}`,
    kind: 'debt_cost',
    // Expensive money is worth watching; a mortgage at prime is worth knowing.
    severity: rate >= 10 ? 'watch' : 'info',
    title: `Your debt costs ${money(round2((interest * 12) / 365), currency)} a day`,
    detail: `${money(interest, currency)} a month in interest on ${money(owed, currency)} across ${carried.length} balance${carried.length === 1 ? '' : 's'}, at a weighted ${rate}%.${
      carried.length > 1 ? ` ${top.name} is ${money(top.monthlyInterest, currency)} of it, at ${top.apr}%.` : ''
    } None of that is spending — it's the price of standing still.`,
    amount: interest,
    currency,
    link: { page: 'Wealth', params: { tab: 'debt' } },
  }];
}

// The one thing the payoff plan can't work around.
//
// Without a rate there is no order to pay debts in, no cost of standing still and
// no payoff date — the whole Debt tab goes quiet about that account. Worth saying
// once. The id carries no month, unlike every other id in this file, precisely so
// that dismissing it dismisses it for good: a person who has decided not to type
// their rate in has answered the question, and asking again every month is how a
// useful engine turns into a nag.
function debtMissingRate(ctx) {
  const { currency } = ctx;
  // Under five hundred dollars the rate wouldn't change any decision, and the
  // prompt would cost more attention than the answer is worth. Only the accounts
  // are needed here — debtPlan would run all three payoff simulations to get them.
  const missing = debtAccounts(currency).filter((a) => a.apr == null && a.balance >= 500);
  if (!missing.length) return [];
  const total = round2(missing.reduce((s, a) => s + a.balance, 0));
  return [{
    id: `debt-no-rate-${currency}-${missing.map((a) => a.id).join('-')}`,
    kind: 'debt_no_rate',
    severity: 'info',
    title: missing.length === 1
      ? `No interest rate on ${missing[0].name}`
      : `${missing.length} debts have no interest rate`,
    detail: `${money(total, currency)} owed at a rate FinStore doesn't know, so the payoff plan can't rank ${missing.length === 1 ? 'it' : 'them'} or say what ${missing.length === 1 ? 'it costs' : 'they cost'}${missing.length > 1 ? ` — ${missing.map((a) => a.name).join(', ')}` : ''}. The number is on any statement, and everything on the Debt tab is built on it.`,
    amount: total,
    currency,
    link: { page: 'Wealth', params: { tab: 'debt' } },
  }];
}

// How long a hand-entered value stays true, by what it's a value of. A condo
// revalued last spring is fine; a wallet valued last spring is fiction, because
// crypto can move further in a fortnight than a house does in a decade.
const STALE_AFTER = { property: 365, vehicle: 183, crypto: 30 };

// A manual value is a statement about a date, and net worth carries it flat
// forever after. That's the honest choice — inventing a trend would be worse —
// but it does mean a figure typed once quietly ages into a wrong one, and nothing
// else in the app will ever say so.
function staleValuations(ctx) {
  const { currency, asOf } = ctx;
  const out = [];
  for (const a of listManual()) {
    const limit = STALE_AFTER[a.kind];
    if (a.currency !== currency || !limit || !a.asOf) continue;
    const age = daysBetween(a.asOf, asOf);
    // A small figure drifting is not worth anyone's morning.
    if (age <= limit || Math.abs(a.value) < 1000) continue;
    out.push({
      id: `stale-value-${a.id}-${a.asOf}`,
      kind: 'stale_valuation',
      severity: 'info',
      title: `${a.name} hasn't been revalued since ${dfmt(a.asOf)}`,
      detail: `${money(a.value, currency)}, entered ${agoLabel(age)} ago and carried flat through every net-worth figure since. ${
        a.kind === 'crypto'
          ? 'A month is long enough for a wallet to be worth something else entirely.'
          : a.kind === 'vehicle'
            ? 'Six months of depreciation has happened to it whether or not the number moved.'
            : 'Worth a fresh look once a year — an old number here quietly moves every net-worth figure in the app.'
      }`,
      amount: round2(a.value),
      currency,
      link: { page: 'Accounts', params: { tab: 'sources' } },
    });
  }
  // Two at most. A list of everything you own, each row saying "check me", is a
  // chore rather than a finding.
  return out.sort((x, y) => y.amount - x.amount).slice(0, 2);
}

const GENERATORS = [
  cashflow, budgets, spendPace, categoryShifts, subscriptions, duplicates, fees,
  contributionRoom, registeredRoom, goalProgress, creditUtilization, debtCost, debtMissingRate, overdueDebts,
  staleValuations,
];
// (Payments to people used to be a finding here; they are spending now, and
// the ones worth a look are in the review queue — classify.js.)

// Findings that read "now": the pace of this month, what is due next, today's
// balances against usual spending, whether a charge has stopped. With the feed
// days behind, every one of them is wrong in a confident voice, so they wait
// until the data catches up. Findings about what already happened stay.
const NEEDS_CURRENT_DATA = new Set([
  cashflow, budgets, spendPace, categoryShifts, subscriptions, goalProgress, creditUtilization,
]);

// One finding per broken connection, and one per currency whose cash
// accounts are behind.
function connectionFindings(fresh, asOf) {
  const out = [];
  for (const p of fresh.problems) {
    // A retry in its first day is routine; say nothing until it has cost a day.
    const behind = p.lastSync ? daysBetween(p.lastSync.slice(0, 10), asOf) : Infinity;
    if (p.status === 'retrying' && behind < STALE_DAYS_FOR_RETRY_NOTICE) continue;
    if (p.status === 'disconnected') continue;
    out.push({
      id: `connection-${p.itemId}-${p.status}`,
      kind: 'connection',
      severity: p.status === 'retrying' ? 'watch' : 'alert',
      title: p.status === 'reauth'
        ? `${p.institution} needs you to sign in again`
        : p.status === 'retrying'
          ? `${p.institution} hasn't synced since ${p.lastSync ? dfmt(p.lastSync.slice(0, 10)) : 'it was linked'}`
          : `${p.institution} can't sync`,
      detail: p.detail || 'Syncing stopped.',
      link: { page: 'Accounts', params: { tab: 'sources' } },
      action: p.status === 'retrying' ? null : { kind: 'reconnect', itemId: p.itemId },
    });
  }
  for (const [currency, f] of Object.entries(fresh.byCurrency || {})) {
    if (!f.stale) continue;
    out.push({
      id: `stale-${currency}-${f.dataAsOf || 'never'}`,
      kind: 'stale_data',
      severity: 'alert',
      currency,
      title: f.dataAsOf ? `Your ${currency} accounts stop at ${dfmt(f.dataAsOf)}` : `Your ${currency} accounts haven't synced yet`,
      detail: f.dataAsOf
        ? `${f.staleDays} days without a successful sync. Pace, forecast and this month's ${currency} figures are held back until it catches up.`
        : 'Sync once and the rest of FinStore starts answering.',
      link: { page: 'Accounts', params: { tab: 'sources' } },
    });
  }
  return out;
}
const STALE_DAYS_FOR_RETRY_NOTICE = 1;

// ---------- assembly ----------
// Exported for notify.js, so a notification states a figure exactly as the
// insight beside it does.
export const money = (n, currency) => {
  const sym = currency === 'CAD' ? 'C$' : currency === 'USD' ? '$' : `${currency} `;
  const abs = Math.abs(n);
  const dec = abs < 100 && abs % 1 !== 0 ? 2 : 0;
  return `${n < 0 ? '−' : ''}${sym}${abs.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec })}`;
};
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
// Dates inside sentences read as dates, not as database values.
const dfmt = (d) => (d ? new Date(`${d}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '');
// "14 months" is a number people have to convert; "over a year" is the one they
// already think in.
const agoLabel = (days) => {
  const months = Math.max(1, Math.round(days / 30.44));
  if (months < 18) return `${months} month${months === 1 ? '' : 's'}`;
  const years = Math.round(months / 12);
  return `${years} year${years === 1 ? '' : 's'}`;
};

export function generateInsights({ asOf = today(), includeDismissed = false } = {}) {
  const month = monthOf(asOf);
  const dismissed = dismissedSet();
  const snoozed = snoozedMap();
  const isSnoozed = (id) => snoozed[id] && snoozed[id] > asOf;
  const fresh = freshness({ asOf });
  const all = connectionFindings(fresh, asOf);
  // What the profile switches on, read once for every generator.
  let feat = null;
  const featuresOnce = () => (feat ??= features());
  for (const currency of activeCurrencies()) {
    // The spend streams are read by two generators; detected once.
    let streams = null;
    const ctx = {
      currency, asOf, month,
      scale: spendScale(currency, asOf),
      spendStreams: () => (streams ??= detectStreams({ scope: 'spend', asOf })),
      features: featuresOnce,
    };
    for (const gen of GENERATORS) {
      if (staleIn(fresh, currency) && NEEDS_CURRENT_DATA.has(gen)) continue;
      try {
        all.push(...gen(ctx));
      } catch (e) {
        // One generator falling over must not take the page with it — the rest of
        // the findings are still true.
        console.error(`[FinStore] insight generator ${gen.name} failed:`, e.message);
      }
    }
  }

  const seen = new Set();
  const unique = all.filter((i) => (seen.has(i.id) ? false : seen.add(i.id)));
  const hidden = (i) => dismissed.has(i.id) || isSnoozed(i.id);
  const ranked = unique
    .filter((i) => includeDismissed || !hidden(i))
    .map((i) => ({
      ...i,
      score: SEVERITY_WEIGHT[i.severity] + Math.min(400, Math.abs(i.amount || 0) / 25),
    }))
    .sort((a, b) => b.score - a.score);

  return {
    asOf,
    month,
    freshness: fresh,
    insights: ranked,
    counts: {
      alert: ranked.filter((i) => i.severity === 'alert').length,
      watch: ranked.filter((i) => i.severity === 'watch').length,
      good: ranked.filter((i) => i.severity === 'good').length,
      info: ranked.filter((i) => i.severity === 'info').length,
      dismissed: dismissed.size,
      snoozed: Object.values(snoozed).filter((until) => until > asOf).length,
    },
    // Findings true right now that the person dismissed or snoozed. notify.js
    // reads it, so a warning it phrases its own way (low cash) still respects
    // the dismissal of the finding it stands for.
    silenced: unique.filter(hidden).map((i) => i.id),
  };
}
