// Regression tests for the analysis layer.
//
// These run against a freshly seeded demo database in a temp directory — the
// demo seed is deliberately full of things worth detecting (a subscription that
// raises its price, one that stops, a quarterly flight, biweekly pay, monthly
// contributions), which makes it a fixture as well as a showcase.
//
//   npm test
//
// No network, no Plaid keys, and the real ledger in data/ is never opened.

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
const Series = await import('../server/series.js');
const R = await import('../server/recurring.js');
const B = await import('../server/budgets.js');
const F = await import('../server/forecast.js');
const G = await import('../server/goals.js');
const Ret = await import('../server/retirement.js');
const I = await import('../server/insights.js');
const Rev = await import('../server/review.js');
const E = await import('../server/export.js');
const Rules_ = await import('../server/rules.js');
const db = (await import('../server/db.js')).default;

seedDemo();

process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const byName = (streams, name) => streams.find((s) => s.merchant.toLowerCase().includes(name.toLowerCase()));

test('merchant keys survive per-charge junk', () => {
  assert.equal(R.merchantKey('ACME LLC PAYROLL PPD ID: X123456789'), 'acme llc payroll');
  // A payment to a person keeps the app and the person, so two people stay two.
  assert.equal(R.merchantKey('Zelle payment to jane JPM99cgygdvq'), 'zelle jane');
  assert.notEqual(R.merchantKey('INTERAC E-TRANSFER TO JANE DOE'), R.merchantKey('INTERAC E-TRANSFER TO JOHN ROE'));
  assert.equal(R.merchantKey('INTERAC E-TRANSFER TO JANE DOE'), 'interac jane doe');
  // Same merchant, different store number → same group, or nothing ever recurs.
  assert.equal(R.merchantKey('STARBUCKS #4021'), R.merchantKey('STARBUCKS #7781'));
});

test('display names drop machine junk but leave readable names alone', () => {
  assert.equal(R.prettyName('Netflix', 'netflix'), 'Netflix');
  assert.equal(R.prettyName('ACME LLC PAYROLL PPD ID: X123456789', 'acme llc payroll'), 'Acme LLC Payroll');
});

test('recurring detection finds the streams the demo plants', () => {
  const spend = R.detectStreams({ scope: 'spend' });
  const netflix = byName(spend, 'netflix');
  assert.ok(netflix, 'Netflix should be detected');
  assert.equal(netflix.cadence, 'monthly');
  assert.equal(netflix.status, 'active');
  // Seeded to rise from 15.49 to 17.99 three months ago.
  assert.ok(netflix.priceChange, 'the price rise should be caught');
  assert.ok(netflix.priceChange.pct > 10);

  const flights = byName(spend, 'air canada');
  assert.equal(flights?.cadence, 'quarterly', 'a quarterly charge is still a schedule');

  const stopped = byName(spend, 'nyt');
  assert.equal(stopped?.status, 'ended', 'a subscription that stopped should read as ended');
  assert.equal(stopped?.nextDate, null, 'an ended stream must not schedule a next charge');
});

test('cash scope answers the other question: what leaves the chequing account', () => {
  const cash = R.detectStreams({ scope: 'cash' });
  assert.ok(byName(cash, 'payroll'), 'pay should appear in the cash view');
  // The card autopay is variable by nature — judged on rhythm, not on amount.
  const autopay = byName(cash, 'chase card');
  assert.ok(autopay, 'a variable card payment must still be detected');
  assert.equal(autopay.variable, true);
  // ...and must NOT appear as spending, where the purchases behind it already count.
  assert.equal(byName(R.detectStreams({ scope: 'spend' }), 'chase card'), undefined);
});

test('upcoming bills are dated, ordered and never in the past', () => {
  const today = A.today();
  const up = R.upcoming({ within: 40 });
  assert.ok(up.length > 0);
  assert.deepEqual([...up].sort((a, b) => (a.date < b.date ? -1 : 1)).map((e) => e.date), up.map((e) => e.date));
  assert.ok(up.every((e) => e.date >= today), 'a bill in the past is not upcoming');
});

test('budget status reports pace, projection and unbudgeted spending', () => {
  const sugg = B.suggestions('USD');
  assert.ok(sugg.length >= 3, 'the demo has enough history to suggest budgets');
  assert.ok(sugg.every((s) => s.suggested >= s.median), 'a suggestion should not undercut the median it came from');

  for (const s of sugg.slice(0, 3)) B.setBudget(s.category, 'USD', s.suggested);
  const st = B.budgetStatus({ currency: 'USD' });
  assert.equal(st.hasBudgets, true);
  const budgeted = st.categories.filter((c) => c.budget != null);
  assert.equal(budgeted.length, 3);
  assert.ok(st.totals.spent <= st.totals.projected + 0.01, 'a projection can never be less than what is already spent');
  assert.equal(
    Math.round((st.totals.spent + st.totals.unbudgetedSpent) * 100),
    Math.round(st.totals.allSpent * 100),
    'budgeted + unbudgeted must account for every dollar spent',
  );

  // Clearing an amount removes the budget rather than setting it to zero.
  B.setBudget(budgeted[0].category, 'USD', null);
  assert.equal(B.budgetStatus({ currency: 'USD' }).categories.filter((c) => c.budget != null).length, 2);
});

test('a past month reports what happened, not a projection', () => {
  const prev = A.shiftMonth(A.monthOf(A.today()), -1);
  const st = B.budgetStatus({ currency: 'USD', month: prev });
  assert.equal(st.isCurrent, false);
  assert.equal(st.dayOfMonth, st.daysInMonth);
  for (const c of st.categories) assert.equal(c.projected, c.spent);
});

test('cash forecast joins actuals to projection and never repeats one-off transfers', () => {
  const f = F.cashForecast({ currency: 'USD', days: 45 });
  assert.equal(f.available, true);
  const joint = f.series.filter((p) => p.actual != null && p.projected != null);
  assert.equal(joint.length, 1, 'exactly one point should carry both, so the lines touch');
  assert.equal(joint[0].date, f.asOf);
  assert.equal(f.series.filter((p) => p.projected != null).length, f.days + 1);
  assert.ok(f.low.balance <= f.startBalance || f.drift.perDay > 0);
  assert.ok(Array.isArray(f.drift.excluded));
});

test('goals measure progress in the direction they travel', () => {
  const up = G.createGoal({ name: 'Test cash', kind: 'cash', target: 999999, currency: 'USD' });
  const upStatus = G.goalStatus(up);
  assert.ok(upStatus.pct > 0 && upStatus.pct < 100);
  assert.equal(upStatus.reached, false);
  assert.equal(upStatus.remaining, A.round2(999999 - upStatus.current));

  const down = G.createGoal({ name: 'Test payoff', kind: 'debt', target: 0, currency: 'USD' });
  const downStatus = G.goalStatus(down);
  assert.equal(downStatus.direction, 'down');
  assert.equal(downStatus.start, downStatus.current, 'a payoff goal starts where the debt is today');
  assert.equal(downStatus.pct, 0, 'and therefore starts at zero progress');

  const done = G.createGoal({ name: 'Already there', kind: 'cash', target: 1, currency: 'USD' });
  assert.equal(G.goalStatus(done).reached, true);

  assert.throws(() => G.createGoal({ name: 'No target', kind: 'cash', target: 0, currency: 'USD' }));
  assert.throws(() => G.createGoal({ name: '', kind: 'cash', target: 5, currency: 'USD' }));
  for (const g of G.listGoals()) G.deleteGoal(g.id);
});

test('contribution room counts contributions and respects manual adjustments', () => {
  const before = Ret.contributionStatus();
  assert.ok(before.tracked >= 2, 'the demo has a Roth and an HSA');
  const ira = before.buckets.find((b) => b.key === 'ira');
  assert.ok(ira.total > 0, 'seeded monthly contributions should be counted');
  assert.ok(ira.pct > 0 && ira.pct <= 100);

  const acct = ira.accounts[0];
  Ret.saveConfig({ adjustments: { [acct.accountId]: 1000 } });
  const after = Ret.contributionStatus();
  const acctAfter = after.buckets.find((b) => b.key === 'ira').accounts[0];
  assert.equal(acctAfter.total, A.round2(acct.contributed + 1000));
  Ret.saveConfig({ adjustments: { [acct.accountId]: 0 } });
});

test('a lump-sum contribution is not extrapolated into a year of deposits', () => {
  // One contribution on one date can't imply a rate — projecting it would quote
  // an IRA at several times its limit.
  const acct = db.prepare(`SELECT id FROM accounts WHERE subtype = 'roth'`).get();
  // Borrow the account, then put its seeded history back — later tests read it.
  const saved = db.prepare('SELECT * FROM investment_transactions WHERE account_id = ?').all(acct.id);
  db.prepare(`DELETE FROM investment_transactions WHERE account_id = ?`).run(acct.id);
  db.prepare(`INSERT INTO investment_transactions (id, account_id, date, type, subtype, amount, currency)
    VALUES ('lump', ?, ?, 'cash', 'contribution', -7000, 'USD')`).run(acct.id, `${new Date().getFullYear()}-01-15`);
  const st = Ret.contributionStatus();
  const row = st.accounts.find((a) => a.accountId === acct.id);
  assert.equal(row.periodic, false);
  assert.equal(row.projected, row.total, 'a single deposit projects to itself');

  db.prepare(`DELETE FROM investment_transactions WHERE account_id = ?`).run(acct.id);
  const restore = db.prepare(`INSERT INTO investment_transactions
    (id, account_id, security_id, date, type, subtype, quantity, price, amount, fees, name, currency)
    VALUES (@id, @account_id, @security_id, @date, @type, @subtype, @quantity, @price, @amount, @fees, @name, @currency)`);
  for (const r of saved) restore.run(r);
});

test('insights are well formed, uniquely identified and never thrown by one bad generator', () => {
  const { insights, counts } = I.generateInsights({});
  assert.ok(insights.length > 0);
  const ids = new Set(insights.map((i) => i.id));
  assert.equal(ids.size, insights.length, 'ids must be unique — React keys and dismissal depend on it');
  for (const i of insights) {
    assert.ok(i.title && i.detail, `insight ${i.id} needs both a headline and an explanation`);
    assert.ok(['alert', 'watch', 'good', 'info'].includes(i.severity));
    assert.ok(i.currency, 'every insight is denominated in one currency');
    assert.doesNotMatch(i.detail, /\d{4}-\d{2}-\d{2}/, `insight ${i.id} leaks an ISO date into prose`);
    assert.doesNotMatch(i.title, /NaN|undefined|Infinity/);
    assert.doesNotMatch(i.detail, /NaN|undefined|Infinity/);
  }
  assert.equal(counts.alert + counts.watch + counts.good + counts.info, insights.length);

  // Dismissal hides one finding and restoring brings it back.
  const first = insights[0].id;
  I.dismissInsight(first);
  assert.ok(!I.generateInsights({}).insights.some((i) => i.id === first));
  I.undismissAll();
  assert.ok(I.generateInsights({}).insights.some((i) => i.id === first));
});

test('the month review adds up and folds its long tail', () => {
  const r = Rev.monthReview({ currency: 'USD' });
  assert.equal(r.saved, A.round2(r.income - r.spend));
  assert.ok(r.categories.length <= 5, 'five colours, five slices');
  const sum = r.categories.reduce((s, c) => s + c.total, 0);
  assert.equal(Math.round(sum), Math.round(r.spend), 'the split must account for the whole month');
});

test('a total is only built once every account has history', () => {
  // Two accounts, one starting a month later: the total must begin where the
  // later one does, or its opening balance reads as a windfall.
  const ids = db.prepare('SELECT id FROM accounts LIMIT 2').all().map((a) => a.id);
  const series = Series.carryForwardSeries(ids);
  const firsts = ids.map((id) => db.prepare('SELECT MIN(date) AS d FROM balance_snapshots WHERE account_id = ?').get(id).d);
  assert.equal(series[0].date, firsts.sort().pop());
});

test('CSV export quotes what has to be quoted', () => {
  const csv = E.toCsv([{ a: 'plain', b: 'has,comma', c: 'has"quote', d: 'line\nbreak', e: null }]);
  const [header, row] = csv.trim().split('\n').slice(0, 2);
  assert.equal(header, 'a,b,c,d,e');
  assert.match(row, /"has,comma"/);
  assert.match(row, /"has""quote"/);
  assert.ok(E.exportable.includes('transactions'));
  assert.ok(E.exportTable('transactions').length > 0);
  // A backup must not carry credentials.
  assert.equal(JSON.stringify(E.exportAll()).includes('access_token'), false);
});

test('primary currency follows the money, not a hard-coded default', () => {
  assert.ok(['USD', 'CAD'].includes(A.primaryCurrency()));
  assert.deepEqual(A.activeCurrencies().sort(), ['CAD', 'USD']);
});

test('a merchant rule recategorises every charge and gives them all back', () => {
  const Rules = Rules_;
  const before = db.prepare(`SELECT id, category FROM transactions WHERE merchant = 'Starbucks'`).all();
  assert.ok(before.length > 3, 'the demo has plenty of coffee');
  const original = before[0].category;

  const { rule, updated } = Rules.addRule({
    match_type: 'merchant', pattern: R.merchantKey('Starbucks'), label: 'Starbucks', category: 'PERSONAL_CARE',
  });
  assert.equal(updated, before.length, 'every matching charge should move');
  const after = db.prepare(`SELECT category, category_original, category_source FROM transactions WHERE merchant = 'Starbucks'`).all();
  assert.ok(after.every((t) => t.category === 'PERSONAL_CARE'));
  assert.ok(after.every((t) => t.category_original === original), "the bank's own answer is kept");
  assert.ok(after.every((t) => t.category_source === 'rule'));

  // Re-running must not stack or drift.
  Rules.applyAllRules();
  assert.ok(db.prepare(`SELECT category_original FROM transactions WHERE merchant = 'Starbucks'`).all()
    .every((t) => t.category_original === original), 'reapplying a rule must not overwrite the original');

  Rules.deleteRule(rule.id);
  const reverted = db.prepare(`SELECT category, category_original, category_source FROM transactions WHERE merchant = 'Starbucks'`).all();
  assert.ok(reverted.every((t) => t.category === original), 'removing a rule restores what the bank said');
  assert.ok(reverted.every((t) => t.category_original === null && t.category_source === null));
});

test('a transaction rule moves exactly one row', () => {
  const Rules = Rules_;
  const t = db.prepare(`SELECT id, category FROM transactions WHERE merchant = 'Uber' LIMIT 1`).get();
  const { rule, updated } = Rules.addRule({ match_type: 'transaction', pattern: t.id, label: 'Uber', category: 'TRAVEL' });
  assert.equal(updated, 1);
  assert.equal(db.prepare('SELECT category FROM transactions WHERE id = ?').get(t.id).category, 'TRAVEL');
  assert.ok(db.prepare(`SELECT COUNT(*) AS n FROM transactions WHERE merchant = 'Uber' AND category = 'TRAVEL'`).get().n === 1);
  Rules.deleteRule(rule.id);
  assert.equal(db.prepare('SELECT category FROM transactions WHERE id = ?').get(t.id).category, t.category);
});

test('refunds net against the category they came from', () => {
  const cat = 'GENERAL_MERCHANDISE';
  const month = A.monthOf(A.today());
  const total = () => db.prepare(
    `SELECT COALESCE(SUM(amount), 0) AS t FROM transactions
     WHERE ${A.SPEND_FILTER} AND category = ? AND substr(date, 1, 7) = ?`).get(cat, month).t;
  const before = total();
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, pending)
    SELECT 'test-refund', account_id, ?, 'Returned jacket', 'Test Shop', -40, currency, ?, 0
    FROM transactions WHERE category = ? LIMIT 1`).run(`${month}-05`, cat, cat);
  assert.equal(A.round2(total()), A.round2(before - 40), 'a refund must reduce the category, not vanish');
  db.prepare(`DELETE FROM transactions WHERE id = 'test-refund'`).run();
});

test('income is broken out by kind, and a payday is not a tax refund', () => {
  // Last month, not this one: early in a month no payday has landed yet.
  const month = A.shiftMonth(A.monthOf(A.today()), -1);
  const acct = db.prepare(`SELECT id, currency FROM accounts WHERE type = 'depository' AND currency = 'USD'`).get();
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, category_detail, pending)
    VALUES ('test-refund-irs', ?, ?, 'IRS TREAS 310 TAX REF', 'IRS TREAS 310 TAX REF', -1200, 'USD', 'INCOME', 'INCOME_TAX_REFUND', 0)`)
    .run(acct.id, `${month}-09`);

  const r = Rev.monthReview({ currency: 'USD', month });
  const refund = r.incomeSources.find((s) => s.kind === 'refund');
  assert.ok(refund, 'a tax refund should be named as one, not folded into pay');
  assert.equal(refund.total, 1200);
  assert.equal(refund.recurring, false);

  const pay = r.incomeSources.find((s) => s.recurring);
  assert.ok(pay, 'the salary stream should be recognised as recurring');
  assert.ok(pay.perPayment > 0, 'and should report what one payment is worth');
  assert.equal(A.round2(r.regularPay + r.otherIncome), r.income, 'the parts must sum to the whole');
  assert.ok(r.otherIncome >= 1200);

  db.prepare(`DELETE FROM transactions WHERE id = 'test-refund-irs'`).run();
});

test('a refund is matched to the charge it cancels, not left as income', () => {
  const Rules = Rules_;
  const month = A.monthOf(A.today());
  const acct = db.prepare(`SELECT id FROM accounts WHERE type = 'depository' AND currency = 'USD'`).get();
  // A conference fee paid in one month, reimbursed in another — the shape of a
  // reimbursement that would otherwise inflate income.
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, category_detail, pending)
    VALUES ('t-fee', ?, ?, 'NeurIPS Registration', 'NeurIPS Registration', 640, 'USD', 'GENERAL_SERVICES', 'GENERAL_SERVICES_OTHER', 0)`)
    .run(acct.id, `${A.shiftMonth(month, -1)}-12`);
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, category_detail, pending)
    VALUES ('t-reimb', ?, ?, 'NeurIPS Registration', 'NeurIPS Registration', -640, 'USD', 'INCOME', 'INCOME_CONTRACTOR', 0)`)
    .run(acct.id, `${month}-08`);

  assert.equal(Rules.matchReversals() >= 1, true);
  const reimb = db.prepare(`SELECT * FROM transactions WHERE id = 't-reimb'`).get();
  assert.equal(reimb.category, 'GENERAL_SERVICES', 'the refund takes the charge\'s category');
  assert.equal(reimb.category_original, 'INCOME');
  assert.equal(reimb.category_source, 'reversal');

  // It is therefore no longer income, and it nets against the category instead.
  const r = Rev.monthReview({ currency: 'USD', month });
  assert.equal(r.incomeSources.some((s) => s.label.includes('NeurIPS')), false, 'a reimbursement is not income');

  // Running twice must not consume a second charge or double-count.
  const again = Rules.matchReversals();
  assert.equal(again, 0, 'an already-matched refund is not matched again');

  // Undo restores exactly what the bank said.
  Rules.unmatchReversal('t-reimb');
  assert.equal(db.prepare(`SELECT category FROM transactions WHERE id = 't-reimb'`).get().category, 'INCOME');

  db.prepare(`DELETE FROM transactions WHERE id IN ('t-fee','t-reimb')`).run();
});

test('a contribution marked "prior year" counts against last year, not this one', () => {
  // Fidelity and friends write the tax year into the description; reading it is
  // the difference between "$7,000 over the limit" and "exactly at it".
  assert.equal(Ret.taxYearOf({ date: '2026-01-21', name: 'CASH CONTRIBUTION PRIOR YEAR (Cash)' }), 2025);
  assert.equal(Ret.taxYearOf({ date: '2026-01-21', name: 'CASH CONTRIBUTION CURRENT YEAR (Cash)' }), 2026);
  assert.equal(Ret.taxYearOf({ date: '2026-06-02', name: 'Plan Contribution' }), 2026);
  assert.equal(Ret.taxYearOf({ date: '2026-03-01', name: 'IRA contribution for 2025' }), 2025);

  const st = Ret.contributionStatus();
  const ira = st.buckets.find((b) => b.key === 'ira');
  assert.ok(ira.priorYearTotal >= 2000, 'the demo seeds a prior-year contribution and it should be reported');
  assert.equal(ira.accounts.some((a) => a.priorYearTotal > 0), true);
  // and it must NOT inflate this year's usage
  const thisYear = ira.accounts.reduce((s2, a) => s2 + a.contributed, 0);
  assert.ok(thisYear < ira.accounts.reduce((s2, a) => s2 + a.contributed + a.priorYearTotal, 0));
});

test('a category in credit is kept out of the bars, and the parts still tie out', () => {
  const month = A.monthOf(A.today());
  const acct = db.prepare(`SELECT id FROM accounts WHERE type = 'credit' LIMIT 1`).get();
  // A refund for something bought in an earlier month, big enough to push its
  // category negative — the shape that made the bars out-sum the total.
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, pending)
    VALUES ('t-credit', ?, ?, 'Refunded flight', 'Test Airline', -3000, 'USD', 'MEDICAL', 0)`)
    .run(acct.id, `${month}-04`);

  const r = Rev.monthReview({ currency: 'USD', month });
  assert.ok(r.categories.every((c) => c.total > 0), 'no negative segment reaches the bar');
  const credited = r.credited.find((c) => c.category === 'MEDICAL');
  assert.ok(credited, 'the category in credit is reported separately');
  const bars = r.categories.reduce((s2, c) => s2 + c.total, 0);
  const back = r.credited.reduce((s2, c) => s2 + c.total, 0);
  assert.equal(A.round2(bars - back), r.spend, 'bars minus credits must equal the month total');

  db.prepare(`DELETE FROM transactions WHERE id = 't-credit'`).run();
});

// ---------- things Plaid can't see ----------

const M = await import('../server/manual.js');

test('a manual asset joins net worth and draws a line between the dates you gave', () => {
  const asset = M.createManual({
    name: 'Condo on Bay St', kind: 'property', currency: 'CAD', value: 640000, asOf: '2025-09-01',
  });
  assert.equal(asset.group, 'asset');
  assert.equal(asset.value, 640000);

  M.setValuation(asset.id, '2026-03-01', 668000);
  const after = M.getManual(asset.id);
  assert.equal(after.valuations.length, 2, 'the old valuation is kept, not overwritten');
  assert.equal(after.value, 668000, 'the account carries the most recent valuation');

  // Halfway between two valuations, roughly halfway between two values — a
  // straight line, not a step on the day the second one was typed.
  const mid = db.prepare(`SELECT balance FROM balance_snapshots WHERE account_id = ? AND date = '2025-12-01'`).get(asset.id);
  assert.ok(mid.balance > 640000 && mid.balance < 668000, `interpolated, got ${mid?.balance}`);
  // Nothing before the first valuation: adding a condo today must not make last
  // spring richer.
  const before = db.prepare(`SELECT COUNT(*) AS n FROM balance_snapshots WHERE account_id = ? AND date < '2025-09-01'`).get(asset.id);
  assert.equal(before.n, 0);
  // Flat after the last one — FinStore has no idea what happened since.
  const now = db.prepare(`SELECT balance FROM balance_snapshots WHERE account_id = ? ORDER BY date DESC LIMIT 1`).get(asset.id);
  assert.equal(now.balance, 668000);

  // It counts in net worth like any other account.
  assert.ok(A.currentValue('net_worth', 'CAD') > 600000, 'the condo lands in CAD net worth');

  M.deleteManual(asset.id);
  assert.equal(M.getManual(asset.id), null);
  assert.ok(A.currentValue('net_worth', 'CAD') < 100000, 'and leaves cleanly when removed');
});

test('a manual debt is stored as a positive balance and subtracts from net worth', () => {
  const before = A.currentValue('net_worth', 'CAD');
  // A minus sign in the box must not flip a mortgage into an asset.
  const debt = M.createManual({ name: 'Mortgage', kind: 'mortgage', currency: 'CAD', value: -412000, apr: 4.79 });
  assert.equal(debt.group, 'debt');
  assert.equal(debt.value, 412000);
  assert.equal(debt.apr, 4.79);
  assert.equal(Math.round(A.currentValue('net_worth', 'CAD')), Math.round(before - 412000));
  M.deleteManual(debt.id);
});

test('manual accounts are never handed to Plaid, and an emptied one takes its institution with it', () => {
  const a = M.createManual({ name: 'Ledger', kind: 'crypto', currency: 'USD', value: 8200 });
  const item = db.prepare('SELECT * FROM items WHERE is_manual = 1').get();
  assert.ok(item, 'one synthetic institution holds them all');
  assert.equal(item.access_token, null, 'there is no token to leak');
  const syncable = db.prepare('SELECT COUNT(*) AS n FROM items WHERE is_demo = 0 AND is_manual = 0').get().n;
  assert.equal(syncable, 0, 'a manual item is not something sync would try to call Plaid about');

  M.deleteManual(a.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM items WHERE is_manual = 1').get().n, 0);
});

test('a valuation cannot be dated in the future, and the last one cannot be deleted', () => {
  const a = M.createManual({ name: 'Car', kind: 'vehicle', currency: 'USD', value: 14000, asOf: '2026-01-15' });
  assert.throws(() => M.updateManual(a.id, { value: 1, asOf: '2099-01-01' }), /future/);
  assert.throws(() => M.removeValuation(a.id, '2026-01-15'), /at least one/);
  M.setValuation(a.id, '2026-06-01', 12500);
  M.removeValuation(a.id, '2026-06-01');
  assert.equal(M.getManual(a.id).value, 14000, 'removing the newer valuation falls back to the older one');
  M.deleteManual(a.id);
});
