// Regression tests for the payoff projection.
//
// Same setup as the other suites — a freshly seeded demo database in a temp
// directory, no network, no Plaid keys, and the real ledger in data/ is never
// opened. The simulator itself needs no fixture at all: it takes plain account
// objects, so most of what's below is arithmetic with a known answer. The two
// tests that need a ledger build what they need through the same module APIs the
// UI uses and take it back out again.
//
//   npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-test-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';

const { seedDemo } = await import('../server/demo.js');
const A = await import('../server/analytics.js');
const D = await import('../server/debt.js');
const M = await import('../server/manual.js');
const db = (await import('../server/db.js')).default;

seedDemo();

process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const debt = (id, balance, apr, minimum) => ({ id, name: id, balance, apr, minimum });

// The invariant behind every cascade: a lender takes what it is owed and not a
// cent more, however much money is pushed at it.
const neverOverpaid = (run, accounts) => {
  for (const line of run.accounts) {
    const opening = accounts.find((a) => a.id === line.id).balance;
    assert.ok(line.paid <= opening + line.interest + 0.005,
      `${line.id} was paid ${line.paid} against ${opening} + ${line.interest} of interest`);
  }
};

/* ---------------------------- the cascade -------------------------------- */

test('money left over when a debt clears goes to the next debt, not nowhere', () => {
  // Three cards, highest rate first, C$600 a month on top of the minimums. The
  // month the first card clears it cannot absorb the whole payment, and the part
  // it cannot absorb is still in the person's hand: dropping it put the payoff a
  // month late and the interest $35 high.
  const cards = [debt('a', 1200, 24.99, 30), debt('b', 4800, 19.99, 120), debt('c', 9500, 15.99, 240)];
  const run = D.simulate(cards, { extra: 600, strategy: 'avalanche' });

  assert.equal(run.months, 18);
  assert.equal(run.totalInterest, 2130.27);
  assert.equal(run.never, false);
  neverOverpaid(run, cards);

  // Every dollar asked for lands somewhere: the payments add up to what was owed
  // plus the interest charged along the way.
  const paid = A.round2(run.accounts.reduce((s, x) => s + x.paid, 0));
  const owed = A.round2(cards.reduce((s, x) => s + x.balance, 0) + run.totalInterest);
  assert.equal(paid, owed);
});

test('one month can finish several debts, and the surplus reaches the last of them', () => {
  const small = [debt('x', 100, 22, 25), debt('y', 200, 18, 25), debt('z', 300, 12, 25)];
  const run = D.simulate(small, { extra: 1000, strategy: 'avalanche' });

  assert.equal(run.months, 1);
  assert.deepEqual(run.accounts.map((a) => a.clearedMonth), [1, 1, 1],
    'a surplus has to travel past two cleared debts to reach the third');
  neverOverpaid(run, small);
});

test('the do-nothing baseline keeps a freed minimum, but an extra still travels', () => {
  // Smallest first, so the tiny debt is paid before the large one and the
  // question of what happens to the rest of its minimum is live in month one.
  const both = [debt('tiny', 10, 0, 100), debt('big', 5000, 10, 100)];
  const month1 = (opts) => D.simulate(both, { strategy: 'snowball', ...opts }).timeline[0].balance;

  // 5000 + 41.67 of interest, less the 100 minimum: the 90 the tiny debt did not
  // need is money the baseline says goes back to ordinary spending.
  assert.equal(month1({ extra: 0, roll: false }), 4941.67);
  // Rolling, that 90 joins the next debt in line the same month it is freed.
  assert.equal(month1({ extra: 0, roll: true }), 4851.67);
  // An extra is not a freed minimum — it is money assigned to the debt, so it
  // travels even when nothing is being rolled.
  assert.equal(month1({ extra: 90, roll: false }), 4851.67);
});

test('a debt with no rate and a zero-rate debt are not the same thing to the projection', () => {
  const zero = D.simulate([debt('interest-free', 1200, 0, 100)], { extra: 0 });
  assert.equal(zero.months, 12);
  assert.equal(zero.totalInterest, 0);
  // A debt with no rate at all cannot be projected, and is left out rather than
  // guessed at.
  assert.equal(D.simulate([{ id: 'n', name: 'n', balance: 900, apr: null, minimum: 50 }], {}), null);
});

/* ------------------------- runs that never finish ------------------------ */

test('a schedule that never clears reports no payoff date and no interest total', () => {
  // A minimum below the monthly interest: the balance grows every month, and the
  // stall is caught long before the 40-year cap.
  const stalled = D.simulate([debt('card', 9000, 26.99, 120)], { extra: 0 });
  assert.equal(stalled.never, true);
  assert.equal(stalled.months, null);
  assert.equal(stalled.totalInterest, null);

  // And a run still going at the cap: 400,000 at 3% against 1,100 a month falls
  // every single month and still takes eighty years. Truncating it at forty and
  // reporting the months and the interest it reached by then would put a finite
  // figure on a payoff that does not arrive.
  const capped = D.simulate([debt('mortgage', 400000, 3, 1100)], { extra: 0 });
  assert.equal(capped.never, true);
  assert.equal(capped.months, null);
  assert.equal(capped.totalInterest, null);
  assert.equal(capped.timeline.length, 12 * 40, 'the cap is where it stopped, not where it finished');
  assert.ok(capped.timeline.at(-1).balance < capped.timeline[0].balance, 'this one really was falling');

  // The cap is not an off-by-one: a run that finishes on its last allowed month
  // is a run that finishes.
  const justInside = D.simulate([debt('slow', 1200, 0, 2.5)], { extra: 0 });
  assert.equal(justInside.months, 12 * 40);
  assert.equal(justInside.never, false);
});

test('no saving is quoted against a baseline that never finishes', (t) => {
  const card = M.createManual({
    name: 'Test store card', kind: 'credit', currency: 'CAD', value: 9000, apr: 26.99, minimum_payment: 120,
  });
  t.after(() => M.deleteManual(card.id));

  const plan = D.debtPlan({ currency: 'CAD', extra: 400 });
  assert.equal(plan.runs.minimums.never, true);
  assert.equal(plan.runs.minimums.months, null);
  assert.equal(plan.runs.avalanche.never, false);
  assert.ok(plan.runs.avalanche.months > 0);

  // There is no baseline total to subtract from, so there is no saving — the
  // page says the more useful thing instead, which is that one of these gets
  // there and the other does not.
  assert.equal(plan.extraSaves, undefined);
  // Two runs that both finish can still be compared with each other.
  assert.ok(plan.orderCosts, 'the two orderings both clear, so their difference is real');
  assert.equal(plan.orderCosts.months, 0);

  // What is owed covers every debt; what it costs covers only the ones with a
  // rate, and the page has to be able to say which is which.
  assert.equal(plan.totalRated, 9000);
  assert.ok(plan.total > plan.totalRated);
  assert.deepEqual(plan.missingRate.map((m) => m.name).sort(),
    ['RBC ION+ Visa', 'RBC Student Line of Credit']);
});

/* --------------------------- the suggestion ------------------------------ */

test('the surplus behind a suggestion is reported, not left to be reconstructed', () => {
  const s = D.suggestedExtra('USD');
  assert.ok(s, 'the demo has six months of surplus to read');
  assert.ok(s.observed > 0);
  assert.equal(s.amount, Math.round((s.observed / 2) / 25) * 25, 'the suggestion is half the surplus, rounded');
  // Doubling the suggestion back is what the page used to do, and rounding is
  // not invertible: the two figures have to travel together.
  assert.ok(s.amount > 0);
});

test('a surplus too small to halve suggests nothing rather than inventing 25', (t) => {
  // A currency of its own, so the months are exactly what this test says they
  // are: six whole months of pay with almost all of it spent.
  const acct = db.prepare(`SELECT id FROM accounts WHERE type = 'depository' LIMIT 1`).get().id;
  const months = A.lastWholeMonths(6);
  const put = (spend) => {
    db.prepare(`DELETE FROM transactions WHERE id LIKE 't-eur-%'`).run();
    months.forEach((m, i) => {
      db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, category_detail, pending)
        VALUES (?, ?, ?, 'Pay', 'Pay', -3000, 'EUR', 'INCOME', 'INCOME_WAGES', 0)`).run(`t-eur-in-${i}`, acct, `${m}-02`);
      db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, pending)
        VALUES (?, ?, ?, 'Rent', 'Rent', ?, 'EUR', 'RENT_AND_UTILITIES', 0)`).run(`t-eur-out-${i}`, acct, `${m}-08`, spend);
    });
  };
  t.after(() => db.prepare(`DELETE FROM transactions WHERE id LIKE 't-eur-%'`).run());

  put(2994);
  assert.equal(D.suggestedExtra('EUR'), null, 'six dollars spare is not twenty-five dollars a month');

  put(2400);
  assert.deepEqual(D.suggestedExtra('EUR'), { amount: 300, observed: 600 });

  put(3200);
  assert.equal(D.suggestedExtra('EUR'), null, 'a deficit is not a surplus');
});
