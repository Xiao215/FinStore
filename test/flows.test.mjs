// Tests for investment flows (server/flows.js) and the readers that now use them.
//
// The classifier is tested first on rows alone, one shape per flow, each shaped
// the way a feed or one of the import scripts actually writes it. Then through
// the database: that classifying is idempotent, that a row inserted behind its
// back is classified before anything reads it, and that the defects the flows
// were introduced to fix stay fixed — a backdoor Roth counted twice against the
// IRA limit, a vest delivered as shares read as market return, a USD TFSA left
// out of TFSA room, and two currencies averaged into one cost pool.
//
// Every fixture lives in accounts this file creates, with dates pinned to 2026
// and every reader given an explicit as-of date, so nothing here depends on the
// wall clock or on what the demo seed happens to hold.
//
//   npm test
//
// No network, no Plaid keys, and the real ledger in data/ is never opened.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-flows-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';

const { seedDemo } = await import('../server/demo.js');
const F = await import('../server/flows.js');
const Ret = await import('../server/retirement.js');
const Reg = await import('../server/registered.js');
const T = await import('../server/tax.js');
const db = (await import('../server/db.js')).default;

seedDemo();
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

// ---------- the rules, on rows alone ----------

let seq = 0;
const row = (o) => ({
  id: `r${seq++}`, account_id: 1, date: '2026-03-02', type: 'cash', subtype: null, quantity: null, price: null,
  amount: 0, name: '', currency: 'USD', is_cash: 1, account_subtype: 'brokerage', account_name: 'Brokerage', ...o,
});
const decide = (rows) => {
  const f = F.decideFlows(rows);
  return rows.map((r) => f.get(r.id));
};
const one = (o) => decide([row(o)])[0];

test('contribution: new money in, including a paycheck seen only as the fund purchase', () => {
  assert.equal(one({ subtype: 'contribution', amount: -500, name: 'Roth IRA contribution' }), 'contribution');
  assert.equal(one({ subtype: 'deposit', amount: -4000, name: 'Electronic funds transfer received' }), 'contribution');
  // A workplace feed that sends only "Plan Contribution" as a buy.
  assert.equal(one({ type: 'buy', subtype: 'contribution', amount: 400, quantity: 4, price: 100, is_cash: 0 }), 'contribution');
  // The same paycheck sent both ways is one contribution, and the buy is what it bought.
  assert.deepEqual(decide([
    row({ subtype: 'contribution', amount: -400 }),
    row({ type: 'buy', subtype: 'contribution', amount: 400, quantity: 4, price: 100, is_cash: 0 }),
  ]), ['contribution', 'trade']);
  // A portal CSV import shape: a cash contribution and a same-day buy.
  assert.deepEqual(decide([
    row({ id: 'vgimp-2025-01-10-0-cash', subtype: 'contribution', amount: -400, quantity: -400, price: 1, name: 'Plan contribution (portal CSV import)' }),
    row({ id: 'vgimp-2025-01-10-0', type: 'buy', subtype: 'buy', amount: 400, quantity: 3.2, price: 125, is_cash: 0 }),
  ]), ['contribution', 'trade']);
});

test('withdrawal: money out, including a retirement distribution', () => {
  assert.equal(one({ subtype: 'withdrawal', amount: 2000 }), 'withdrawal');
  assert.equal(one({ subtype: 'distribution', amount: 1500, account_subtype: 'ira' }), 'withdrawal');
});

test('internal_transfer: a move inside the account, or a cash transfer the feed does not place', () => {
  // Fund to fund inside a 401(k): equal and opposite legs on one day.
  assert.deepEqual(decide([
    row({ type: 'transfer', subtype: 'transfer', is_cash: 0, quantity: -10, price: 100, amount: 1000, name: 'Fund to fund out' }),
    row({ type: 'transfer', subtype: 'transfer', is_cash: 0, quantity: 40, price: 25, amount: -1000, name: 'Fund to fund in' }),
  ]), ['internal_transfer', 'internal_transfer']);
  assert.equal(one({ subtype: 'transfer', amount: -300 }), 'internal_transfer');
});

test('in_kind: shares arriving without cash, and a stock-plan release', () => {
  // A vest or an account transfer: shares in, no twin.
  assert.equal(one({ type: 'transfer', subtype: 'transfer', is_cash: 0, quantity: 12, price: 150, amount: 0 }), 'in_kind');
  // A stock-plan release import: cash "value in" plus a same-day buy.
  assert.deepEqual(decide([
    row({ id: 'msimp-RB1-cash', subtype: 'contribution', amount: -1800, quantity: -1800, price: 1, name: 'Stock release RB1 (value in)' }),
    row({ id: 'msimp-RB1', type: 'buy', subtype: 'buy', amount: 1800, quantity: 12, price: 150, is_cash: 0, name: 'Stock release RB1 (net shares)' }),
  ]), ['in_kind', 'trade']);
  // Worth its market value, in the direction the shares moved.
  assert.equal(F.moneyIn(row({ type: 'transfer', is_cash: 0, quantity: 12, price: 150, amount: 0, flow: 'in_kind' })), 1800);
  assert.equal(F.moneyIn(row({ type: 'transfer', is_cash: 0, quantity: -12, price: 150, amount: 0, flow: 'in_kind' })), -1800);
  assert.equal(F.moneyIn(row({ subtype: 'contribution', amount: -1800, quantity: -1800, price: 1, flow: 'in_kind' })), 1800);
});

test('rollover_conversion: in-plan pairs, named conversions, and a backdoor leg with no name', () => {
  // A 401(k) portal's Source to Source pair: zero units, dollars only.
  const vg = { type: 'transfer', subtype: 'transfer', is_cash: 0, quantity: 0, price: 120, account_subtype: '401k' };
  assert.deepEqual(decide([
    row({ ...vg, amount: -400, name: 'Source to Source/Fund to Fund Transfer In' }),
    row({ ...vg, amount: 400, name: 'Source to Source/Fund to Fund Transfer Out' }),
  ]), ['rollover_conversion', 'rollover_conversion']);
  assert.equal(one({ subtype: 'contribution', amount: -7000, name: 'ROTH CONVERSION', account_subtype: 'roth' }), 'rollover_conversion');
  assert.equal(one({ subtype: 'deposit', amount: -52000, name: 'Direct rollover from prior plan', account_subtype: 'ira' }), 'rollover_conversion');
  // Out of a traditional IRA and into a Roth two days later, neither row saying
  // "conversion": still a conversion, and not a second contribution.
  assert.deepEqual(decide([
    row({ account_id: 1, account_subtype: 'ira', date: '2026-02-02', subtype: 'contribution', amount: -7000, name: 'Contribution' }),
    row({ account_id: 1, account_subtype: 'ira', date: '2026-02-04', subtype: 'transfer', amount: 7000, name: 'Transfer to ...0002' }),
    row({ account_id: 2, account_subtype: 'roth', date: '2026-02-06', subtype: 'deposit', amount: -7000, name: 'Transfer from ...0001' }),
  ]), ['contribution', 'rollover_conversion', 'rollover_conversion']);
  // A taxable brokerage is not a tax-advantaged place: a deposit there that
  // matches an IRA withdrawal is new money in the brokerage.
  assert.deepEqual(decide([
    row({ account_id: 1, account_subtype: 'ira', subtype: 'withdrawal', amount: 3000 }),
    row({ account_id: 2, account_subtype: 'brokerage', subtype: 'deposit', amount: -3000 }),
  ]), ['withdrawal', 'contribution']);
  // A TFSA withdrawal put back into another TFSA spends room again: only legs
  // the feed calls transfers are paired on the Canadian side.
  assert.deepEqual(decide([
    row({ account_id: 1, account_subtype: 'tfsa', currency: 'CAD', subtype: 'withdrawal', amount: 5000 }),
    row({ account_id: 2, account_subtype: 'tfsa', currency: 'CAD', subtype: 'contribution', amount: -5000 }),
  ]), ['withdrawal', 'contribution']);
  assert.deepEqual(decide([
    row({ account_id: 1, account_subtype: 'tfsa', currency: 'CAD', subtype: 'transfer', amount: 5000 }),
    row({ account_id: 2, account_subtype: 'brokerage', account_name: 'Wealthsimple TFSA', currency: 'CAD', subtype: 'transfer', amount: -5000 }),
  ]), ['rollover_conversion', 'rollover_conversion']);
});

test('income: dividends, interest, a cash-line dividend booked as a transfer, and plan credits', () => {
  assert.equal(one({ subtype: 'dividend', amount: -60 }), 'income');
  assert.equal(one({ subtype: 'interest', amount: -9 }), 'income');
  assert.equal(one({ subtype: 'long-term capital gain', amount: -120 }), 'income');
  // A fund paying out is a distribution IN; a retirement distribution goes OUT.
  assert.equal(one({ subtype: 'distribution', amount: -80 }), 'income');
  // The stock-plan import's dividend: a transfer on the cash line.
  assert.equal(one({ id: 'msimp-div-2026-03-02', type: 'transfer', subtype: 'transfer', amount: -12, name: 'XYZ cash dividend (net of withholding)' }), 'income');
  assert.equal(one({ subtype: 'deposit', amount: -1.51, name: 'Miscellaneous Credit to Forfeiture Account', account_subtype: '401k' }), 'income');
});

test('fee and trade', () => {
  assert.equal(one({ type: 'fee', subtype: 'account fee', amount: 25 }), 'fee');
  // A 401(k) recordkeeping fee: units sold to pay it.
  assert.equal(one({ type: 'fee', subtype: 'miscellaneous fee', is_cash: 0, quantity: -0.2, price: 125, amount: 25 }), 'fee');
  assert.equal(one({ subtype: 'tax withheld', amount: 3 }), 'fee');
  assert.equal(one({ type: 'buy', subtype: 'buy', is_cash: 0, quantity: 10, price: 50, amount: 500 }), 'trade');
  assert.equal(one({ type: 'sell', subtype: 'sell', is_cash: 0, quantity: -10, price: 55, amount: -550 }), 'trade');
  assert.equal(one({ type: 'buy', subtype: 'dividend reinvestment', is_cash: 0, quantity: 0.4, price: 50, amount: 20 }), 'trade');
  assert.equal(one({ type: 'transfer', subtype: 'split', is_cash: 0, quantity: 10, price: 0, amount: 0 }), 'trade');
});

// ---------- through the database ----------

const item = db.prepare(`INSERT INTO items (plaid_item_id, institution_name, institution_id, is_demo)
  VALUES ('test_flows_item', 'Test Broker', 'test_flows', 1)`).run().lastInsertRowid;
let acctSeq = 0;
const account = (name, subtype, currency = 'USD') => Number(db.prepare(`
  INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current)
  VALUES (?, ?, ?, 'investment', ?, ?, 0)`).run(item, `test_flows_acct_${acctSeq++}`, name, subtype, currency).lastInsertRowid);
let txSeq = 0;
const insert = (acct, o) => {
  const id = o.id || `test_flows_${txSeq++}`;
  db.prepare(`INSERT INTO investment_transactions (id, account_id, security_id, date, type, subtype, quantity, price, amount, fees, name, currency)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`).run(id, acct, o.security ?? null, o.date, o.type || 'cash', o.subtype ?? null,
    o.quantity ?? null, o.price ?? null, o.amount ?? 0, o.name || '', o.currency || 'USD');
  return id;
};
const flowOf = (id) => db.prepare('SELECT flow FROM investment_transactions WHERE id = ?').get(id).flow;

test('classifying is idempotent, and a row inserted behind its back is classified before it is read', () => {
  F.classifyInvestmentFlows();
  assert.equal(F.classifyInvestmentFlows(), 0, 'a second run with nothing new changes nothing');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM investment_transactions WHERE flow IS NULL').get().n, 0);
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM investment_transactions').get().n > 0);

  const acct = account('Idempotence Brokerage', 'brokerage');
  db.prepare("INSERT OR IGNORE INTO securities (id, ticker, name, type, close_price, currency) VALUES ('FLWX', 'FLWX', 'Flows test', 'equity', 50, 'USD')").run();
  const lone = insert(acct, { date: '2026-04-01', type: 'transfer', subtype: 'transfer', security: 'FLWX', quantity: 10, price: 50, name: 'Shares received' });
  assert.equal(flowOf(lone), null, 'nothing has classified it yet');
  F.flowRows(acct);
  assert.equal(flowOf(lone), 'in_kind', 'reading classifies it first');

  // Its twin arrives in the next sync: the pair is a move inside the account,
  // and the first leg is re-decided — which is why every run recomputes all rows.
  insert(acct, { date: '2026-04-01', type: 'transfer', subtype: 'transfer', security: 'FLWX', quantity: -10, price: 50, name: 'Shares moved' });
  F.classifyInvestmentFlows();
  assert.equal(flowOf(lone), 'internal_transfer');
});

test('a stock plan booking one Distribution row per grant for every vest is not read as money in', () => {
  // A stock-plan custodian shape: each month, sixteen "Distribution"
  // transfers of the same share count at different prices, adding up to many
  // times what the account holds. Read as vests, a $30k account would appear
  // to take in $1.2M in a year and report a huge phantom loss.
  const plan = account('Grant Plan', 'stock plan');
  db.prepare("INSERT OR IGNORE INTO securities (id, ticker, name, type, close_price, currency) VALUES ('GRTX', 'GRTX', 'Grant test', 'equity', 300, 'USD')").run();
  db.prepare('INSERT INTO holdings (account_id, security_id, quantity, value, currency) VALUES (?, ?, 100, 30000, ?)').run(plan, 'GRTX', 'USD');
  const ids = [];
  for (const d of ['2026-06-25', '2026-07-25', '2026-08-25']) {
    for (let g = 0; g < 16; g++) {
      ids.push(insert(plan, { date: d, type: 'transfer', subtype: 'transfer', security: 'GRTX', quantity: 14.037, price: 280 + g * 4, amount: -14.037 * (280 + g * 4), name: 'Distribution' }));
    }
  }
  F.classifyInvestmentFlows();
  assert.deepEqual([...new Set(ids.map(flowOf))], ['internal_transfer']);
  assert.deepEqual(F.externalFlows(plan), []);

  // The same rows against a holding they do account for are real deliveries.
  db.prepare('UPDATE holdings SET quantity = 700 WHERE account_id = ?').run(plan);
  F.classifyInvestmentFlows();
  assert.deepEqual([...new Set(ids.map(flowOf))], ['in_kind']);
});

test('performance counts shares delivered in kind as money in, and nets an in-plan conversion to nothing', () => {
  const plan = account('Stock Plan', 'stock plan');
  db.prepare("INSERT OR IGNORE INTO securities (id, ticker, name, type, close_price, currency) VALUES ('VSTX', 'VSTX', 'Vest test', 'equity', 150, 'USD')").run();
  insert(plan, { date: '2026-05-15', type: 'transfer', subtype: 'transfer', security: 'VSTX', quantity: 12, price: 150, name: 'Shares deposited' });
  insert(plan, { date: '2026-06-30', subtype: 'dividend', amount: -9, name: 'Dividend' });
  // Before flows this was left out — a vest read as 1,800 of market growth.
  assert.deepEqual(F.externalFlows(plan), [{ date: '2026-05-15', amount: 1800 }]);

  const k401 = account('Test 401(k)', '401k');
  insert(k401, { date: '2026-03-02', subtype: 'contribution', amount: -400, name: 'Plan Contribution' });
  insert(k401, { date: '2026-03-02', type: 'transfer', subtype: 'transfer', security: 'VSTX', quantity: 0, price: 120, amount: -400, name: 'Source to Source/Fund to Fund Transfer In' });
  insert(k401, { date: '2026-03-02', type: 'transfer', subtype: 'transfer', security: 'VSTX', quantity: 0, price: 120, amount: 400, name: 'Source to Source/Fund to Fund Transfer Out' });
  // A paycheck reported only as the purchase is money in too — it used to be growth.
  insert(k401, { date: '2026-03-16', type: 'buy', subtype: 'contribution', security: 'VSTX', quantity: 4, price: 100, amount: 400, name: 'Plan Contribution' });
  // Money rolled in from an old plan crosses this account's edge.
  insert(k401, { date: '2026-04-01', subtype: 'deposit', amount: -20000, name: 'Rollover from prior plan' });
  assert.deepEqual(F.externalFlows(k401), [
    { date: '2026-03-02', amount: 400 },
    { date: '2026-03-16', amount: 400 },
    { date: '2026-04-01', amount: 20000 },
  ]);
});

test('a backdoor Roth is counted once against the IRA limit, not twice', () => {
  const trad = account('Test Traditional IRA', 'ira');
  const roth = account('Test Roth IRA', 'roth');
  insert(trad, { date: '2026-02-02', subtype: 'contribution', amount: -7000, name: 'Contribution' });
  insert(trad, { date: '2026-02-04', subtype: 'transfer', amount: 7000, name: 'Transfer to ...0002' });
  insert(roth, { date: '2026-02-05', subtype: 'deposit', amount: -7000, name: 'Transfer from ...0001' });
  // A second year's conversion that says so in its name.
  insert(trad, { date: '2026-03-02', subtype: 'contribution', amount: -500, name: 'Contribution' });
  insert(roth, { date: '2026-03-03', subtype: 'contribution', amount: -500, name: 'ROTH CONVERSION' });

  const st = Ret.contributionStatus({ asOf: '2026-10-01' });
  const row = (id) => st.accounts.find((a) => a.accountId === id);
  assert.equal(row(trad).total, 7500, 'the contributions count, in the account they went into');
  assert.equal(row(roth).total, 0, 'the conversions arriving in the Roth are not contributions');
});

test('a TFSA held in US dollars is tracked, and its contributions are named rather than converted', () => {
  Reg.saveConfig({ year: 2026, startingRoom: { tfsa: { amount: 20000, asOf: '2026-01-01' } } });
  try {
    const bucket = () => Reg.registeredStatus({ asOf: '2026-10-01' }).buckets.find((b) => b.key === 'tfsa');
    const before = bucket();
    const usd = account('Questrade TFSA USD', 'tfsa', 'USD');
    insert(usd, { date: '2026-05-01', subtype: 'contribution', amount: -1000, name: 'Contribution', currency: 'USD' });

    const b = bucket();
    const acct = b.accounts.find((a) => a.accountId === usd);
    assert.ok(acct, 'the USD account is in the TFSA bucket — it used to be ignored');
    assert.equal(acct.currency, 'USD');
    assert.equal(acct.contributed, 1000, 'in its own currency');
    assert.equal(b.contributed, before.contributed, 'and kept out of the C$ total, which has no rate to convert it at');
    assert.deepEqual(b.foreignContributions, [{ currency: 'USD', contributed: 1000, accounts: ['Questrade TFSA USD'] }]);
    assert.equal(b.upperBound, true, 'so the room left is a ceiling');
    assert.ok(b.caveats.some((c) => c.includes('USD 1,000') && /exchange rates/.test(c)), 'and the card says why');
  } finally {
    Reg.saveConfig({ startingRoom: { tfsa: null } });
  }
});

test('the cost pool keeps the same ticker in two currencies apart', () => {
  const acct = account('Test Non-Registered', 'non-registered', 'CAD');
  const sec = db.prepare('INSERT OR IGNORE INTO securities (id, ticker, name, type, close_price, currency) VALUES (?, ?, ?, ?, 1, ?)');
  sec.run('DUAL-CA', 'DUAL', 'Dual-listed (Toronto)', 'equity', 'CAD');
  sec.run('DUAL-US', 'DUAL', 'Dual-listed (New York)', 'equity', 'USD');
  insert(acct, { date: '2025-02-03', type: 'buy', subtype: 'buy', security: 'DUAL-CA', quantity: 100, price: 10, amount: 1000, currency: 'CAD' });
  insert(acct, { date: '2025-02-04', type: 'buy', subtype: 'buy', security: 'DUAL-US', quantity: 100, price: 20, amount: 2000, currency: 'USD' });
  insert(acct, { date: '2025-06-02', type: 'sell', subtype: 'sell', security: 'DUAL-CA', quantity: -50, price: 15, amount: -750, currency: 'CAD' });
  const hold = db.prepare('INSERT OR REPLACE INTO holdings (account_id, security_id, quantity, value, cost_basis, currency) VALUES (?, ?, ?, ?, NULL, ?)');
  hold.run(acct, 'DUAL-CA', 50, 50, 'CAD');
  hold.run(acct, 'DUAL-US', 100, 100, 'USD');

  const s = T.taxSummary({ country: 'CA', year: 2025, asOf: '2026-03-01' });
  const x = s.gains.securities.find((g) => g.ticker === 'DUAL');
  assert.ok(x, 'the sale appears');
  assert.equal(x.currency, 'CAD');
  const [sell] = x.sells;
  // C$10 a unit, not the C$10 and US$20 averaged into a "15".
  assert.equal(sell.cost, 500);
  assert.equal(sell.gain, 250);
});

test('a stock plan dividend booked as a transfer is income for the tax helper, named by its description', () => {
  const acct = account('Test Stock Plan', 'brokerage');
  db.prepare("INSERT OR IGNORE INTO securities (id, ticker, name, type, close_price, currency) VALUES ('CUR:USD-T', 'CUR:USD', 'US Dollar', 'cash', 1, 'USD')").run();
  insert(acct, { date: '2025-09-15', type: 'transfer', subtype: 'transfer', security: 'CUR:USD-T', quantity: 30, price: 1, amount: -30, name: 'XYZ cash dividend (net of withholding)' });
  const s = T.taxSummary({ country: 'US', year: 2025, asOf: '2026-03-01' });
  const g = s.income.groups.find((x) => x.kind === 'dividends' && x.payee === 'XYZ cash dividend (net of withholding)');
  assert.ok(g, 'the dividend is seen');
  assert.equal(g.total, 30);
});
