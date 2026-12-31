import db from './db.js';
import {
  round2, today, addDays, daysBetween, currentValue, trendPerDay, primaryCurrency, SPEND_FILTER,
  isIsoDate, isDebtType,
} from './analytics.js';
import { hasKey, isPlainObject, strictNumber } from './validate.js';
import { valueSeries } from './series.js';
import { typicalMonthlySpend } from './spending.js';
import { badRequest, notFound } from './errors.js';

// Goals: a target, and an honest answer to "am I going to get there?".
//
// The value side of a goal is never stored — it's read from the same accounts
// every other page reads, so a goal can't quietly drift out of date. What IS
// stored is the target, the deadline, and (for debt) where you started, since
// "paid off 60% of the card" is unanswerable without knowing the starting point.

export const KINDS = {
  net_worth: { label: 'Net worth', direction: 'up' },
  cash: { label: 'Cash savings', direction: 'up' },
  investments: { label: 'Investments', direction: 'up' },
  debt: { label: 'Debt payoff', direction: 'down' },
  account: { label: 'One account', direction: 'up' },
  custom: { label: 'Tracked by hand', direction: 'up' },
};

export const listGoals = ({ includeArchived = false } = {}) =>
  db.prepare(`SELECT * FROM goals ${includeArchived ? '' : 'WHERE archived = 0'} ORDER BY archived, created_at`).all();

const accountOf = (id) => db.prepare('SELECT id, type, currency, balance_current FROM accounts WHERE id = ?').get(Number(id));

// Which way a goal moves. A goal on one account follows the account: paying a
// card down to zero is progress downward, like a debt goal.
const isDown = (goal) => KINDS[goal.kind]?.direction === 'down'
  || (goal.kind === 'account' && isDebtType(accountOf(goal.account_id)?.type));

const targetError = (down) => badRequest(down ? 'Target must be zero or more.' : 'Target must be a positive amount.');
const targetOk = (t, down) => {
  const n = strictNumber(t);
  return Number.isFinite(n) && (down ? n >= 0 : n > 0);
};
const optionalDate = (d) => {
  if (d != null && d !== '' && !isIsoDate(d)) throw badRequest('A target date is a date like 2027-06-30.');
  return d || null;
};
const optionalAmount = (v, what) => {
  if (v == null || v === '') return null;
  const n = strictNumber(v);
  if (!Number.isFinite(n)) throw badRequest(`${what} must be a number.`);
  return round2(n);
};
const nameOf = (name) => {
  if (typeof name !== 'string' || !name.trim()) throw badRequest('A goal needs a name.');
  return name.trim();
};

export function createGoal({ name, kind, target, currency = 'USD', target_date = null, account_id = null, manual_value = null, note = null }) {
  const cleanName = nameOf(name);
  if (!hasKey(KINDS, kind)) throw badRequest(`Unknown goal type "${kind}".`);
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) throw badRequest('A currency is a three-letter code, like USD.');
  let acct = null;
  if (kind === 'account') {
    if (!account_id) throw badRequest('Pick an account for an account goal.');
    acct = accountOf(account_id);
    if (!acct) throw badRequest('That account doesn\'t exist.');
    // The account's own currency; anything else would label its balance wrong.
    currency = acct.currency;
  }
  const down = KINDS[kind].direction === 'down' || (acct && isDebtType(acct.type));
  // Zero is the whole point of a payoff goal, and meaningless for the rest.
  if (!targetOk(target, down)) throw targetError(down);
  const date = optionalDate(target_date);
  const manual = optionalAmount(manual_value, 'The amount');
  // Debt payoff is measured from where you started, so the starting balance is
  // captured once, now — later syncs must not move the finish line backwards.
  const baseline = kind === 'debt' ? currentValue('debt', currency)
    : down ? round2(acct.balance_current ?? 0) : null;
  const id = db.prepare(`
    INSERT INTO goals (name, kind, target, currency, target_date, account_id, baseline, manual_value, note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(cleanName, kind, round2(Number(target)), currency, date, acct ? acct.id : null,
      baseline, manual, note ? String(note) : null).lastInsertRowid;
  return db.prepare('SELECT * FROM goals WHERE id = ?').get(id);
}

const FIELDS = ['name', 'target', 'target_date', 'manual_value', 'note', 'archived', 'baseline'];
export function updateGoal(id, patch) {
  if (!isPlainObject(patch)) throw badRequest('Send an object.');
  const goal = db.prepare('SELECT * FROM goals WHERE id = ?').get(id);
  if (!goal) throw notFound('No such goal.');
  // The same rules as createGoal: an edit is not a way around them.
  const clean = {};
  if ('name' in patch) clean.name = nameOf(patch.name);
  if ('target' in patch) {
    const down = isDown(goal);
    if (!targetOk(patch.target, down)) throw targetError(down);
    clean.target = round2(Number(patch.target));
  }
  if ('target_date' in patch) clean.target_date = optionalDate(patch.target_date);
  if ('manual_value' in patch) clean.manual_value = optionalAmount(patch.manual_value, 'The amount');
  if ('baseline' in patch) clean.baseline = optionalAmount(patch.baseline, 'The starting balance');
  if ('note' in patch) clean.note = patch.note == null || patch.note === '' ? null : String(patch.note);
  if ('archived' in patch) {
    if (![0, 1, true, false].includes(patch.archived)) throw badRequest('archived is true or false.');
    clean.archived = patch.archived ? 1 : 0;
  }
  const sets = [];
  const args = [];
  for (const f of FIELDS) {
    if (!(f in clean)) continue;
    sets.push(`${f} = ?`);
    args.push(clean[f]);
  }
  if (sets.length) db.prepare(`UPDATE goals SET ${sets.join(', ')} WHERE id = ?`).run(...args, id);
  return db.prepare('SELECT * FROM goals WHERE id = ?').get(id);
}

export const deleteGoal = (id) => db.prepare('DELETE FROM goals WHERE id = ?').run(id);

// Where a goal stands, and where its own trend says it's heading.
export function goalStatus(goal, { asOf = today() } = {}) {
  const down = isDown(goal);
  const current = goal.kind === 'custom'
    ? round2(goal.manual_value ?? 0)
    : currentValue(goal.kind, goal.currency, goal.account_id);

  // Progress runs from a start point to the target. Growth goals start at zero —
  // "$200k net worth" reads as three-quarters done at $150k, which is what people
  // mean. Payoff goals start at the debt they had when the goal was made.
  const start = down ? (goal.baseline ?? current) : 0;
  const span = goal.target - start;
  const reachedNow = down ? current <= goal.target : current >= goal.target;
  // No distance to cover (or a payoff goal whose baseline was already below
  // target): done only if it's actually there.
  const noSpan = down ? span >= 0 : span <= 0;
  const done = noSpan ? (reachedNow ? 1 : 0) : (current - start) / span;
  const pct = Math.max(0, Math.min(1, done));
  const remaining = round2(down ? Math.max(0, current - goal.target) : Math.max(0, goal.target - current));
  const reached = reachedNow;

  const series = goal.kind === 'custom' ? [] : valueSeries(goal.kind, goal.currency, goal.account_id).filter((p) => p.date <= asOf);
  // The same pace the net-worth projection uses: fitted over 90 days on the
  // whole history, each account counted from its first snapshot — so linking a
  // savings account doesn't "fund" a cash goal overnight, and a newly linked
  // card doesn't read as debt growing.
  const trend = goal.kind === 'custom'
    ? null
    : trendPerDay(valueSeries(goal.kind, goal.currency, goal.account_id, { complete: false }).filter((p) => p.date <= asOf), 90);
  // Progress per day, signed so that positive always means "moving toward the
  // target" whichever way the number itself is travelling.
  const perDay = trend ? (down ? -trend.perDay : trend.perDay) : null;

  let projectedDate = null;
  let daysToGo = null;
  if (!reached && perDay != null && perDay > 0 && remaining > 0) {
    daysToGo = Math.ceil(remaining / perDay);
    // Beyond a couple of decades the arithmetic still works and the answer stops
    // meaning anything; better to say "not at this pace".
    if (daysToGo <= 365 * 20) projectedDate = addDays(asOf, daysToGo);
  }

  let deadline = null;
  if (goal.target_date) {
    const left = daysBetween(asOf, goal.target_date);
    const requiredPerDay = left > 0 ? remaining / left : null;
    deadline = {
      date: goal.target_date,
      daysLeft: left,
      requiredPerDay: requiredPerDay == null ? null : round2(requiredPerDay),
      requiredPerMonth: requiredPerDay == null ? null : round2(requiredPerDay * 30.4375),
      onTrack: reached ? true : (perDay != null && requiredPerDay != null ? perDay >= requiredPerDay : null),
      // How far off the pace is, in the units the user set the goal in.
      shortfallPerMonth: reached || perDay == null || requiredPerDay == null
        ? null : round2(Math.max(0, requiredPerDay - perDay) * 30.4375),
    };
  }

  return {
    ...goal,
    label: KINDS[goal.kind]?.label || goal.kind,
    direction: down ? 'down' : 'up',
    current,
    start: round2(start),
    pct: round2(pct * 100),
    remaining,
    reached,
    perDay: perDay == null ? null : round2(perDay),
    perMonth: perDay == null ? null : round2(perDay * 30.4375),
    trendDays: trend?.spanDays ?? null,
    projectedDate,
    daysToGo,
    deadline,
    // A short tail is enough for the card's sparkline; the full history lives on
    // Trends, and shipping 700 points per goal to draw 120px of line is waste.
    series: series.filter((p) => p.date >= addDays(asOf, -180)),
  };
}

export const goalsWithStatus = (opts) => listGoals().map((g) => goalStatus(g, opts));

// Sensible starting goals for someone who has never set one — built from what
// the accounts already say, so the first click produces something true rather
// than a blank form. Suggested only; nothing is written until asked.
// Whole amounts with their currency, as the rest of the app writes them
// ("C$5,936", "$30,000"). The same shape as insights.js's money(), which
// imports this file and so can't be imported here.
const whole = (n, currency) => {
  const sym = currency === 'CAD' ? 'C$' : currency === 'USD' ? '$' : `${currency} `;
  return `${n < 0 ? '−' : ''}${sym}${Math.abs(Math.round(n)).toLocaleString('en-US')}`;
};

export function goalSuggestions(currency = primaryCurrency()) {
  const out = [];
  const cash = currentValue('cash', currency);
  const debt = currentValue('debt', currency);
  const net = currentValue('net_worth', currency);
  // A typical whole month (spending.js), so a ledger 40 days old isn't read
  // as three months that were a third as expensive. None yet, no suggestion.
  const monthlySpend = typicalMonthlySpend()[currency] || 0;

  if (monthlySpend > 0) {
    const target = Math.ceil((monthlySpend * 6) / 500) * 500;
    if (target > cash) {
      out.push({
        kind: 'cash', name: '6-month emergency fund', target, currency,
        why: `Six months of your typical spending (${whole(monthlySpend, currency)}/month). You have ${whole(cash, currency)} in cash now.`,
      });
    }
  }
  if (debt > 0) {
    out.push({ kind: 'debt', name: 'Clear all debt', target: 0, currency, why: `You currently owe ${whole(debt, currency)}.` });
  }
  if (net > 0) {
    // Next round number that's actually ahead of you, not a multiple you passed.
    const mag = Math.pow(10, Math.floor(Math.log10(Math.max(net, 1))));
    const step = mag >= 100000 ? mag / 2 : mag;
    const target = Math.ceil((net + step * 0.1) / step) * step;
    out.push({ kind: 'net_worth', name: `Net worth ${whole(target, currency)}`, target, currency, why: `You're at ${whole(net, currency)} today.` });
  }
  return out;
}
