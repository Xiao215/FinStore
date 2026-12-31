// Phase 5D: liabilities from Plaid. Rates, minimums and due dates fetched
// during sync instead of typed; typed figures still win; the payoff plan, safe
// to spend, the checklist and the findings read them. A fake Plaid client (no
// network), a fixed clock, and a database in a temp directory.
//
//   npm test

import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

process.env.TZ = 'America/Toronto';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-liabilities-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.FINSTORE_HOSTED = '1'; // no desktop notifications from a test run
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

// 2026-06-20 is a Saturday; pay lands every other Friday, the next on 2026-07-03.
mock.timers.enable({ apis: ['Date'], now: new Date('2026-06-20T16:00:00Z') });

const { default: db, MIGRATIONS } = await import('../server/db.js');
const { useClientForTests } = await import('../server/plaid.js');
const { syncAll } = await import('../server/sync.js');
const { today, addDays, round2 } = await import('../server/analytics.js');
const L = await import('../server/liabilities.js');
const D = await import('../server/debt.js');
const F = await import('../server/forecast.js');
const { generateInsights } = await import('../server/insights.js');
const { checklist } = await import('../server/checklist.js');
const { updateProfile } = await import('../server/profile.js');

const TODAY = '2026-06-20';
assert.equal(today(), TODAY);

// ---------- a fake Plaid, keyed by access token ----------
const plaidError = (code) => Object.assign(new Error(code), { isAxiosError: true, response: { status: 400, data: { error_code: code } } });
const feeds = new Map(); // token -> { accounts, transactions, products, liabilities | error }
const calls = { liabilitiesGet: [] };
const fake = {
  async accountsGet({ access_token }) { return { data: { accounts: feeds.get(access_token).accounts } }; },
  async transactionsSync({ access_token }) {
    const f = feeds.get(access_token);
    const added = f.sent ? [] : f.transactions || [];
    f.sent = true;
    return { data: { added, modified: [], removed: [], next_cursor: 'c', has_more: false } };
  },
  async investmentsHoldingsGet() { throw plaidError('PRODUCTS_NOT_SUPPORTED'); },
  async investmentsTransactionsGet() { throw plaidError('PRODUCTS_NOT_SUPPORTED'); },
  async institutionsGetById() { return { data: { institution: {} } }; },
  async itemGet({ access_token }) {
    const f = feeds.get(access_token);
    return { data: { item: { item_id: access_token, products: f.products, billed_products: [], available_products: [] } } };
  },
  async liabilitiesGet({ access_token }) {
    calls.liabilitiesGet.push(access_token);
    const f = feeds.get(access_token);
    if (f.error) throw f.error;
    return { data: { accounts: f.accounts, liabilities: f.liabilities } };
  },
};
useClientForTests(fake);

const account = (id, name, type, subtype, current, { currency = 'USD', available = null, limit = null } = {}) => ({
  account_id: id, name, official_name: null, mask: id.slice(-4), type, subtype,
  balances: { current, available, limit, iso_currency_code: currency },
});
const addItem = (token, name) => Number(db.prepare(`INSERT INTO items (plaid_item_id, access_token, institution_name) VALUES (?, ?, ?)`)
  .run(`item-${token}`, token, name).lastInsertRowid);
const idOf = (plaidId) => db.prepare('SELECT id FROM accounts WHERE plaid_account_id = ?').get(plaidId).id;
const acctRow = (plaidId) => db.prepare('SELECT * FROM accounts WHERE plaid_account_id = ?').get(plaidId);

// ---------- the main bank: chequing with pay and rent, a card, two loans ----------
let n = 0;
const tx = (accountId, date, name, amount, primary, detailed = null) => ({
  transaction_id: `t${++n}`, account_id: accountId, date, name, merchant_name: null, amount,
  iso_currency_code: 'USD', pending: false,
  personal_finance_category: primary ? { primary, detailed } : null,
});
const transactions = [];
for (let d = '2025-12-05'; d <= TODAY; d = addDays(d, 14)) {
  transactions.push(tx('chk-0001', d, 'ACME CORP PAYROLL', -2500, 'INCOME', 'INCOME_WAGES'));
}
for (const m of ['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06']) {
  transactions.push(tx('chk-0001', `${m}-01`, 'ACME PROPERTY RENT', 1500, 'RENT_AND_UTILITIES', 'RENT_AND_UTILITIES_RENT'));
  transactions.push(tx('chk-0001', `${m}-11`, 'ACME GROCER', 180, 'FOOD_AND_DRINK', 'FOOD_AND_DRINK_GROCERIES'));
}

const CARD_LIABILITY = {
  account_id: 'card-0002',
  aprs: [
    { apr_type: 'purchase_apr', apr_percentage: 22.99, balance_subject_to_apr: null, interest_charge_amount: null },
    { apr_type: 'cash_apr', apr_percentage: 27.99, balance_subject_to_apr: null, interest_charge_amount: null },
    { apr_type: 'balance_transfer_apr', apr_percentage: 0, balance_subject_to_apr: null, interest_charge_amount: null },
  ],
  is_overdue: false,
  last_payment_amount: 200,
  last_payment_date: '2026-05-20',
  last_statement_issue_date: '2026-05-28',
  last_statement_balance: 1200,
  minimum_payment_amount: 35,
  next_payment_due_date: '2026-06-24',
};
const STUDENT_LIABILITY = {
  account_id: 'stu-0003', account_number: '0000111', disbursement_dates: ['2019-09-01'],
  expected_payoff_date: '2033-06-01', guarantor: 'ACME Guarantee', interest_rate_percentage: 5.5,
  is_overdue: true, last_payment_amount: 150, last_payment_date: '2026-04-01', last_statement_issue_date: '2026-05-15',
  loan_name: 'ACME Servicing', loan_status: { type: 'repayment', end_date: null }, minimum_payment_amount: 150,
  next_payment_due_date: '2026-06-01', origination_date: '2019-09-01', origination_principal_amount: 20000,
  outstanding_interest_amount: 40, payment_reference_number: '0000222', pslf_status: null,
  repayment_plan: { type: 'standard', description: 'Standard' }, sequence_number: '1',
  servicer_address: { city: 'Anytown', region: 'ON', street: '1 Main St', postal_code: 'A1A 1A1', country: 'CA' },
  ytd_interest_paid: 200, ytd_principal_paid: 600,
};
const MORTGAGE_LIABILITY = {
  account_id: 'mort-0004', account_number: '0000333', current_late_fee: null, escrow_balance: null,
  has_pmi: false, has_prepayment_penalty: false, interest_rate: { percentage: 4.25, type: 'fixed' },
  last_payment_amount: 1650, last_payment_date: '2026-06-01', loan_type_description: 'conventional', loan_term: '25 year',
  maturity_date: '2049-07-01', next_monthly_payment: 1650, next_payment_due_date: '2026-07-01',
  origination_date: '2024-07-01', origination_principal_amount: 260000, past_due_amount: 0,
  property_address: { city: 'Anytown', region: 'ON', street: '2 Main St', postal_code: 'A1A 1A1', country: 'CA' },
  ytd_interest_paid: 5000, ytd_principal_paid: 3000,
};

feeds.set('tok-main', {
  accounts: [
    account('chk-0001', 'Jane Doe Chequing', 'depository', 'checking', 5000, { available: 5000 }),
    account('card-0002', 'ACME Card', 'credit', 'credit card', 1800, { limit: 5000 }),
    account('stu-0003', 'ACME Student Loan', 'loan', 'student', 12000),
    account('mort-0004', 'ACME Mortgage', 'loan', 'mortgage', 250000),
  ],
  transactions,
  products: ['transactions', 'liabilities'],
  // The first sync: the bank is still preparing them.
  error: plaidError('PRODUCT_NOT_READY'),
  liabilities: { credit: [CARD_LIABILITY], student: [STUDENT_LIABILITY], mortgage: [MORTGAGE_LIABILITY] },
});
const MAIN = addItem('tok-main', 'ACME Bank');

const noRateFinding = (currency = 'USD') => generateInsights().insights.find((i) => i.kind === 'debt_no_rate' && i.currency === currency);
const aprItem = () => checklist().items.find((i) => i.key === 'apr');

test('before the bank sends anything: pending, and the debts still want a rate', async () => {
  const r = await syncAll({ only: [MAIN], fresh: true });
  assert.equal(r.results[0].ok, true);
  assert.equal(db.prepare('SELECT status FROM liability_status WHERE item_id = ?').get(MAIN).status, 'pending');
  assert.equal(acctRow('card-0002').apr, null);
  assert.equal(aprItem().done, false, 'the checklist asks for rates');
  assert.ok(noRateFinding(), 'and so does the finding');
});

test('credit, student and mortgage shapes are stored, and fill the accounts', async () => {
  feeds.get('tok-main').error = null;
  const r = await syncAll({ only: [MAIN], fresh: true });
  assert.equal(r.results[0].ok, true);
  assert.equal(db.prepare('SELECT status FROM liability_status WHERE item_id = ?').get(MAIN).status, 'ok');

  const card = db.prepare('SELECT * FROM liabilities WHERE account_id = ?').get(idOf('card-0002'));
  assert.equal(card.kind, 'credit');
  assert.equal(card.apr_purchase, 22.99);
  assert.equal(card.apr_cash, 27.99);
  assert.equal(card.apr_balance_transfer, 0);
  assert.equal(card.apr_special, null);
  assert.equal(JSON.parse(card.aprs).length, 3);
  assert.equal(card.minimum_payment, 35);
  assert.equal(card.next_payment_due_date, '2026-06-24');
  assert.equal(card.last_statement_balance, 1200);
  assert.equal(card.last_payment_amount, 200);
  assert.equal(card.last_payment_date, '2026-05-20');
  assert.equal(card.is_overdue, 0);

  const stu = db.prepare('SELECT * FROM liabilities WHERE account_id = ?').get(idOf('stu-0003'));
  assert.equal(stu.kind, 'student');
  assert.equal(stu.interest_rate, 5.5);
  assert.equal(stu.minimum_payment, 150);
  assert.equal(stu.next_payment_due_date, '2026-06-01');
  assert.equal(stu.payoff_date, '2033-06-01');
  assert.equal(stu.loan_name, 'ACME Servicing');
  assert.equal(stu.is_overdue, 1);

  const mort = db.prepare('SELECT * FROM liabilities WHERE account_id = ?').get(idOf('mort-0004'));
  assert.equal(mort.kind, 'mortgage');
  assert.equal(mort.interest_rate, 4.25);
  assert.equal(mort.interest_rate_type, 'fixed');
  assert.equal(mort.minimum_payment, 1650);
  assert.equal(mort.next_payment_due_date, '2026-07-01');
  assert.equal(mort.maturity_date, '2049-07-01');
  assert.equal(mort.is_overdue, 0);

  // Nothing identifying is kept: no account numbers, no addresses.
  const cols = db.prepare('PRAGMA table_info(liabilities)').all().map((c) => c.name);
  assert.ok(!cols.some((c) => /account_number|address|reference/.test(c)));

  // The accounts' own figures, marked as the bank's.
  const a = acctRow('card-0002');
  assert.deepEqual([a.apr, a.apr_source, a.minimum_payment, a.minimum_source, a.next_due_date, a.next_due_source],
    [22.99, 'plaid', 35, 'plaid', '2026-06-24', 'plaid']);
  assert.deepEqual([acctRow('stu-0003').apr, acctRow('stu-0003').minimum_payment], [5.5, 150]);
  assert.deepEqual([acctRow('mort-0004').apr, acctRow('mort-0004').minimum_payment, acctRow('mort-0004').next_due_date], [4.25, 1650, '2026-07-01']);
});

test('the "no interest rate" checklist item and finding go once the bank has the rates', () => {
  assert.equal(aprItem().done, true);
  assert.equal(noRateFinding(), undefined);
});

test('a card rate is the balance-weighted APR where the bank says what sits at each', () => {
  assert.equal(L.cardRate([
    { type: 'purchase_apr', percentage: 20, balance: 900 },
    { type: 'cash_apr', percentage: 30, balance: 100 },
  ]), 21);
  assert.equal(L.cardRate([{ type: 'cash_apr', percentage: 30, balance: null }, { type: 'purchase_apr', percentage: 20, balance: null }]), 20);
  assert.equal(L.cardRate([]), null);
  // A minimum of zero is no minimum for the plan.
  assert.equal(L.bankTerms({ kind: 'credit', aprs: null, minimum_payment: 0, next_payment_due_date: null }).minimum, null);
});

test('the payoff plan runs on the fetched rates and minimums, and says where each came from', () => {
  const plan = D.debtPlan({ currency: 'USD' });
  assert.equal(plan.available, true);
  const card = plan.accounts.find((a) => a.id === idOf('card-0002'));
  assert.equal(card.apr, 22.99);
  assert.equal(card.aprSource, 'plaid');
  assert.equal(card.minimum, 35);
  assert.equal(card.minimumSource, 'plaid');
  assert.equal(card.minimumEstimated, false);
  assert.equal(card.nextDueDate, '2026-06-24');
  assert.equal(card.nextDueSource, 'plaid');
  assert.equal(card.bank.available, true);
  assert.equal(card.bank.aprs.cash, 27.99);
  assert.deepEqual(card.bank.lastStatement, { balance: 1200, date: '2026-05-28' });
  assert.equal(plan.accounts.find((a) => a.id === idOf('stu-0003')).bank.payoffDate, '2033-06-01');
  assert.equal(plan.accounts.find((a) => a.id === idOf('mort-0004')).bank.maturityDate, '2049-07-01');
  assert.deepEqual(plan.sources.apr, { plaid: 3 });
  assert.deepEqual(plan.sources.minimum, { plaid: 3 });
  assert.equal(plan.missingRate.length, 0);
  assert.equal(plan.leftOut.length, 0);

  // The same plan as simulating the fetched figures by hand.
  const byHand = D.simulate([
    { id: 1, name: 'card', balance: 1800, apr: 22.99, minimum: 35 },
    { id: 2, name: 'student', balance: 12000, apr: 5.5, minimum: 150 },
    { id: 3, name: 'mortgage', balance: 250000, apr: 4.25, minimum: 1650 },
  ], { extra: 0, strategy: 'avalanche', roll: false });
  assert.equal(plan.runs.minimums.months, byHand.months);
  assert.equal(plan.runs.minimums.totalInterest, byHand.totalInterest);
  assert.equal(plan.monthlyInterest, round2((1800 * 22.99 + 12000 * 5.5 + 250000 * 4.25) / 1200));
  // Highest rate first: with something extra, it goes at the card's 22.99%.
  const withExtra = D.debtPlan({ currency: 'USD', extra: 500 });
  const first = [...withExtra.runs.avalanche.accounts].sort((a, b) => a.clearedMonth - b.clearedMonth)[0];
  assert.equal(first.id, idOf('card-0002'));
});

test('a typed APR wins over the bank, survives a sync, and clearing it goes back to the bank', async () => {
  const card = idOf('card-0002');
  D.setTerms(card, { apr: 19.5, minimum_payment: 60, next_due_date: '2026-06-21' });
  assert.deepEqual([acctRow('card-0002').apr, acctRow('card-0002').apr_source], [19.5, 'user']);
  await syncAll({ only: [MAIN], fresh: true });
  let a = acctRow('card-0002');
  assert.deepEqual([a.apr, a.apr_source, a.minimum_payment, a.minimum_source, a.next_due_date, a.next_due_source],
    [19.5, 'user', 60, 'user', '2026-06-21', 'user'], 'the typed figures stand');
  const shown = D.debtAccounts('USD').find((x) => x.id === card);
  assert.equal(shown.aprSource, 'user');
  assert.equal(shown.bank.apr, 22.99, 'the bank’s rate is still there to go back to');
  assert.equal(D.debtPlan({ currency: 'USD' }).accounts.find((x) => x.id === card).apr, 19.5);

  D.setTerms(card, { apr: null, minimum_payment: '', next_due_date: null });
  a = acctRow('card-0002');
  assert.deepEqual([a.apr, a.apr_source, a.minimum_payment, a.minimum_source, a.next_due_date, a.next_due_source],
    [22.99, 'plaid', 35, 'plaid', '2026-06-24', 'plaid']);

  // Refused: unknown fields, a rate out of range, a day that doesn't exist.
  for (const bad of [{ apr: 101 }, { colour: 'red' }, { next_due_date: '2026-02-30' }, { next_due_date: 20260601 }]) {
    assert.throws(() => D.setTerms(card, bad), (e) => e.status === 400, JSON.stringify(bad));
  }
  assert.equal(acctRow('card-0002').apr, 22.99, 'a refused change writes nothing');
});

test('a rate typed before this phase is the person’s own', () => {
  const migration = MIGRATIONS.find((m) => m.toString().includes('CREATE TABLE IF NOT EXISTS liabilities'));
  assert.ok(migration);
  const conn = new Database(':memory:');
  conn.exec(`CREATE TABLE items (id INTEGER PRIMARY KEY);
    CREATE TABLE accounts (id INTEGER PRIMARY KEY, apr REAL, minimum_payment REAL);
    INSERT INTO accounts (id, apr, minimum_payment) VALUES (1, 18.5, NULL), (2, NULL, 40), (3, NULL, NULL);`);
  migration(conn);
  migration(conn); // idempotent
  assert.deepEqual(conn.prepare('SELECT apr_source, minimum_source FROM accounts ORDER BY id').all().map((r) => [r.apr_source, r.minimum_source]),
    [['user', null], [null, 'user'], [null, null]]);
  conn.close();
});

test('safe to spend holds back the statement balance by the bank’s due date, not the whole balance', () => {
  const s = F.safeToSpend({ currency: 'USD' });
  assert.equal(s.hidden, false, s.reason);
  assert.equal(s.until, '2026-07-03');
  const card = s.cards.find((c) => c.id === idOf('card-0002'));
  assert.equal(card.dueDate, '2026-06-24');
  assert.equal(card.dueFrom, 'plaid');
  assert.equal(card.basis, 'statement');
  assert.equal(card.counted, true);
  assert.equal(card.owed, 1200, 'the statement balance, not the 1,800 on the card');
  assert.equal(s.cardsDue, 1200);

  // Someone who carries a balance: the minimum.
  updateProfile({ paysCardsInFull: false });
  try {
    const m = F.safeToSpend({ currency: 'USD' });
    const c = m.cards.find((x) => x.id === idOf('card-0002'));
    assert.equal(c.basis, 'minimum');
    assert.equal(c.owed, 35);
    assert.equal(m.cardsDue, 35);
    assert.equal(m.amount, round2(s.amount + 1200 - 35));
  } finally {
    updateProfile({ paysCardsInFull: true });
  }
});

test('a payment made since the statement comes off, and a bank due date after payday is not counted', () => {
  const card = idOf('card-0002');
  db.prepare(`UPDATE liabilities SET last_payment_amount = 500, last_payment_date = '2026-06-05' WHERE account_id = ?`).run(card);
  assert.equal(L.cardDue({ id: card, balance_current: 1800 }, TODAY).amount, 700);
  // Due after payday: not held back from this pay period.
  db.prepare(`UPDATE accounts SET next_due_date = '2026-07-06' WHERE id = ?`).run(card);
  const s = F.safeToSpend({ currency: 'USD' });
  const c = s.cards.find((x) => x.id === card);
  assert.equal(c.counted, false);
  assert.equal(s.cardsDue, 0);
  // A bank date already gone with money still owing is due now.
  db.prepare(`UPDATE accounts SET next_due_date = '2026-06-10' WHERE id = ?`).run(card);
  assert.deepEqual(L.cardDue({ id: card, balance_current: 1800 }, TODAY), { dueDate: TODAY, amount: 700, basis: 'statement', source: 'plaid' });
  // Put back what the bank sent.
  db.prepare(`UPDATE liabilities SET last_payment_amount = 200, last_payment_date = '2026-05-20' WHERE account_id = ?`).run(card);
  db.prepare(`UPDATE accounts SET next_due_date = '2026-06-24' WHERE id = ?`).run(card);
});

test('a typed due date rolls on a month once it passes', () => {
  assert.equal(L.rollMonthly('2026-01-31', '2026-06-20'), '2026-06-30');
  assert.equal(L.rollMonthly('2026-05-15', '2026-06-20'), '2026-07-15');
  assert.equal(L.rollMonthly('2026-06-25', '2026-06-20'), '2026-06-25');
});

test('an overdue loan is a "Needs you" finding', () => {
  const found = generateInsights().insights.filter((i) => i.kind === 'debt_overdue');
  assert.equal(found.length, 1, 'only the loan the bank marks overdue');
  const f = found[0];
  assert.equal(f.severity, 'alert', 'alert: Home shows it under Needs you');
  assert.equal(f.id, `debt-overdue-${idOf('stu-0003')}-2026-06-01`);
  assert.match(f.title, /ACME Student Loan/);
  assert.match(f.detail, /\$150/);
  assert.deepEqual(f.link, { page: 'Wealth', params: { tab: 'debt' } });
  // A flag from a sync weeks ago says nothing about today.
  db.prepare(`UPDATE liabilities SET fetched_at = '2026-05-01 12:00:00' WHERE account_id = ?`).run(idOf('stu-0003'));
  assert.equal(generateInsights().insights.filter((i) => i.kind === 'debt_overdue').length, 0);
  db.prepare(`UPDATE liabilities SET fetched_at = '2026-06-20 12:00:00' WHERE account_id = ?`).run(idOf('stu-0003'));
});

test('a mortgage with an amount past due is overdue too', () => {
  const [row] = L.parseLiabilities({ mortgage: [{ ...MORTGAGE_LIABILITY, past_due_amount: 1650 }] });
  assert.equal(row.is_overdue, 1);
  assert.equal(row.past_due_amount, 1650);
});

// ---------- banks that can't send liabilities ----------
const cadFeed = (prefix, extra) => ({
  accounts: [account(`${prefix}-card`, 'ACME Visa', 'credit', 'credit card', 0, { currency: 'CAD', limit: 3000 })],
  transactions: [],
  products: ['transactions', 'liabilities'],
  liabilities: { credit: [], student: null, mortgage: null },
  ...extra,
});

test('a bank that doesn’t support liabilities is handled quietly', async () => {
  feeds.set('tok-ns', cadFeed('ns', { error: plaidError('PRODUCTS_NOT_SUPPORTED') }));
  feeds.set('tok-consent', cadFeed('consent', { error: plaidError('ADDITIONAL_CONSENT_REQUIRED') }));
  const ns = addItem('tok-ns', 'ACME Credit Union');
  const consent = addItem('tok-consent', 'ACME Trust');
  const r = await syncAll({ only: [ns, consent], fresh: true });
  for (const id of [ns, consent]) {
    assert.equal(r.results.find((x) => x.itemId === id).ok, true, 'the sync itself succeeds');
    assert.equal(db.prepare('SELECT status FROM items WHERE id = ?').get(id).status, 'ok', 'no error on the connection');
    const st = db.prepare('SELECT status, detail FROM liability_status WHERE item_id = ?').get(id);
    assert.equal(st.status, 'unavailable');
    assert.match(st.detail, /not available for this bank/i);
  }
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM liabilities l JOIN accounts a ON a.id = l.account_id WHERE a.currency = 'CAD'`).get().n, 0);
  const detail = L.bankDetail([{ id: idOf('ns-card'), item_id: ns }]).get(idOf('ns-card'));
  assert.equal(detail.available, false);
});

test('an item linked without the product is never asked for it', async () => {
  feeds.set('tok-none', cadFeed('none', { products: ['transactions'] }));
  const none = addItem('tok-none', 'ACME Savings Bank');
  calls.liabilitiesGet.length = 0;
  const r = await syncAll({ only: [none], fresh: true });
  assert.equal(r.results[0].ok, true);
  assert.deepEqual(calls.liabilitiesGet, [], '/liabilities/get would add (and bill) the product');
  assert.equal(db.prepare('SELECT status FROM liability_status WHERE item_id = ?').get(none).status, 'unavailable');
});

test('a failure fetching liabilities keeps the last figures and doesn’t fail the sync', async () => {
  const f = feeds.get('tok-main');
  f.error = Object.assign(new Error('boom'), { isAxiosError: true, response: { status: 500, data: { error_code: 'INTERNAL_SERVER_ERROR' } } });
  const errors = [];
  const orig = console.error;
  console.error = (...a) => errors.push(a.join(' '));
  try {
    const r = await syncAll({ only: [MAIN], fresh: true });
    assert.equal(r.results[0].ok, true);
  } finally {
    console.error = orig;
    f.error = null;
  }
  assert.equal(db.prepare('SELECT status FROM liability_status WHERE item_id = ?').get(MAIN).status, 'error');
  assert.equal(acctRow('card-0002').apr, 22.99, 'yesterday’s rate stays');
  assert.equal(db.prepare('SELECT status FROM items WHERE id = ?').get(MAIN).status, 'ok');
});

test('a card the bank stops reporting on loses the bank’s figures but keeps typed ones', async () => {
  const f = feeds.get('tok-main');
  const card = idOf('card-0002');
  D.setTerms(card, { minimum_payment: 80 });
  f.liabilities = { credit: [], student: [STUDENT_LIABILITY], mortgage: [MORTGAGE_LIABILITY] };
  try {
    await syncAll({ only: [MAIN], fresh: true });
    const a = acctRow('card-0002');
    assert.deepEqual([a.apr, a.apr_source, a.minimum_payment, a.minimum_source, a.next_due_date], [null, null, 80, 'user', null]);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM liabilities WHERE account_id = ?').get(card).n, 0);
  } finally {
    f.liabilities = { credit: [CARD_LIABILITY], student: [STUDENT_LIABILITY], mortgage: [MORTGAGE_LIABILITY] };
    D.setTerms(card, { minimum_payment: null });
  }
  await syncAll({ only: [MAIN], fresh: true });
  assert.equal(acctRow('card-0002').apr, 22.99);
});
