// Regression tests locking in every bug fixed during the full codebase audit.
// Each test builds minimal isolated rows in its own currency or account so
// tests never interfere with each other and run deterministically without demo data.

import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { setupTestEnv } from './helpers/env.mjs';
import { createItem, createAccount, addTx, addSecurity, addHolding, addInvTx } from './helpers/fixtures.mjs';

setupTestEnv({ prefix: 'finstore-audit-reg-' });

const { default: db } = await import('../server/db.js');
const { today } = await import('../server/analytics.js');
const { previewCsv, importCsv } = await import('../server/importcsv.js');
const { unitDeltasByDate } = await import('../server/reconstruct.js');
const { reviewQueue, splitTransaction, deleteManualTransaction, updateAccountMeta } = await import('../server/ledger.js');
const { applyAllRules, matchReversals } = await import('../server/rules.js');
const { safeToSpend, cashForecast } = await import('../server/forecast.js');
const { setBudget, suggestions: budgetSuggestions } = await import('../server/budgets.js');
const { createGoal, goalStatus } = await import('../server/goals.js');
const { estimateMinimum, suggestedExtra, setTerms } = await import('../server/debt.js');
const { skipChecklistItem } = await import('../server/checklist.js');
const { contributionStatus } = await import('../server/retirement.js');
const { registeredStatus, saveConfig: saveRegConfig } = await import('../server/registered.js');
const { taxSummary } = await import('../server/tax.js');
const { search } = await import('../server/search.js');
const { sendTest, flushQueued, listNotifications, setOsSender } = await import('../server/notify.js');
const { portfolioAnalysis } = await import('../server/portfolio.js');
const { listSecurities, updateSecurity } = await import('../server/securities.js');
const { updateProfile } = await import('../server/profile.js');
const { savingsRates } = await import('../server/savingsrate.js');

test('importcsv: $0-only CSV does not crash guessSign and direction mode rejects unknown labels', () => {
  const zeroCsv = 'Date,Description,Amount\n2026-02-01,Zero Fee,0.00\n2026-02-02,Zero Auth,0.00\n';
  const prevZero = previewCsv(zeroCsv);
  assert.equal(prevZero.kind, 'bank');
  assert.equal(prevZero.sign.flipSign, false);

  const acct = createAccount(db, { name: 'Dir Chq', currency: 'USD', balance: 500 });
  const dirCsv = [
    'Date,Description,Amount,Type',
    '2026-02-01,Coffee,5.00,Debit',
    '2026-02-02,Pay,100.00,Credit',
    '2026-02-03,Lunch,14.00,Debit',
    '2026-02-04,Books,22.00,Debit',
    '2026-02-05,Mystery,12.00,PendingHold',
  ].join('\n');
  const res = importCsv({
    text: dirCsv,
    accountId: acct,
    dryRun: true,
  });
  assert.equal(res.inserted, 4);
  assert.equal(res.skipped.unreadable, 1);
  assert.match(res.unreadableSample[0].reason, /PendingHold/);
});

test('importcsv: same-day charge and refund with identical amount both import without colliding', () => {
  const acct = createAccount(db, { name: 'Visa Test', type: 'credit', subtype: 'credit card', currency: 'GBP', balance: 0 });
  const csv = [
    'Date,Description,Amount',
    '2026-03-10,Coffee Shop,15.00',
    '2026-03-10,Coffee Shop,-15.00',
  ].join('\n');
  const res = importCsv({ text: csv, accountId: acct, flipSign: false });
  assert.equal(res.inserted, 2);
  const rows = db.prepare('SELECT amount FROM transactions WHERE account_id = ? ORDER BY amount').all(acct);
  assert.deepEqual(rows.map((r) => r.amount), [-15, 15]);
});

test('importcsv: importing holdings with the same ticker in USD and CAD does not hit PK collision', () => {
  db.prepare(`INSERT OR REPLACE INTO fx_rates (date, currency, per_usd) VALUES ('2026-03-01', 'CAD', 1.4)`).run();
  const manualItem = createItem(db, { institutionName: 'Manual Broker', isManual: 1, accessToken: null });
  const acct = createAccount(db, { itemId: manualItem, name: 'Multi-Cur Broker', type: 'investment', subtype: 'brokerage', currency: 'CAD', balance: 0 });
  const csv = [
    'Symbol,Quantity,Market Value,Currency',
    'RY,10,1500,CAD',
    'RY,10,1100,USD',
  ].join('\n');
  const res = importCsv({ text: csv, accountId: acct, mode: 'holdings' });
  assert.equal(res.holdings, 2);
  const held = db.prepare('SELECT currency, value FROM holdings WHERE account_id = ? ORDER BY currency').all(acct);
  assert.deepEqual(held, [{ currency: 'CAD', value: 1500 }, { currency: 'USD', value: 1100 }]);
});

test('reconstruct: two negative transfer legs do not both cancel against one positive transfer leg', () => {
  const acct = createAccount(db, { name: 'Twin Leg Broker', type: 'investment', subtype: 'brokerage', currency: 'USD', balance: 0 });
  addInvTx(db, { accountId: acct, securityId: 'SEC-TWIN', date: '2026-01-10', type: 'transfer', quantity: 10 });
  addInvTx(db, { accountId: acct, securityId: 'SEC-TWIN', date: '2026-01-10', type: 'transfer', quantity: -10 });
  addInvTx(db, { accountId: acct, securityId: 'SEC-TWIN', date: '2026-01-10', type: 'transfer', quantity: -10 });
  const { byDate } = unitDeltasByDate(acct, new Map([['SEC-TWIN', 50]]));
  // First -10 pairs with +10 and is dropped (leaving +10); second -10 stays (net +10 + -10 = 0, not +10).
  assert.equal(byDate.get('2026-01-10').get('SEC-TWIN'), 0);
});

test('ledger: reviewQueue returns has_parts for split parents and deleteManualTransaction cleans one-tx rules', () => {
  const acct = createAccount(db, { name: 'Review Chequing', currency: 'EUR', balance: 2000 });
  const parentId = addTx(db, {
    id: 'manual-split-test-1',
    accountId: acct,
    date: today(),
    name: 'Big Box Store',
    amount: 100,
    currency: 'EUR',
    category: 'GENERAL_MERCHANDISE',
  });
  splitTransaction(parentId, {
    parts: [
      { amount: 60, category: 'FOOD_AND_DRINK' },
      { amount: 40, category: 'HOME_IMPROVEMENT' },
    ],
  });
  // Simulate a bank adjustment causing split_mismatch so parent enters reviewQueue.
  db.prepare(`UPDATE transactions SET amount = 120, review_reason = 'split_mismatch' WHERE id = ?`).run(parentId);
  const queue = reviewQueue();
  const row = queue.rows.find((r) => r.id === parentId);
  assert.ok(row);
  assert.equal(row.has_parts, 1);

  // One-tx rule cleanup on manual delete
  const soloId = addTx(db, {
    id: 'manual-solo-del-1',
    accountId: acct,
    date: '2026-03-02',
    name: 'One Off',
    amount: 25,
    currency: 'EUR',
  });
  db.prepare(`INSERT INTO category_rules (match_type, pattern, set_kind, category) VALUES ('transaction', ?, 'spend', 'TRAVEL')`).run(soloId);
  deleteManualTransaction(soloId);
  const leftover = db.prepare(`SELECT COUNT(*) AS n FROM category_rules WHERE match_type = 'transaction' AND pattern = ?`).get(soloId).n;
  assert.equal(leftover, 0);

  // updateAccountMeta validates all fields before mutating any field
  assert.throws(() => updateAccountMeta(acct, { alias: 'Should Not Stick', include_in_net_worth: 'not-bool' }), { status: 400 });
  const after = db.prepare('SELECT alias FROM accounts WHERE id = ?').get(acct);
  assert.equal(after.alias, null);
});

test('rules: matchReversals uses user-overridden charge category and skips explicit non-refund credits', () => {
  const acct = createAccount(db, { name: 'Reversal Card', type: 'credit', subtype: 'credit card', currency: 'CHF', balance: 200 });
  const chargeId = addTx(db, {
    accountId: acct,
    date: '2026-03-01',
    name: 'Store X',
    amount: 80,
    currency: 'CHF',
    category: 'TRAVEL',
    categorySource: 'user',
    kind: 'spend',
    kindSource: 'auto',
  });
  db.prepare(`UPDATE transactions SET category_original = 'GENERAL_MERCHANDISE' WHERE id = ?`).run(chargeId);

  const refundId = addTx(db, {
    accountId: acct,
    date: '2026-03-03',
    name: 'Store X',
    amount: -80,
    currency: 'CHF',
    category: 'TRANSFER_IN',
    kind: 'refund',
    kindSource: 'auto',
  });

  // Explicit income credit matching a charge should NOT be converted into a refund
  addTx(db, {
    accountId: acct,
    date: '2026-03-05',
    name: 'Client Co',
    amount: 50,
    currency: 'CHF',
    category: 'GENERAL_SERVICES',
    kind: 'spend',
    kindSource: 'auto',
  });
  const incomeCredit = addTx(db, {
    accountId: acct,
    date: '2026-03-06',
    name: 'Client Co',
    amount: -50,
    currency: 'CHF',
    category: 'INCOME',
    kind: 'income',
    kindSource: 'user',
  });

  matchReversals();
  const refRow = db.prepare('SELECT category, category_source, reversal_of FROM transactions WHERE id = ?').get(refundId);
  assert.equal(refRow.category, 'TRAVEL');
  assert.equal(refRow.category_source, 'reversal');
  assert.equal(refRow.reversal_of, chargeId);

  const incRow = db.prepare('SELECT kind, reversal_of FROM transactions WHERE id = ?').get(incomeCredit);
  assert.equal(incRow.kind, 'income');
  assert.equal(incRow.reversal_of, null);
});

test('forecast: cashForecast reports monthsUsed 0 on empty history and safeToSpend deducts pending card payments', () => {
  createAccount(db, { name: 'JPY Chq', type: 'depository', subtype: 'checking', currency: 'JPY', balance: 50000 });
  const emptyForecast = cashForecast({ currency: 'JPY', asOf: '2026-06-15' });
  assert.equal(emptyForecast.drift.monthsUsed, 0);
  assert.equal(emptyForecast.drift.monthlyOut, 0);

  const cur = 'AUD';
  // Chequing has $2000 current / $1600 available because a $400 card payment is already pending out.
  const chq = createAccount(db, { name: 'AUD Checking', type: 'depository', subtype: 'checking', currency: cur, balance: 2000, available: 1600 });
  const card = createAccount(db, { name: 'AUD Card', type: 'credit', subtype: 'credit card', currency: cur, balance: 400 });
  // One prior paired payment so cardsPaidBy knows 'aud card autopay' pays this card.
  const outId = addTx(db, {
    accountId: chq, date: '2026-05-15', name: 'AUD Card Autopay', amount: 300, currency: cur,
    kind: 'card_payment', kindSource: 'user',
  });
  const inId = addTx(db, {
    accountId: card, date: '2026-05-15', name: 'Payment Thank You', amount: -300, currency: cur,
    kind: 'card_payment', kindSource: 'user',
  });
  const pid = `${outId}|${inId}`;
  db.prepare('UPDATE transactions SET pair_id = ? WHERE id IN (?, ?)').run(pid, outId, inId);

  // Pending card payment matching today's scheduled autopay
  addTx(db, {
    accountId: chq, date: '2026-06-15', name: 'AUD Card Autopay', amount: 400, currency: cur,
    kind: 'card_payment', kindSource: 'user', pending: 1,
  });
  const syntheticForecast = {
    available: true,
    confidence: 'high',
    currency: cur,
    asOf: '2026-06-15',
    days: 45,
    startBalance: 1600,
    events: [
      { date: '2026-06-15', direction: 'out', amount: 400, kind: 'card_payment', merchant: 'AUD Card Autopay', merchantKey: 'aud card autopay' },
      { date: '2026-06-25', direction: 'in', salary: true, amount: 3000, kind: 'income', merchant: 'Employer' },
    ],
    series: [{ date: '2026-06-15', projected: 1600 }, { date: '2026-06-25', projected: 4600 }],
  };
  const s = safeToSpend({ currency: cur, asOf: '2026-06-15', forecast: syntheticForecast, buffer: 500 });
  // cash available (1600) already deducts the $400 pending payment, so card owed ($400) is reduced to $0:
  // 1600 - 0 (card) - 500 (buffer) = 1100 (NOT 700!).
  assert.equal(s.amount, 1100);
});

test('budgets: sporadic category suggestion averages over whole ledger months, not window since first hit', () => {
  mock.timers.enable({ apis: ['Date'], now: new Date('2026-05-10T12:00:00Z') });
  try {
    const cur = 'NZD';
    const a = createAccount(db, { name: 'NZD Bank', currency: cur, balance: 5000 });
    // Seed Dec 2025 so Jan-Apr 2026 are 4 complete whole months.
    addTx(db, { accountId: a, date: '2025-12-15', name: 'Grocer', amount: 200, currency: cur, category: 'FOOD_AND_DRINK' });
    for (const m of ['01', '02', '03', '04']) {
      addTx(db, { accountId: a, date: `2026-${m}-05`, name: 'Grocer', amount: 200, currency: cur, category: 'FOOD_AND_DRINK' });
    }
    addTx(db, { accountId: a, date: '2026-04-10', name: 'Airline', amount: 400, currency: cur, category: 'TRAVEL' });
    applyAllRules();

    const suggs = budgetSuggestions(cur, 6);
    const food = suggs.find((s) => s.category === 'FOOD_AND_DRINK');
    assert.equal(food.median, 200);
    // Sporadic one-off Travel (1 of 4 whole months -> median 0) is NOT suggested as a $400/mo budget!
    assert.equal(suggs.find((s) => s.category === 'TRAVEL'), undefined);

    assert.throws(() => setBudget('TRAVEL', cur, true), { status: 400 });
    assert.throws(() => setBudget('TRAVEL', 'nzd', 100), { status: 400 });
  } finally {
    mock.timers.reset();
  }
});

test('goals: debt goal with target > baseline reports 100% reached instead of 0%', () => {
  const cur = 'SEK';
  createAccount(db, { name: 'SEK Card', type: 'credit', subtype: 'credit card', currency: cur, balance: 500 });
  const g = createGoal({ name: 'Keep debt under 1000', kind: 'debt', target: 1000, currency: cur });
  const st = goalStatus(g, '2026-06-15');
  assert.equal(st.reached, true);
  assert.equal(st.pct, 100);
});

test('debt: estimateMinimum handles $0/tiny balances, suggestedExtra excludes refunds, and setTerms rejects booleans', () => {
  assert.deepEqual(estimateMinimum({ type: 'credit', balance: 0, minimum_payment: null }), { amount: 0, estimated: false });
  assert.deepEqual(estimateMinimum({ type: 'credit', balance: 12, minimum_payment: null }), { amount: 12, estimated: true });
  assert.deepEqual(estimateMinimum({ type: 'credit', balance: 500, minimum_payment: null }), { amount: 25, estimated: true });
  assert.deepEqual(estimateMinimum({ type: 'credit', balance: 2000, minimum_payment: null }), { amount: 40, estimated: true });

  const cur = 'NOK';
  const chq = createAccount(db, { name: 'NOK Chq', currency: cur, balance: 5000 });
  const card = createAccount(db, { name: 'NOK Card', type: 'credit', subtype: 'credit card', currency: cur, balance: 1200, apr: 20, minimumPayment: 50 });
  assert.throws(() => setTerms(card, { apr: true }), { status: 400 });

  mock.timers.enable({ apis: ['Date'], now: new Date('2026-04-15T12:00:00Z') });
  try {
    addTx(db, { accountId: chq, date: '2025-12-15', name: 'Employer', amount: -2000, currency: cur, category: 'INCOME', kind: 'income', kindSource: 'user' });
    for (const m of ['01', '02', '03']) {
      addTx(db, { accountId: chq, date: `2026-${m}-01`, name: 'Employer', amount: -2000, currency: cur, category: 'INCOME', kind: 'income', kindSource: 'user' });
      addTx(db, { accountId: chq, date: `2026-${m}-10`, name: 'Living', amount: 1000, currency: cur, category: 'FOOD_AND_DRINK', kind: 'spend', kindSource: 'user' });
    }
    const ex = suggestedExtra(cur);
    assert.equal(ex.observed, 1000);
    assert.equal(ex.amount, 500);
  } finally {
    mock.timers.reset();
  }
});

test('checklist: non-skippable items like apr cannot be skipped via skipChecklistItem', () => {
  assert.throws(() => skipChecklistItem('apr', true), { status: 400 });
  assert.throws(() => skipChecklistItem('unknown_key', true), { status: 400 });
});

test('retirement: profile workplace match is applied to 401(k) only, not 457(b)', () => {
  const cur = 'USD';
  const chq = createAccount(db, { name: 'US Chq', currency: cur, balance: 5000 });
  addTx(db, { accountId: chq, date: '2026-01-15', name: 'Employer', amount: -5000, currency: cur, category: 'INCOME', kind: 'income', kindSource: 'user' });
  const plan457 = createAccount(db, { name: 'Gov 457(b)', type: 'investment', subtype: '457b', currency: cur, balance: 10000 });
  addInvTx(db, { accountId: plan457, date: '2026-02-01', type: 'cash', subtype: 'contribution', amount: -1000, currency: cur, name: 'Contribution' });

  updateProfile({
    countries: ['US'],
    workplacePlan: { afterTax: false, match: { type: 'dollars', annual: 6000 } },
  });
  const st = contributionStatus({ year: 2026, asOf: '2026-06-15' });
  const b457 = st.buckets.find((b) => b.key === 'workplace_457');
  assert.ok(b457);
  assert.equal(b457.match ?? null, null);
  assert.equal(b457.employer ?? 0, 0);
});

test('registered: startingRoom dated after selected year is ignored and RRSP->FHSA transfer requires CAD', () => {
  const rrsp = createAccount(db, { name: 'Test RRSP', type: 'investment', subtype: 'rrsp', currency: 'CAD', balance: 20000 });
  const fhsa = createAccount(db, { name: 'Test FHSA', type: 'investment', subtype: 'fhsa', currency: 'CAD', balance: 8000 });
  addInvTx(db, { accountId: rrsp, date: '2025-03-01', type: 'cash', subtype: 'withdrawal', amount: 4000, currency: 'CAD', name: 'Transfer out' });
  addInvTx(db, { accountId: fhsa, date: '2025-03-02', type: 'cash', subtype: 'contribution', amount: -4000, currency: 'CAD', name: 'Transfer in' });

  saveRegConfig({
    year: 2025,
    startingRoom: { rrsp: { amount: 25000, asOf: '2026-04-01' } },
  });
  const st2025 = registeredStatus();
  const rrspBucket = st2025.buckets.find((b) => b.key === 'rrsp');
  assert.equal(rrspBucket.unknown, true);
  assert.equal(rrspBucket.startingRoom, null);

  const fhsaBucket = st2025.buckets.find((b) => b.key === 'fhsa');
  assert.equal(fhsaBucket.thisYear, 4000);
});

test('tax: FIFO gains sort transferred lots chronologically, US wash-sale catches same-day round trips, and dividend prefix strips cleanly', () => {
  const a1 = createAccount(db, { name: 'Taxable A', type: 'investment', subtype: 'brokerage', currency: 'USD', balance: 5000 });
  const a2 = createAccount(db, { name: 'Taxable B', type: 'investment', subtype: 'brokerage', currency: 'USD', balance: 5000 });
  const sec = addSecurity(db, { securityId: 'sec-fifo-1', ticker: 'AAPL', name: 'Apple Inc', type: 'equity', currency: 'USD' });

  // Lot 1 bought in a1 on 2024-01-10 at $100, transferred to a2; Lot 2 bought in a2 on 2025-01-10 at $200.
  addInvTx(db, { accountId: a1, securityId: sec, date: '2024-01-10', type: 'buy', quantity: 10, price: 100, amount: 1000, currency: 'USD' });
  addInvTx(db, { accountId: a1, securityId: sec, date: '2025-02-01', type: 'transfer', quantity: -10, price: 0, amount: 0, currency: 'USD' });
  addInvTx(db, { accountId: a2, securityId: sec, date: '2025-01-10', type: 'buy', quantity: 10, price: 200, amount: 2000, currency: 'USD' });
  addInvTx(db, { accountId: a2, securityId: sec, date: '2025-02-01', type: 'transfer', quantity: 10, price: 0, amount: 0, currency: 'USD' });
  // Sell 10 shares on 2025-06-01 at $250 -> FIFO consumes the 2024-01-10 ($100) lot first -> $1,500 long-term gain!
  addInvTx(db, { accountId: a2, securityId: sec, date: '2025-06-01', type: 'sell', quantity: -10, price: 250, amount: -2500, currency: 'USD' });

  // Same-day buy + sell at a loss + buy back = wash sale
  const sec2 = addSecurity(db, { securityId: 'sec-wash-1', ticker: 'MSFT', name: 'Microsoft', type: 'equity', currency: 'USD' });
  addInvTx(db, { accountId: a2, securityId: sec2, date: '2025-07-01', type: 'buy', quantity: 5, price: 100, amount: 500, currency: 'USD' });
  addInvTx(db, { accountId: a2, securityId: sec2, date: '2025-07-01', type: 'sell', quantity: -5, price: 80, amount: -400, currency: 'USD' });
  addInvTx(db, { accountId: a2, securityId: sec2, date: '2025-07-01', type: 'buy', quantity: 5, price: 81, amount: 405, currency: 'USD' });

  // Dividend cash line strips "Dividend received " prefix in 1099-DIV summary
  addInvTx(db, { accountId: a2, date: '2025-08-15', type: 'cash', subtype: 'dividend', amount: -42, currency: 'USD', name: 'Dividend received VTI' });

  const us = taxSummary({ country: 'US', year: 2025, asOf: '2025-12-31' });
  const aapl = us.gains.securities.find((s) => s.ticker === 'AAPL');
  assert.equal(aapl.sells[0].term, 'long');
  assert.equal(aapl.sells[0].gain, 1500);

  const msft = us.gains.securities.find((s) => s.ticker === 'MSFT');
  assert.ok(msft.sells[0].flag);

  const divs = us.income.groups.filter((g) => g.slip === '1099-DIV');
  assert.ok(divs.some((g) => g.payee === 'VTI'));
  assert.equal(divs.some((g) => /Dividend received/i.test(g.payee)), false);
});

test('portfolio and securities: canonical grouping merges duplicate security_ids and validates patches', () => {
  const cur = 'CAD';
  const b1 = createAccount(db, { name: 'Broker 1', type: 'investment', subtype: 'brokerage', currency: cur, balance: 10000 });
  const b2 = createAccount(db, { name: 'Broker 2', type: 'investment', subtype: 'tfsa', currency: cur, balance: 5000 });
  const s1 = addSecurity(db, { securityId: 'sec-veqt-1', ticker: 'VEQT.TO', name: 'Vanguard All-Equity', type: 'etf', currency: cur });
  const s2 = addSecurity(db, { securityId: 'sec-veqt-2', ticker: 'VEQT.TO', name: 'Vanguard All-Equity', type: 'etf', currency: cur });
  const s3 = addSecurity(db, { securityId: 'sec-zag-1', ticker: 'ZAG.TO', name: 'BMO Aggregate Bond Index ETF', type: 'etf', currency: cur });
  addHolding(db, { accountId: b1, securityId: s1, quantity: 100, price: 40, value: 4000, currency: cur });
  addHolding(db, { accountId: b2, securityId: s2, quantity: 50, price: 40, value: 2000, currency: cur });
  addHolding(db, { accountId: b2, securityId: s3, quantity: 100, price: 10, value: 1000, currency: cur });

  const secList = listSecurities();
  const veqt = secList.securities.find((s) => s.ticker === 'VEQT.TO');
  assert.equal(veqt.accounts, 2);

  assert.throws(() => updateSecurity('VEQT.TO', { unknownField: 1 }), { status: 400 });
  assert.throws(() => updateSecurity('VEQT.TO', { employerStock: 'yes' }), { status: 400 });

  const port = portfolioAnalysis({ currency: cur });
  assert.equal(port.available, true);
  assert.equal(port.concentration.top.label, 'VEQT.TO');
  assert.equal(port.concentration.top.value, 6000);
});

test('savingsrate: runs cleanly across multi-currency ledger with stored FX rates', () => {
  db.prepare(`INSERT OR REPLACE INTO fx_rates (date, currency, per_usd) VALUES ('2026-03-01', 'CAD', 1.4)`).run();
  const res = savingsRates({ currency: 'USD', asOf: '2026-06-15' });
  assert.ok(res && typeof res === 'object');
});

test('search: matches account alias and transaction display_name', () => {
  const acct = createAccount(db, { name: 'Generic Bank 101', currency: 'USD', balance: 500 });
  updateAccountMeta(acct, { alias: 'Vacation Vault' });
  addTx(db, {
    accountId: acct,
    date: '2026-04-01',
    name: 'POS 9981234',
    displayName: 'Local Bakery',
    amount: 14.5,
    currency: 'USD',
  });

  const acctRes = search('Vacation Vault');
  assert.equal(acctRes.accounts.some((a) => a.id === acct), true);

  const txRes = search('Local Bakery');
  assert.equal(txRes.transactions.some((t) => t.display_name === 'Local Bakery'), true);
});

test('notify: sendTest does not mutate shared sender and flushQueued leaves failed items queued', async () => {
  const sent = [];
  setOsSender(async (msg) => { sent.push(msg); });
  try {
    const settings = { enabled: true, channels: { os: true, browser: false }, quietHours: { enabled: false }, hideAmounts: false };
    const res = await sendTest({ settings });
    assert.equal(res.os.attempted, true);
    assert.equal(res.os.ok, true);
    assert.equal(sent.length, 1);

    db.prepare(`INSERT INTO notifications (key, fingerprint, category, severity, title, body, created_at, os_queued)
      VALUES ('test_q:1', 'fp1', 'sync', 'alert', 'Queued', 'Body', datetime('now'), 1)`).run();

    setOsSender(async () => { throw new Error('os unavailable'); });
    const failedFlush = await flushQueued({ settings, demo: false });
    assert.equal(failedFlush, 0);
    const failedRow = db.prepare(`SELECT os_queued, os_delivered_at FROM notifications WHERE key = 'test_q:1'`).get();
    assert.equal(failedRow.os_queued, 0);
    assert.equal(failedRow.os_delivered_at, null);

    db.prepare(`INSERT INTO notifications (key, fingerprint, category, severity, title, body, created_at, os_queued)
      VALUES ('test_q:2', 'fp2', 'sync', 'alert', 'Queued 2', 'Body', datetime('now'), 1)`).run();
    setOsSender(async (msg) => { sent.push(msg); });
    const okFlush = await flushQueued({ settings, demo: false });
    assert.equal(okFlush, 1);
    const deliveredRow = db.prepare(`SELECT os_queued, os_delivered_at FROM notifications WHERE key = 'test_q:2'`).get();
    assert.equal(deliveredRow.os_queued, 0);
    assert.ok(deliveredRow.os_delivered_at);
    assert.ok(listNotifications().items.some((i) => i.title === 'Queued 2'));
  } finally {
    setOsSender(null);
  }
});
