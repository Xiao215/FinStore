// Tests for the getting-ready-to-file helper.
//
// Most of what's worth asserting here is a rule someone gets wrong in April: the
// CRA's average cost pools every non-registered account holding a security; a
// loss bought back inside 30 days isn't a loss yet; a lot sold on its first
// anniversary is still short-term; nothing inside a TFSA or an IRA is reported;
// and a yearly figure FinStore doesn't have is null, not last year's.
//
// The fixtures are trades in tickers the demo never touches, in accounts this
// file creates, so every assertion is scoped to them and survives the next edit
// to demo.js.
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
const T = await import('../server/tax.js');
const db = (await import('../server/db.js')).default;

seedDemo();

process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

// ---------- fixtures ----------

const item = db.prepare(`INSERT INTO items (plaid_item_id, institution_name, institution_id, is_demo)
  VALUES ('test_tax_item', 'Test Broker', 'test_broker', 1)`).run().lastInsertRowid;
let acctSeq = 0;
const account = (name, subtype, currency) => db.prepare(`
  INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current)
  VALUES (?, ?, ?, 'investment', ?, ?, 0)`).run(item, `test_tax_acct_${acctSeq++}`, name, subtype, currency).lastInsertRowid;

const security = (ticker, currency, type = 'equity') => db.prepare(
  'INSERT OR IGNORE INTO securities (id, ticker, name, type, close_price, currency) VALUES (?, ?, ?, ?, 1, ?)',
).run(ticker, ticker, `${ticker} test security`, type, currency);

let txSeq = 0;
// Plaid's conventions: a sell's quantity is negative and its cash amount is
// negative (money credited).
const trade = (acct, date, ticker, type, qty, price, currency) => db.prepare(`
  INSERT INTO investment_transactions (id, account_id, security_id, date, type, subtype, quantity, price, amount, fees, name, currency)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`).run(
  `test_tax_${txSeq++}`, acct, ticker, date, type, type,
  type === 'sell' ? -qty : qty, price, type === 'sell' ? -qty * price : qty * price, `${type} ${ticker}`, currency);
const holding = (acct, ticker, qty, currency) => db.prepare(
  'INSERT OR REPLACE INTO holdings (account_id, security_id, quantity, value, cost_basis, currency) VALUES (?, ?, ?, ?, NULL, ?)',
).run(acct, ticker, qty, qty, currency);
const cashIn = (acct, date, subtype, amount, currency, ticker = null) => db.prepare(`
  INSERT INTO investment_transactions (id, account_id, security_id, date, type, subtype, quantity, price, amount, fees, name, currency)
  VALUES (?, ?, ?, ?, 'cash', ?, NULL, NULL, ?, 0, ?, ?)`).run(`test_tax_${txSeq++}`, acct, ticker, date, subtype, -amount, subtype, currency);

const AS_OF = '2026-03-01';
const sec = (s, key) => s.gains.securities.find((x) => x.key === key);

// ---------- Canada: average cost ----------

const cadA = account('Questrade Margin', 'non-registered', 'CAD');
const cadB = account('Scotia iTRADE Cash', 'brokerage', 'CAD');
const tfsa = account('Questrade TFSA', 'tfsa', 'CAD');
security('ACBX.TO', 'CAD');

test('ACB is an average across every non-registered account holding the security', () => {
  // 100 at $10 in one account, 100 at $14 in another: one pool of 200 at $12.
  trade(cadA, '2025-02-03', 'ACBX.TO', 'buy', 100, 10, 'CAD');
  trade(cadB, '2025-03-03', 'ACBX.TO', 'buy', 100, 14, 'CAD');
  // A TFSA buy of the same ETF is outside the pool and must not pull the average.
  trade(tfsa, '2025-03-10', 'ACBX.TO', 'buy', 100, 30, 'CAD');
  // A partial sell from the FIRST account still uses the pooled $12, not its own $10.
  trade(cadA, '2025-06-02', 'ACBX.TO', 'sell', 50, 15, 'CAD');
  holding(cadA, 'ACBX.TO', 50, 'CAD');
  holding(cadB, 'ACBX.TO', 100, 'CAD');
  holding(tfsa, 'ACBX.TO', 100, 'CAD');

  const s = T.taxSummary({ country: 'CA', year: 2025, asOf: AS_OF });
  const x = sec(s, 'ACBX.TO');
  assert.ok(x, 'the security with a sale appears');
  assert.equal(x.sells.length, 1);
  const [sell] = x.sells;
  assert.equal(sell.proceeds, 750);
  assert.equal(sell.cost, 600);
  assert.equal(sell.gain, 150);
  assert.equal(sell.flag, null);
  // What's left: 150 units at the same $12 average.
  const after = x.events.find((e) => e.kind === 'sell');
  assert.equal(after.unitsAfter, 150);
  assert.equal(after.acbAfter, 1800);
  assert.ok(!x.accounts.includes('Questrade TFSA'));
  assert.equal(s.gains.inclusionRate, 0.5);
});

test('shares held before the feed begins make the cost unknown, and the sale is left out', () => {
  const acct = account('Old Broker', 'non-registered', 'CAD');
  security('OLDX.TO', 'CAD');
  // Holds 80 now; the feed shows one buy of 30 and a sell of 50 — so 100 were
  // there before anything FinStore can see.
  trade(acct, '2025-04-01', 'OLDX.TO', 'buy', 30, 20, 'CAD');
  trade(acct, '2025-05-01', 'OLDX.TO', 'sell', 50, 25, 'CAD');
  holding(acct, 'OLDX.TO', 80, 'CAD');
  const s = T.taxSummary({ country: 'CA', year: 2025, asOf: AS_OF });
  const [sell] = sec(s, 'OLDX.TO').sells;
  assert.equal(sell.cost, null);
  assert.equal(sell.gain, null);
  assert.match(sell.unknownReason, /before FinStore/);
  assert.ok(s.gains.excluded.some((e) => e.security === 'OLDX.TO'));
});

test('a loss bought back within 30 days is flagged as a possible superficial loss', () => {
  const acct = account('Superficial Margin', 'non-registered', 'CAD');
  security('SUPL.TO', 'CAD');
  security('FINE.TO', 'CAD');
  trade(acct, '2025-01-10', 'SUPL.TO', 'buy', 10, 100, 'CAD');
  trade(acct, '2025-04-01', 'SUPL.TO', 'sell', 10, 80, 'CAD');
  // Bought back three weeks later — in the TFSA, the worst case — and still held.
  trade(tfsa, '2025-04-22', 'SUPL.TO', 'buy', 10, 82, 'CAD');
  holding(tfsa, 'SUPL.TO', 10, 'CAD');
  // Control: the same loss, bought back 45 days later.
  trade(acct, '2025-01-10', 'FINE.TO', 'buy', 10, 100, 'CAD');
  trade(acct, '2025-04-01', 'FINE.TO', 'sell', 10, 80, 'CAD');
  trade(acct, '2025-05-16', 'FINE.TO', 'buy', 10, 82, 'CAD');
  holding(acct, 'FINE.TO', 10, 'CAD');

  const s = T.taxSummary({ country: 'CA', year: 2025, asOf: AS_OF });
  const flagged = sec(s, 'SUPL.TO').sells[0];
  assert.equal(flagged.gain, -200);
  assert.equal(flagged.flag?.kind, 'superficial');
  assert.deepEqual(flagged.flag.dates, ['2025-04-22']);
  assert.match(flagged.flag.text, /Questrade TFSA/);
  assert.equal(sec(s, 'FINE.TO').sells[0].flag, null);
});

// ---------- US: FIFO ----------

const usd = account('Schwab Individual', 'brokerage', 'USD');
const roth = account('Schwab Roth IRA', 'roth', 'USD');

test('FIFO splits one sale into long-term and short-term lots', () => {
  security('FIFO', 'USD');
  trade(usd, '2024-01-10', 'FIFO', 'buy', 10, 100, 'USD');
  trade(usd, '2025-03-03', 'FIFO', 'buy', 10, 150, 'USD');
  trade(usd, '2025-06-02', 'FIFO', 'sell', 15, 200, 'USD');
  holding(usd, 'FIFO', 5, 'USD');
  const s = T.taxSummary({ country: 'US', year: 2025, asOf: AS_OF });
  const [sell] = sec(s, 'FIFO').sells;
  // First ten at $100 (held > 1 year), then five of the $150 lot.
  assert.equal(sell.cost, 1750);
  assert.equal(sell.gain, 1250);
  assert.equal(sell.longTerm, 1000);
  assert.equal(sell.shortTerm, 250);
  assert.equal(sell.term, 'mixed');
  assert.deepEqual(sell.lots.map((l) => l.acquired), ['2024-01-10', '2025-03-03']);
});

test('a sale on the first anniversary is still short-term; the day after is long-term', () => {
  security('ANNV', 'USD');
  security('ANNW', 'USD');
  trade(usd, '2024-05-10', 'ANNV', 'buy', 1, 100, 'USD');
  trade(usd, '2025-05-10', 'ANNV', 'sell', 1, 120, 'USD');
  trade(usd, '2024-05-10', 'ANNW', 'buy', 1, 100, 'USD');
  trade(usd, '2025-05-11', 'ANNW', 'sell', 1, 120, 'USD');
  const s = T.taxSummary({ country: 'US', year: 2025, asOf: AS_OF });
  assert.equal(sec(s, 'ANNV').sells[0].term, 'short');
  assert.equal(sec(s, 'ANNW').sells[0].term, 'long');
});

test('a loss with a repurchase inside 30 days is flagged as a possible wash sale, even in an IRA', () => {
  security('WASH', 'USD');
  security('NOWS', 'USD');
  trade(usd, '2025-02-03', 'WASH', 'buy', 5, 300, 'USD');
  trade(usd, '2025-07-01', 'WASH', 'sell', 5, 250, 'USD');
  trade(roth, '2025-07-20', 'WASH', 'buy', 5, 255, 'USD');
  holding(roth, 'WASH', 5, 'USD');
  // Control: bought shortly before and sold in full, nothing bought after — the
  // earlier buy IS the shares sold, not a replacement.
  trade(usd, '2025-06-20', 'NOWS', 'buy', 5, 300, 'USD');
  trade(usd, '2025-07-01', 'NOWS', 'sell', 5, 250, 'USD');
  const s = T.taxSummary({ country: 'US', year: 2025, asOf: AS_OF });
  const w = sec(s, 'WASH').sells[0];
  assert.equal(w.gain, -250);
  assert.equal(w.flag?.kind, 'wash');
  assert.match(w.flag.text, /Schwab Roth IRA/);
  assert.equal(sec(s, 'NOWS').sells[0].flag, null);
  assert.ok(s.gains.totals.USD.flaggedLosses <= -250);
});

// ---------- sheltered accounts ----------

test('nothing inside a TFSA, RRSP, Roth or HSA is counted as income or gains', () => {
  const hsa = account('Test HSA', 'hsa', 'USD');
  const rrspByName = account('Wealthsimple RRSP Managed', 'brokerage', 'CAD');
  security('SHLT', 'USD');
  trade(roth, '2025-02-03', 'SHLT', 'buy', 10, 50, 'USD');
  trade(roth, '2025-08-01', 'SHLT', 'sell', 10, 90, 'USD');
  cashIn(roth, '2025-03-15', 'dividend', 777.77, 'USD', 'SHLT');
  cashIn(hsa, '2025-03-15', 'interest', 333.33, 'USD');
  cashIn(tfsa, '2025-03-15', 'dividend', 444.44, 'CAD', 'ACBX.TO');
  // Registered only by its name, the way most Canadian brokers report it.
  cashIn(rrspByName, '2025-03-15', 'dividend', 555.55, 'CAD', 'ACBX.TO');
  // And one taxable dividend, which must be counted.
  cashIn(usd, '2025-03-15', 'qualified dividend', 123.45, 'USD', 'FIFO');

  for (const country of ['CA', 'US']) {
    const s = T.taxSummary({ country, year: 2025, asOf: AS_OF });
    assert.equal(sec(s, 'SHLT'), undefined, `${country}: no gains from a Roth`);
    const amounts = s.income.groups.map((g) => g.total);
    for (const n of [777.77, 333.33, 444.44, 555.55]) assert.ok(!amounts.includes(n), `${country}: ${n} is sheltered`);
    const taxable = s.income.groups.find((g) => g.payee === 'FIFO' && g.kind === 'dividends');
    assert.equal(taxable?.total, 123.45);
    assert.ok(s.sheltered.includes('Wealthsimple RRSP Managed'));
  }
  assert.equal(T.taxSummary({ country: 'US', year: 2025, asOf: AS_OF }).income.groups.find((g) => g.payee === 'FIFO').slip, '1099-DIV');
});

// ---------- dates ----------

test('a deadline on a weekend moves to the Monday', () => {
  assert.equal(T.shiftForWeekend('2028-04-30'), '2028-05-01'); // Sunday
  assert.equal(T.shiftForWeekend('2028-04-15'), '2028-04-17'); // Saturday
  assert.equal(T.shiftForWeekend('2027-04-15'), '2027-04-15'); // Thursday
  assert.equal(T.filingDeadline('CA', 2027), '2028-05-01');
  assert.equal(T.filingDeadline('US', 2027), '2028-04-17');
  const ca = T.keyDates('CA', 2027, '2027-06-01');
  const filing = ca.find((d) => d.key === 'filing');
  assert.equal(filing.shifted, true);
  assert.equal(filing.official, '2028-04-30');
  assert.match(filing.note, /holiday/);
  // The RRSP date is the registered module's own, weekend rule included.
  assert.equal(ca.find((d) => d.key === 'rrsp').date, '2028-02-29');
  const us = T.keyDates('US', 2026, '2026-06-01');
  assert.deepEqual(us.filter((d) => /^q\d$/.test(d.key)).map((d) => d.date),
    ['2026-04-15', '2026-06-15', '2026-09-15', '2027-01-15']);
});

test('the default year is last year until the filing deadline, then this year', () => {
  assert.equal(T.defaultTaxYear('CA', '2026-01-02'), 2025);
  assert.equal(T.defaultTaxYear('CA', '2026-04-30'), 2025);
  assert.equal(T.defaultTaxYear('CA', '2026-05-01'), 2026);
  assert.equal(T.defaultTaxYear('US', '2026-04-15'), 2025);
  assert.equal(T.defaultTaxYear('US', '2026-04-16'), 2026);
  // A shifted deadline holds the old year one day longer.
  assert.equal(T.defaultTaxYear('CA', '2028-05-01'), 2027);
  assert.equal(T.defaultTaxYear('CA', '2028-05-02'), 2028);
  const s = T.taxSummary({ country: 'CA', asOf: '2026-03-15' });
  assert.equal(s.year, 2025);
  assert.equal(s.ytd, false);
});

// ---------- figures ----------

test('a figure FinStore does not have stays null, and a year past the table is all null', () => {
  const ca = T.figuresFor('CA', 2026);
  const med = ca.list.find((f) => f.key === 'medicalFixed');
  assert.equal(med.published, null);
  assert.equal(med.value, null);
  assert.equal(med.basis, null);
  // Not borrowed from 2025.
  assert.equal(T.figuresFor('CA', 2025).values.medicalFixed, 2834);

  const later = T.figuresFor('US', 2031);
  assert.equal(later.verified, false);
  assert.ok(later.list.every((f) => f.value === null));
  const s = T.taxSummary({ country: 'US', year: 2025, asOf: AS_OF });
  assert.equal(s.itemised.standard.single, 15750);

  // Someone's own figure is used, and clearing it goes back to null — not to 0.
  T.saveFigure({ country: 'CA', year: 2026, key: 'medicalFixed', value: 2900 });
  assert.equal(T.figuresFor('CA', 2026).values.medicalFixed, 2900);
  assert.equal(T.figuresFor('CA', 2026).list.find((f) => f.key === 'medicalFixed').basis, 'yours');
  T.saveFigure({ country: 'CA', year: 2026, key: 'medicalFixed', value: null });
  assert.equal(T.figuresFor('CA', 2026).values.medicalFixed, null);

  // An unknown inclusion rate leaves the taxable part unknown rather than zero.
  T.saveFigure({ country: 'CA', year: 2031, key: 'medicalFixed', value: 3000 });
  assert.equal(T.figuresFor('CA', 2031).values.inclusionRate, null);
  // A rate typed as a percentage is stored as one.
  T.saveFigure({ country: 'US', year: 2031, key: 'medicalFloor', value: 7.5 });
  assert.equal(T.figuresFor('US', 2031).values.medicalFloor, 0.075);
  assert.throws(() => T.saveFigure({ country: 'US', year: 2031, key: 'madeUp', value: 1 }), /Unknown figure/);
});

// ---------- checklist and export ----------

test('ticks are kept per country and year', () => {
  const before = T.taxSummary({ country: 'CA', year: 2025, asOf: AS_OF }).checklist;
  const first = before.items.find((i) => i.likely);
  T.setTick({ country: 'CA', year: 2025, id: first.id, done: true });
  const after = T.taxSummary({ country: 'CA', year: 2025, asOf: AS_OF }).checklist;
  assert.equal(after.done, before.done + 1);
  assert.equal(after.items.find((i) => i.id === first.id).done, true);
  assert.equal(T.taxSummary({ country: 'CA', year: 2026, asOf: '2026-09-01' }).checklist.items.find((i) => i.id === first.id)?.done ?? false, false);
  T.setTick({ country: 'CA', year: 2025, id: first.id, done: false });
  assert.equal(T.taxSummary({ country: 'CA', year: 2025, asOf: AS_OF }).checklist.done, before.done);
});

test('the CSV carries every section, and never mixes currencies in one cell', () => {
  const rows = T.taxCsvRows(T.taxSummary({ country: 'CA', year: 2025, asOf: AS_OF }));
  const sections = new Set(rows.map((r) => r.section));
  for (const s of ['About', 'Capital gains', 'Checklist', 'Figures used']) assert.ok(sections.has(s), s);
  for (const r of rows) assert.ok(['', 'CAD', 'USD'].includes(r.currency));
});
