import db from './db.js';
import { daysBetween } from './analytics.js';
import { limitKeyFor } from './retirement.js';
import { bucketFor } from './registered.js';
import { unitDeltasByDate, currentPositions } from './reconstruct.js';
import { postingShifts } from './posting.js';
import { rateOn } from './fx.js';

// Investment flows (Phase 1.6): what each investment_transactions row did to
// the money in its account, decided once here and stored in `flow`. Performance,
// contribution room and the tax helper read it instead of each re-deriving
// meaning from Plaid's `type`, `subtype` and description, which is how the same
// row used to be new money to one page and market return to another.
//
//   contribution        new money into the account from outside the user's
//                       investment accounts. Spends contribution room.
//   withdrawal          money out of the account to outside.
//   internal_transfer   money moving inside the account (fund to fund, a sweep)
//                       or a cash "transfer" the feed doesn't place. Nothing new
//                       arrived, so it is neither money in nor return.
//   in_kind             shares arriving or leaving without cash: a vest, or an
//                       account moved between brokers. Money in at market value,
//                       but nobody's cash contribution.
//   rollover_conversion money moved between tax-advantaged places: a Roth
//                       conversion (backdoor, or a plan's in-plan "Source to
//                       Source" pair), a rollover, a TFSA-to-TFSA transfer.
//                       Never spends room a second time.
//   income              what the holdings paid: dividends, interest, capital-gain
//                       distributions, and plan credits nobody contributed.
//   fee                 costs and taxes taken by the account.
//   trade               value moving between holdings: buys, sells, reinvested
//                       dividends, corporate actions.
//
// Called from classify.js after every sync, import and rule change, and by the
// readers below whenever a row has no flow yet (a script or test inserted it).

export const FLOWS = ['contribution', 'withdrawal', 'internal_transfer', 'in_kind', 'rollover_conversion', 'income', 'fee', 'trade'];

// A conversion or rollover says so in its description, whichever subtype the
// feed gives it. "Source to Source" is how workplace recordkeepers book an
// in-plan Roth conversion.
const CONVERSION = /source\s+to\s+source|\bconver(?:sion|ted|t)\b|roll[\s-]?over|trustee[\s-]to[\s-]trustee/i;
// A plan recycling money other participants left behind. Booked as a deposit,
// but nobody contributed it.
const FORFEITURE = /forfeiture/i;
// Stock compensation delivered into the account, booked as cash "value in"
// (the retired stock-plan import script booked every release this way, and
// those rows are still in databases it ran against).
const VEST = /\bstock\s+release\b|\bvest(?:ed|ing)?\b|\brsu\b/i;
const FEE_SUB = /fee|expense|^tax$|tax withheld|non-resident tax/;
const INCOME_SUB = /dividend|interest|capital gain|unqualified gain/;
const CORPORATE_SUB = /split|spin off|merger|stock distribution|exercise|assignment|expire/;
const CONTRIB_SUB = new Set(['contribution', 'deposit']);
// Legs of one move are booked within a few business days of each other.
const PAIR_DAYS = 5;

const near = (a, b) => Math.abs(a + b) <= Math.max(0.01, 0.001 * Math.abs(a));

/**
 * Money in, positive, for one row of a given flow — the single place that knows
 * Plaid's sign conventions. Cash credited is a NEGATIVE amount; a contribution
 * reported only as the fund purchase it made carries the purchase's positive
 * amount; shares moved in kind are worth quantity × price, in the direction the
 * quantity says.
 */
export function moneyIn(r) {
  const amount = Number(r.amount) || 0;
  const type = (r.type || '').toLowerCase();
  if (type === 'buy' && r.flow === 'contribution') return amount;
  if (type === 'transfer' || r.flow === 'in_kind') return valueIn(r);
  return -amount;
}

function valueIn(r) {
  const amount = Number(r.amount) || 0;
  const q = Number(r.quantity) || 0;
  const p = Number(r.price) || 0;
  if (!r.is_cash && q) {
    if (p > 0) return q * p;
    return Math.sign(q) * Math.abs(amount);
  }
  return -amount;
}

// What a row means on its own, before looking at the rows around it.
function baseFlow(r) {
  const type = (r.type || '').toLowerCase();
  const sub = (r.subtype || '').toLowerCase();
  const name = r.name || '';
  if (/reinvest/.test(sub)) return 'trade'; // the buy side of a DRIP; the dividend is its own row
  if (FORFEITURE.test(name)) return 'income';
  if ((r.is_cash || type === 'transfer' || type === 'cash') && CONVERSION.test(name)) return 'rollover_conversion';
  if (type === 'fee' || FEE_SUB.test(sub)) return 'fee';
  if (INCOME_SUB.test(sub)) return 'income';
  // Plaid's "distribution" is both a fund paying out (cash in) and money leaving
  // a retirement account (cash out). The sign tells them apart.
  if (sub === 'distribution') return Number(r.amount) < 0 ? 'income' : 'withdrawal';
  if (type === 'buy' && sub === 'contribution') return 'contribution';
  if (type === 'buy' || type === 'sell' || type === 'cancel') return 'trade';
  if (CORPORATE_SUB.test(sub)) return 'trade';
  if (type === 'transfer') {
    // An account moved in or out from another institution, cash or shares.
    if (sub === 'account transfer') return 'in_kind';
    // A stock plan's cash dividend lands as a transfer on the cash line.
    if (r.is_cash && /dividend|interest/i.test(name)) return 'income';
    return !r.is_cash && Number(r.quantity) ? 'in_kind' : 'internal_transfer';
  }
  if (type === 'cash') {
    if (CONTRIB_SUB.has(sub)) return VEST.test(name) ? 'in_kind' : 'contribution';
    if (sub === 'withdrawal') return 'withdrawal';
  }
  return 'internal_transfer';
}

const isTransferLeg = (r) => (r.type || '').toLowerCase() === 'transfer' || (r.subtype || '').toLowerCase() === 'transfer';

/**
 * Every row's flow, from the rows alone. Pure, so the rules can be read and
 * tested without a database: `rows` carry the investment_transactions columns
 * plus `is_cash` (the row is on a cash line) and the account's `account_subtype`
 * and `account_name`.
 */
export function decideFlows(rows, { distrusted = new Set() } = {}) {
  const flow = new Map(rows.map((r) => [r.id, baseFlow(r)]));

  // Share transfers the account's own holdings contradict (reconstruct.js
  // unitDeltasByDate): a stock plan booking one "Distribution" row per grant
  // for every vest, adding up to many times the shares that ever arrived. The
  // balance history already sets them aside; counted here as money in, they
  // put a year's $1.2M of "contributions" against a $30k account and printed
  // the difference as a loss. Bookkeeping, then, as the balance treats them.
  // `distrusted` holds `${account_id}|${security_id}`.
  for (const r of rows) {
    if (flow.get(r.id) === 'in_kind' && isTransferLeg(r) && distrusted.has(`${r.account_id}|${r.security_id}`)) {
      flow.set(r.id, 'internal_transfer');
    }
  }
  const byAccountDay = new Map();
  for (const r of rows) {
    const k = `${r.account_id}|${r.date}`;
    if (!byAccountDay.has(k)) byAccountDay.set(k, []);
    byAccountDay.get(k).push(r);
  }

  // A paycheck the feed reports both as cash and as the fund purchase is one
  // contribution: the purchase is what the cash bought.
  for (const day of byAccountDay.values()) {
    const cashIn = day.some((r) => (r.type || '').toLowerCase() === 'cash' && flow.get(r.id) === 'contribution');
    if (!cashIn) continue;
    for (const r of day) if ((r.type || '').toLowerCase() === 'buy' && flow.get(r.id) === 'contribution') flow.set(r.id, 'trade');
  }

  // Equal and opposite transfer legs in one account on one day are a move inside
  // it: fund to fund, or source to source. Unpaired, a share transfer is shares
  // arriving or leaving; paired, it is bookkeeping.
  for (const day of byAccountDay.values()) {
    const legs = day.filter((r) => isTransferLeg(r) && ['internal_transfer', 'in_kind'].includes(flow.get(r.id)));
    const used = new Set();
    for (const a of legs) {
      if (used.has(a.id) || !(valueIn(a) > 0)) continue;
      const b = legs.find((o) => !used.has(o.id) && o.id !== a.id && near(valueIn(a), valueIn(o)));
      if (!b) continue;
      used.add(a.id); used.add(b.id);
      flow.set(a.id, 'internal_transfer');
      flow.set(b.id, 'internal_transfer');
    }
  }

  // Money leaving one tax-advantaged account and the same amount arriving in
  // another within days is a conversion or a rollover, whatever the two rows
  // call themselves — a backdoor Roth's second leg often arrives as a plain
  // "contribution", and counting it would spend the IRA limit twice. For the
  // Canadian accounts only legs the feed calls transfers are paired: a TFSA
  // withdrawal put back into another TFSA days later does spend room again.
  const sheltered = (r) => {
    const us = limitKeyFor(r.account_subtype);
    const ca = bucketFor(r.account_subtype, r.account_name);
    return us ? 'us' : ca ? 'ca' : null;
  };
  const candidate = (r) => {
    const kind = sheltered(r);
    if (!kind || !r.is_cash) return false;
    if (kind === 'ca' && !isTransferLeg(r)) return false;
    return ['contribution', 'withdrawal', 'internal_transfer'].includes(flow.get(r.id));
  };
  const ins = rows.filter((r) => candidate(r) && moneyIn({ ...r, flow: flow.get(r.id) }) > 0);
  const outs = rows.filter((r) => candidate(r) && moneyIn({ ...r, flow: flow.get(r.id) }) < 0);
  const taken = new Set();
  for (const a of ins) {
    const amt = moneyIn({ ...a, flow: flow.get(a.id) });
    let best = null;
    for (const b of outs) {
      if (taken.has(b.id) || b.account_id === a.account_id || b.currency !== a.currency) continue;
      const gap = Math.abs(daysBetween(b.date, a.date));
      if (gap > PAIR_DAYS || !near(amt, moneyIn({ ...b, flow: flow.get(b.id) }))) continue;
      if (!best || gap < best.gap) best = { b, gap };
    }
    if (!best) continue;
    taken.add(best.b.id);
    flow.set(a.id, 'rollover_conversion');
    flow.set(best.b.id, 'rollover_conversion');
  }
  return flow;
}

const ROWS_SQL = `
  SELECT it.id, it.account_id, it.security_id, it.date, it.type, it.subtype, it.quantity, it.price,
         it.amount, it.name, it.currency, it.flow,
         (it.security_id IS NULL OR s.type = 'cash' OR s.ticker LIKE 'CUR:%' OR it.security_id LIKE 'CUR:%') AS is_cash,
         a.subtype AS account_subtype, a.name AS account_name
  FROM investment_transactions it
  JOIN accounts a ON a.id = it.account_id
  LEFT JOIN securities s ON s.id = it.security_id`;

// Every (account, security) whose share transfers the holdings contradict, by
// the same test the balance history uses, so the two never disagree about
// whether shares arrived.
function distrustedTransfers(rows) {
  const out = new Set();
  for (const id of new Set(rows.filter((r) => isTransferLeg(r) && r.security_id).map((r) => r.account_id))) {
    const current = currentPositions(id);
    // Only against a position the feed reports: with no holding to compare
    // with (an import with no holdings, shares since moved out) there is no
    // evidence against the log, and a real vest must still count.
    if (!current.size) continue;
    for (const d of unitDeltasByDate(id, current).distrusted) {
      if (current.has(d.security_id)) out.add(`${id}|${d.security_id}`);
    }
  }
  return out;
}

/**
 * Classify every investment row and store the result. Returns how many rows
 * changed.
 *
 * Everything is recomputed on every run rather than only the unclassified rows,
 * because a row's flow can depend on its neighbours: the second leg of a pair
 * arriving in the next sync turns the first from "shares arrived" into
 * bookkeeping, and a deleted leg turns it back. A ledger holds a few thousand of
 * these rows, so a full pass costs milliseconds, and only rows whose flow
 * actually changed are written — a run with nothing new writes nothing.
 */
export function classifyInvestmentFlows() {
  const rows = db.prepare(ROWS_SQL).all();
  const flows = decideFlows(rows, { distrusted: distrustedTransfers(rows) });
  const update = db.prepare('UPDATE investment_transactions SET flow = ? WHERE id = ?');
  let changed = 0;
  db.transaction(() => {
    for (const r of rows) {
      const f = flows.get(r.id);
      if (f !== r.flow) { update.run(f, r.id); changed++; }
    }
  })();
  return changed;
}

/**
 * Classify only if some row has no flow yet. The readers call this, so a row a
 * script or a test inserted directly is never read as "no meaning", and a ledger
 * that is already classified pays for one lookup and nothing else.
 */
export function ensureInvestmentFlows() {
  if (db.prepare('SELECT 1 FROM investment_transactions WHERE flow IS NULL LIMIT 1').get()) classifyInvestmentFlows();
}

/**
 * One account's rows of the given flows, oldest first, each with `moneyIn`
 * (positive in, negative out). `from` and `to` are inclusive ISO dates.
 */
export function flowRows(accountId, { flows = FLOWS, from = null, to = null } = {}) {
  ensureInvestmentFlows();
  return db.prepare(`${ROWS_SQL}
    WHERE it.account_id = ? AND it.flow IN (${flows.map(() => '?').join(',')})
      AND (? IS NULL OR it.date >= ?) AND (? IS NULL OR it.date <= ?)
    ORDER BY it.date, it.id`).all(accountId, ...flows, from, from, to, to)
    .map((r) => ({ ...r, moneyIn: moneyIn(r) }));
}

/**
 * Money that crossed the account's edge, by date, money in positive: what
 * performance and the investments page subtract from a change in value before
 * calling the rest market return.
 *
 * Contributions, withdrawals and shares moved in kind count row by row.
 * Conversions are summed per day first: an in-plan conversion books both legs in
 * the same account on the same day and cancels — nothing crossed the edge —
 * while one arriving from another account doesn't cancel and is money in here
 * (and out there, so a portfolio holding both nets to zero).
 */
function toAccountCurrency(accountId) {
  const acctCurrency = db.prepare('SELECT currency FROM accounts WHERE id = ?').get(accountId)?.currency || null;
  return (r) => {
    if (!r.moneyIn) return 0;
    if (!acctCurrency || !r.currency || r.currency === acctCurrency) return r.moneyIn;
    const fx = rateOn(r.currency, acctCurrency, r.date)?.rate;
    return fx ? r.moneyIn * fx : r.moneyIn;
  };
}

export function incomeFlows(accountId) {
  const convert = toAccountCurrency(accountId);
  return flowRows(accountId, { flows: ['income'] })
    .map((r) => ({ date: r.date, amount: convert(r) }))
    .filter((f) => f.amount !== 0);
}

export function externalFlows(accountId) {
  const toAcctCurrency = toAccountCurrency(accountId);
  const out = [];
  const netted = new Map();
  for (const r of flowRows(accountId, { flows: ['contribution', 'withdrawal', 'in_kind', 'rollover_conversion'] })) {
    const amt = toAcctCurrency(r);
    if (r.flow === 'rollover_conversion') netted.set(r.date, (netted.get(r.date) || 0) + amt);
    else if (amt) out.push({ date: r.date, amount: amt });
  }
  for (const [date, amount] of netted) if (Math.abs(amount) > 0.005) out.push({ date, amount });
  // Dated by when the balance shows it, where the readings say that is later
  // than the day it was booked (posting.js).
  const shifts = postingShifts(accountId, out);
  return out.map((f) => (shifts.has(f.date) ? { ...f, date: shifts.get(f.date) } : f))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}
