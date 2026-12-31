// Phase 2.4, "trends that survive new accounts", and what came with it:
// accounts left out of net worth, card payments matched to the right card,
// debts that can't be projected named instead of dropped, a suggested extra
// payment that doesn't spend existing debt payments twice, and the holdings
// rule. A fresh database in a temp directory, a fixed clock, invented figures;
// no network (the FX rate is cached for "today" before any route runs).
//
//   npm test

import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

process.env.TZ = 'America/Toronto';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-trends-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.FINSTORE_HOSTED = '1';
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

// A fixed clock: nothing below reads the wall clock.
mock.timers.enable({ apis: ['Date'], now: new Date('2026-06-20T16:00:00Z') });

const { default: db, setSetting } = await import('../server/db.js');
const A = await import('../server/analytics.js');
const Series = await import('../server/series.js');
const D = await import('../server/debt.js');
const M = await import('../server/manual.js');
const G = await import('../server/goals.js');
const { applyAllRules } = await import('../server/rules.js');
const { toolByName } = await import('../server/ai-tools.js');
const { foldHoldings } = await import('../server/sync.js');
const express = (await import('express')).default;
const overview = (await import('../server/routes/overview.js')).default;
const ledger = (await import('../server/routes/ledger.js')).default;

const TODAY = '2026-06-20';
assert.equal(A.today(), TODAY);
// /api/overview asks for an FX rate; a rate cached for today means no fetch.
setSetting('fx_date', TODAY);
setSetting('fx_usd_cad', 1.37);

// ---------- the routes, on a local port ----------
const app = express();
app.use(express.json());
app.use(overview);
app.use(ledger);
const server = http.createServer(app).listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}`;
const get = async (p) => (await fetch(base + p)).json();
const patch = async (p, body) => {
  const r = await fetch(base + p, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
test.after(() => server.close());

// ---------- a fixture ----------
const item = db.prepare(`INSERT INTO items (plaid_item_id, access_token, institution_name, is_demo) VALUES ('it1', 'tok', 'Bank', 0)`).run().lastInsertRowid;
const acct = (name, type, subtype, currency = 'USD', balance = 0) => db.prepare(`
  INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current)
  VALUES (?, ?, ?, ?, ?, ?, ?)`).run(item, `pa_${name}`, name, type, subtype, currency, balance).lastInsertRowid;
const snap = db.prepare('INSERT OR REPLACE INTO balance_snapshots (account_id, date, balance) VALUES (?, ?, ?)');
const setBalance = (id, b) => db.prepare('UPDATE accounts SET balance_current = ? WHERE id = ?').run(b, id);

// USD: a chequing account growing 20 a day for 120 days, with a wobble either
// side of the line, and a card holding steady.
const CHK = acct('Everyday Chequing', 'depository', 'checking');
const CARD = acct('Travel Card', 'credit', 'credit card');
const START = A.addDays(TODAY, -120);
for (let d = 0; d <= 120; d++) {
  const date = A.addDays(START, d);
  const v = 10000 + 20 * d + (d % 2 ? 40 : -40);
  snap.run(CHK, date, v);
  if (d % 7 === 0 || d === 120) snap.run(CARD, date, 1000);
  if (d === 120) { setBalance(CHK, v); setBalance(CARD, 1000); }
}

const pace = () => A.trendPerDay(Series.valueSeries('net_worth', 'USD', null, { complete: false }), 90);
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);

/* ------------------------------- pace -------------------------------- */

test('pace is a fit over the window, not two endpoints', () => {
  const t = pace();
  assert.equal(t.spanDays, 90);
  assert.equal(t.from, A.addDays(TODAY, -90));
  near(t.perDay, 20, 0.5, 'the line under the wobble');

  // The last day dips 3,000 (a bad sync, a market day). Two endpoints would
  // read that as 33 a day lost; a fit over 91 days barely moves.
  snap.run(CHK, TODAY, 10000 + 20 * 120 - 40 - 3000);
  const dipped = pace();
  assert.ok(dipped.perDay > 15, `one odd day doesn't set the pace (${dipped.perDay})`);
  snap.run(CHK, TODAY, 10000 + 20 * 120 - 40);
});

test('adding an account mid-window changes net worth but not pace', async () => {
  const goal = G.createGoal({ name: 'Net worth goal', kind: 'net_worth', target: 500000, currency: 'USD' });
  const before = { pace: pace().perDay, proj: await get('/api/networth/projection?currency=USD'), ov: await get('/api/overview'),
    goal: G.goalStatus(goal) };
  assert.equal(before.proj.available, true);
  near(before.proj.perDay, 20, 0.5, 'projection pace');
  assert.equal(before.goal.perDay, before.proj.perDay, 'goals project from the same pace');

  // A savings account linked a month ago, holding steady since…
  const SAV = acct('High Interest Savings', 'depository', 'savings', 'USD', 25000);
  for (let d = 30; d >= 0; d--) snap.run(SAV, A.addDays(TODAY, -d), 25000);
  // …and a property added by hand, valued three weeks ago.
  const condo = M.createManual({ name: 'Condo', kind: 'property', currency: 'USD', value: 300000, asOf: A.addDays(TODAY, -21) });

  const after = { pace: pace().perDay, proj: await get('/api/networth/projection?currency=USD'), ov: await get('/api/overview'),
    goal: G.goalStatus(goal) };
  const usd = (ov) => ov.currencies.find((c) => c.currency === 'USD');
  assert.equal(A.round2(usd(after.ov).net - usd(before.ov).net), 325000, 'net worth moved by what was added');
  assert.equal(A.round2(after.proj.current - before.proj.current), 325000);
  near(after.pace, before.pace, 1e-6, 'the fitted pace');
  assert.equal(after.proj.perDay, before.proj.perDay, 'the projection pace');
  assert.equal(after.proj.trendDays, 90, 'a newly linked account does not cut the window short');
  assert.equal(after.goal.perDay, before.goal.perDay, 'a goal\'s pace');
  assert.equal(after.goal.current - before.goal.current, 325000, 'while its progress does count the new money');

  // The step is on the series, and `joined` says what it is.
  const s = Series.valueSeries('net_worth', 'USD', null, { complete: false });
  const last = s.at(-1);
  const monthAgo = s.find((p) => p.date >= A.addDays(TODAY, -35));
  assert.ok(last.value - monthAgo.value > 325000);
  near((last.value - last.joined) - (monthAgo.value - monthAgo.joined), 20 * 35, 100, 'what activity moved');

  // The AI's history tool tells the two apart too.
  const h = toolByName('net_worth_history').run({ currency: 'USD', from: A.addDays(TODAY, -60) });
  assert.equal(h.added_by_new_accounts, 325000);
  near(h.change_excluding_new_accounts, 20 * 60, 100, 'change from activity');

  // A newly linked card arriving with a balance is not debt growing.
  const debtGoal = G.createGoal({ name: 'Clear the card', kind: 'debt', target: 0, currency: 'USD' });
  const dBefore = G.goalStatus(debtGoal).perDay;
  const CARD2 = acct('Store Card', 'credit', 'credit card', 'USD', 4000);
  for (let d = 10; d >= 0; d--) snap.run(CARD2, A.addDays(TODAY, -d), 4000);
  assert.equal(G.goalStatus(debtGoal).perDay, dBefore);

  M.deleteManual(condo.id);
  for (const id of [SAV, CARD2]) {
    db.prepare('DELETE FROM balance_snapshots WHERE account_id = ?').run(id);
    db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
  }
  G.deleteGoal(goal.id);
  G.deleteGoal(debtGoal.id);
});

/* ------------------------ include_in_net_worth ------------------------ */

test('an account left out of net worth is out of every total', async () => {
  const JOINT = acct('Joint Account', 'depository', 'checking', 'USD', 7000);
  for (let d = 120; d >= 0; d -= 5) snap.run(JOINT, A.addDays(TODAY, -d), 7000 + d);
  const OTHER_CARD = acct('Parent Card', 'credit', 'credit card', 'USD', 900);
  snap.run(OTHER_CARD, A.addDays(TODAY, -120), 900);
  snap.run(OTHER_CARD, TODAY, 900);
  const cashGoal = G.createGoal({ name: 'Cash goal', kind: 'cash', target: 100000, currency: 'USD' });
  const pinned = G.createGoal({ name: 'That one account', kind: 'account', target: 10000, currency: 'USD', account_id: JOINT });

  const take = async () => {
    const ov = (await get('/api/overview')).currencies.find((c) => c.currency === 'USD');
    const hist = (await get('/api/networth/history')).USD.net.at(-1);
    const proj = await get('/api/networth/projection?currency=USD');
    const bal = toolByName('balances').run({}).currencies.find((c) => c.currency === 'USD');
    const hTool = toolByName('net_worth_history').run({ currency: 'USD', measure: 'cash', from: A.addDays(TODAY, -30) });
    return {
      ov, hist, proj, bal, hTool,
      nw: A.currentValue('net_worth', 'USD'), cash: A.currentValue('cash', 'USD'), debt: A.currentValue('debt', 'USD'),
      goal: G.goalStatus(cashGoal), pinned: G.goalStatus(pinned),
      debts: D.debtAccounts('USD').map((a) => a.name),
    };
  };
  const inc = await take();
  for (const [id, on] of [[JOINT, false], [OTHER_CARD, false]]) {
    const r = await patch(`/api/accounts/${id}`, { include_in_net_worth: on });
    assert.equal(r.status, 200);
    assert.equal(r.body.include_in_net_worth, 0);
  }
  const out = await take();

  const drop = 7000 - 900;
  assert.equal(A.round2(inc.nw - out.nw), drop);
  assert.equal(A.round2(inc.cash - out.cash), 7000);
  assert.equal(A.round2(inc.debt - out.debt), 900);
  assert.equal(A.round2(inc.ov.net - out.ov.net), drop, 'overview');
  assert.equal(A.round2(inc.ov.cash - out.ov.cash), 7000, 'overview cash');
  assert.equal(out.ov.left_out, 2, 'the overview says how many are left out');
  assert.equal(A.round2(inc.hist.net - out.hist.net), drop, 'net-worth history');
  assert.equal(A.round2(inc.proj.current - out.proj.current), drop, 'projection');
  assert.equal(A.round2(inc.bal.net_worth - out.bal.net_worth), drop, 'AI balances tool');
  assert.equal(A.round2(inc.bal.cash - out.bal.cash), 7000);
  assert.equal(A.round2(inc.bal.debts_owed - out.bal.debts_owed), 900);
  assert.equal(A.round2(inc.hTool.end.value - out.hTool.end.value), 7000, 'AI history tool');
  assert.equal(A.round2(inc.goal.current - out.goal.current), 7000, 'a cash goal');
  assert.equal(out.pinned.current, inc.pinned.current, 'a goal pinned to the account still reads it');
  assert.ok(inc.debts.includes('Parent Card') && !out.debts.includes('Parent Card'), 'the debt plan');
  // Its whole history goes, so leaving it out draws no step.
  const hist = (await get('/api/networth/history')).USD.net;
  const incHist = inc.hist;
  assert.ok(hist.every((p) => p.net < incHist.net), 'no point still carries it');

  // Strictly true or false.
  for (const bad of ['false', 0, 1, null, 'no']) {
    const r = await patch(`/api/accounts/${JOINT}`, { include_in_net_worth: bad });
    assert.equal(r.status, 400, `rejects ${JSON.stringify(bad)}`);
  }
  assert.equal((await patch('/api/accounts/999999', { include_in_net_worth: true })).status, 404);
  const back = await patch(`/api/accounts/${JOINT}`, { include_in_net_worth: true });
  assert.equal(back.body.include_in_net_worth, 1);
  assert.equal(A.currentValue('cash', 'USD'), inc.cash, 'and it comes back');

  G.deleteGoal(cashGoal.id);
  G.deleteGoal(pinned.id);
  for (const id of [JOINT, OTHER_CARD]) {
    db.prepare('DELETE FROM balance_snapshots WHERE account_id = ?').run(id);
    db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
  }
});

/* -------------------------------- debt -------------------------------- */

// CAD, so none of it touches the USD figures above. Two cards whose names share
// a word — any payment mentioning "rewards" names both — a loan whose feed
// shows nothing, and six months of the same month: pay, groceries, a card
// carrying a balance and being paid down, a second card being paid down, and
// a loan payment.
const CCHK = acct('Main Chequing', 'depository', 'checking', 'CAD', 8000);
const VISA = acct('Rewards Visa', 'credit', 'credit card', 'CAD', 3200);
const MC = acct('Rewards Mastercard', 'credit', 'credit card', 'CAD', 1800);
const LOAN = acct('Auto Loan', 'loan', 'auto', 'CAD', 14000);
db.prepare('UPDATE accounts SET apr = 21.99, minimum_payment = 90 WHERE id = ?').run(VISA);
db.prepare('UPDATE accounts SET apr = 6.5, minimum_payment = 350 WHERE id = ?').run(LOAN);
// The Mastercard has no rate.

let n = 0;
const tx = (account, date, name, amount, category, detail = null) => {
  const id = `c${++n}`;
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, category_detail, pending)
    VALUES (?, ?, ?, ?, ?, ?, 'CAD', ?, ?, 0)`).run(id, account, date, name, name, amount, category, detail);
  return id;
};
const MONTHS = ['2026-01', '2026-02', '2026-03', '2026-04', '2026-05'];
for (const m of MONTHS) {
  tx(CCHK, `${m}-01`, 'EMPLOYER PAYROLL DEP 4417', -5000, 'INCOME', 'INCOME_WAGES');
  tx(CCHK, `${m}-03`, 'GROCERY MARKET 0031', 2000, 'FOOD_AND_DRINK', 'FOOD_AND_DRINK_GROCERIES');
  tx(VISA, `${m}-05`, 'HARDWARE STORE 12', 200, 'GENERAL_MERCHANDISE');
  // Both payments say "rewards card": by name, either could be either card.
  tx(CCHK, `${m}-10`, 'REWARDS CARD PAYMENT REF 8812', 600, 'LOAN_PAYMENTS', 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT');
  tx(VISA, `${m}-11`, 'PAYMENT THANK YOU', -600, 'LOAN_PAYMENTS', 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT');
  tx(CCHK, `${m}-15`, 'REWARDS CARD PAYMENT REF 9921', 150, 'LOAN_PAYMENTS', 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT');
  tx(MC, `${m}-16`, 'PAYMENT THANK YOU', -150, 'LOAN_PAYMENTS', 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT');
  // The loan's feed shows nothing; only the chequing side, by name.
  tx(CCHK, `${m}-20`, 'AUTO LOAN PMT 3310', 350, 'LOAN_PAYMENTS', 'LOAN_PAYMENTS_CAR_PAYMENT');
}
applyAllRules(); // classifies and pairs

test('card payments are matched to the right card through their pairs', () => {
  const paired = db.prepare(`SELECT COUNT(*) AS n FROM transactions WHERE currency = 'CAD' AND kind = 'card_payment' AND pair_id IS NOT NULL`).get().n;
  assert.equal(paired, MONTHS.length * 4, 'every card payment has both legs');
  const byName = Object.fromEntries(D.debtAccounts('CAD').map((a) => [a.name, a]));
  // By name, both cards would have matched all ten payments (median 375).
  assert.equal(byName['Rewards Visa'].observedPayment, 600);
  assert.equal(byName['Rewards Mastercard'].observedPayment, 150);
  // Name matching remains for a debt whose feed shows no payments.
  assert.equal(byName['Auto Loan'].observedPayment, 350);
  // The loan payment is spending (Phase 1), so it never pairs or doubles.
  assert.equal(db.prepare(`SELECT kind FROM transactions WHERE name LIKE 'AUTO LOAN PMT%' LIMIT 1`).get().kind, 'spend');
});

test('a debt with no rate is named, not dropped from the payoff date', () => {
  const plan = D.debtPlan({ currency: 'CAD', extra: 200 });
  assert.equal(plan.available, true);
  assert.equal(plan.total, 3200 + 1800 + 14000);
  assert.deepEqual(plan.leftOut, [{ id: MC, name: 'Rewards Mastercard', balance: 1800, reason: 'no-rate' }]);
  assert.equal(plan.totalPlanned, 3200 + 14000, 'the dates cover the rest');
  for (const k of ['minimums', 'avalanche', 'snowball']) {
    assert.deepEqual(plan.runs[k].excludes, ['Rewards Mastercard'], `${k} says what it leaves out`);
    assert.ok(!plan.runs[k].accounts.some((a) => a.id === MC));
  }
  assert.ok(plan.runs.avalanche.freeOn, 'the rest still gets a date');
});

test('the suggested extra payment does not count existing debt payments as spare', () => {
  // Each month: 5,000 in; 2,000 groceries, 200 on the Visa and the 350 loan
  // payment counted as spending: 2,450 left. But 600 a month goes to a Visa
  // charged 200 (400 of paying down) and 150 to the Mastercard: 550 a month
  // is already spoken for. The loan payment is spending and is not taken out
  // twice.
  const s = D.suggestedExtra('CAD');
  assert.equal(s.debtPayments, 550);
  assert.equal(s.observed, 2450 - 550);
  assert.equal(s.amount, 950);
});

/* ------------------------------ holdings ------------------------------ */

const row = (o) => ({ security_id: 'SEC', iso_currency_code: 'USD', cost_basis: null, vested_quantity: null, vested_value: null, ...o });

test('holdings: vested and unvested are stored explicitly', () => {
  // One row, partly vested.
  const [p] = foldHoldings([row({ quantity: 100, institution_value: 1000, vested_quantity: 60, vested_value: 600 })]);
  assert.deepEqual([p.quantity, p.value, p.unvested_quantity, p.unvested_value], [60, 600, 40, 400]);
  // Vesting reported, all vested: unvested is a known zero, not unknown.
  const [all] = foldHoldings([row({ quantity: 10, institution_value: 100, vested_quantity: 10, vested_value: 100 })]);
  assert.equal(all.unvested_quantity, 0);
  // No vesting reported: everything owned, unvested unknown.
  const [plain] = foldHoldings([row({ quantity: 5, institution_value: 50 })]);
  assert.deepEqual([plain.quantity, plain.value, plain.unvested_quantity], [5, 50, null]);
});

test('holdings: a running-total row is recognised; a bigger lot is not mistaken for one', () => {
  const vested = row({ quantity: 60, institution_value: 600, vested_quantity: 60, vested_value: 600 });
  const unvested = row({ quantity: 40, institution_value: 400, vested_quantity: 0, vested_value: 0 });
  // The three-row shape: vested, unvested, and a total that includes units
  // long since sold.
  const total = row({ quantity: 150, institution_value: 1500, vested_quantity: 110, vested_value: 1100 });
  const [three] = foldHoldings([vested, unvested, total]);
  assert.deepEqual([three.quantity, three.value, three.unvested_quantity, three.unvested_value], [60, 600, 40, 400]);
  // An exact total is dropped too.
  const [exact] = foldHoldings([vested, unvested, row({ quantity: 100, institution_value: 1000, vested_quantity: 60, vested_value: 600 })]);
  assert.equal(exact.quantity, 60);

  // Two real lots of different sizes. The old rule dropped any row holding at
  // least as much as its siblings, so the 100-unit lot vanished.
  const lots = [row({ quantity: 100, institution_value: 1000 }), row({ quantity: 10, institution_value: 100 })];
  assert.equal(foldHoldings(lots)[0].quantity, 110);
  // Twin lots survive.
  assert.equal(foldHoldings([row({ quantity: 10, institution_value: 100 }), row({ quantity: 10, institution_value: 100 })])[0].quantity, 20);

  // Two rows where one is a superset: only the account's balance can tell a
  // total from a lot, and it decides.
  const pair = [vested, row({ quantity: 90, institution_value: 900, vested_quantity: 90, vested_value: 900 })];
  assert.equal(foldHoldings(pair, { balance: 600 })[0].quantity, 60, 'the balance says the 90 was a total');
  assert.equal(foldHoldings(pair, { balance: 1500 })[0].quantity, 150, 'the balance says both are held');
  assert.equal(foldHoldings(pair)[0].quantity, 150, 'no balance: two rows are two lots');
  // And a three-row shape the balance contradicts keeps everything.
  assert.equal(foldHoldings([row({ quantity: 50, institution_value: 500 }), row({ quantity: 20, institution_value: 200 }),
    row({ quantity: 10, institution_value: 100 })], { balance: 800 })[0].quantity, 80);
});
