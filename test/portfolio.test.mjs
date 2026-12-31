// Regression tests for the look-through analysis.
//
// The demo seed is the fixture that matters most here: it holds VTI, VOO and
// FXAIX across three different accounts, which is the exact case the module
// exists for — three line items that look like three decisions and are largely
// one. If that finding ever stops being made, or starts being made in stronger
// words than the data supports, this file fails.
//
// Everything the module refuses to say is asserted as carefully as what it says.
// A blended expense ratio quoted over a third of a portfolio, a ticker sorted
// into "stocks" because its name looked like a fund's, or an overlap given a
// percentage nobody can source would all read as confident and all be wrong.
//
// Cases the seed cannot show — an unrecognised ticker, a portfolio that is
// mostly cash, one holding on its own — get their own accounts in currencies the
// seed never touches, so no assertion below depends on a demo total.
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
const P = await import('../server/portfolio.js');
const db = (await import('../server/db.js')).default;

seedDemo();

process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const round2 = (n) => Math.round(n * 100) / 100;
const labels = (xs) => xs.map((x) => x.label).sort();
const slice = (a, key) => a.mix.find((m) => m.key === key);

// An account of this file's own, in a currency the seed never uses, holding
// exactly what the case under test is about. Each fixture is torn down again so
// the next test sees the same database this one did.
const testItem = db.prepare(`
  INSERT INTO items (plaid_item_id, access_token, institution_name, institution_id, is_demo)
  VALUES ('test_portfolio', NULL, 'Test Broker', 'test', 1)`).run().lastInsertRowid;

let seq = 0;
function fixture(currency, rows) {
  const n = ++seq;
  const account = db.prepare(`
    INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current)
    VALUES (?, ?, ?, 'investment', 'brokerage', ?, 0)`)
    .run(testItem, `test_acct_${n}`, `Test account ${n}`, currency).lastInsertRowid;
  for (const [id, value, opts = {}] of rows) {
    const cash = id.startsWith('CUR:');
    db.prepare('INSERT OR REPLACE INTO securities (id, ticker, name, type, close_price, currency) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, opts.untickered || cash ? null : id, opts.name || id, opts.type || (cash ? 'cash' : 'etf'), 1, currency);
    db.prepare('INSERT OR REPLACE INTO holdings (account_id, security_id, quantity, value, cost_basis, currency) VALUES (?, ?, ?, ?, ?, ?)')
      .run(account, id, value, value, null, currency);
  }
  return account;
}
const drop = (account) => db.prepare('DELETE FROM accounts WHERE id = ?').run(account);

test('the demo holds the S&P 500 three times, and the module says so in those words', () => {
  const a = P.portfolioAnalysis({ currency: 'USD' });
  assert.equal(a.available, true);

  const f = a.overlap.findings[0];
  assert.deepEqual(labels(f.holdings), ['FXAIX', 'VOO', 'VTI'], 'all three funds belong to one finding');
  // One finding rather than three: the same discovery told once.
  assert.equal(a.overlap.findings.length, 1);
  assert.match(f.statement, /VOO and FXAIX track the S&P 500/);
  assert.match(f.statement, /VTI holds the entire US stock market/);
  assert.equal(round2(f.value), round2(f.holdings.reduce((s, h) => s + h.value, 0)));
  assert.ok(f.share > 70 && f.share < 75, 'and how much of the portfolio it is');

  // What it must never say. There is no constituent data behind any of this, so
  // any figure describing how alike two funds are would be invented.
  assert.equal(/%/.test(f.statement), false, 'no overlap percentage — the weights are not knowable from here');
  assert.equal(/identical|duplicate|the same fund|same thing/i.test(f.statement), false);

  // The funds sit in three separate accounts, which is why this is invisible on
  // every other view — so the finding carries the accounts with it.
  assert.deepEqual(
    f.holdings.map((h) => h.accounts.length),
    f.holdings.map(() => 1),
  );
  assert.ok(f.holdings.some((h) => h.accounts[0] === 'Fidelity HSA'), 'including the one nobody thinks of as a portfolio');

  // Funds that hold different markets stay out of it.
  assert.equal(labels(f.holdings).includes('VXUS'), false, 'ex-US stocks are not the US market');
  assert.equal(labels(f.holdings).includes('BND'), false, 'and bonds are not stocks');
});

test('a ticker the table does not cover is reported as unknown, never guessed from its type', () => {
  // ARKK is a real, well-known ETF that is deliberately absent from the table —
  // an actively managed fund tracks no published market, so there is nothing
  // honest to say about what it overlaps with. The 401(k) trust beside it has no
  // ticker at all, which is the other half of the same problem.
  const acct = fixture('EUR', [
    ['VTI', 6000],
    ['ARKK', 3000],
    ['TRUST:LIFEPATH', 1000, { untickered: true, name: 'BlackRock LifePath 2050 Q', type: 'mutual fund' }],
  ]);
  try {
    const a = P.portfolioAnalysis({ currency: 'EUR' });
    assert.equal(a.available, true);
    // Phase 3C: the untickered trust is a target-date fund ("LifePath 2050"),
    // which the securities master places as a blend of stocks and bonds from
    // its name — so it is no longer unknown. ARKK still is: an `etf` type says
    // nothing about what the fund holds.
    assert.deepEqual(labels(a.overlap.unknown), ['ARKK']);
    assert.equal(a.overlap.classifiedCount, 1);
    assert.deepEqual(a.overlap.findings, [], 'one fund holding one market is not an overlap');
    assert.deepEqual(a.unclassified, { count: 1, value: 3000, share: 30 }, 'and how much is not classified is said');

    // ARKK lands in its own slice at full value. An `etf` type is a wrapper,
    // not an exposure — folding it into stocks would be a guess wearing the
    // same colour as a fact. The target-date fund is its own blended slice:
    // its split moves every year and FinStore doesn't know this year's.
    assert.equal(slice(a, 'unknown').value, 3000);
    assert.equal(slice(a, 'unknown').share, 30);
    assert.equal(slice(a, 'blended').value, 1000);
    assert.equal(slice(a, 'equity').value, 6000);
    assert.equal(a.coverage.exposure.share, 60);

    // The mix always adds back up to the portfolio, whatever it could classify.
    const summed = a.mix.reduce((s, m) => s + m.value, 0);
    assert.ok(Math.abs(summed - a.total) < 0.02, 'no value goes missing between the slices');
  } finally { drop(acct); }
});

test('cash is left out of the positions and reported on its own terms', () => {
  // Cash as the biggest single line, which is common after a house sale or a
  // rollover, and which must not be named the largest position: it is not a bet
  // on anything, and calling it a concentration risk would be a false alarm.
  const acct = fixture('GBP', [['CUR:GBP', 7000], ['VTI', 2000], ['BND', 1000]]);
  try {
    const a = P.portfolioAnalysis({ currency: 'GBP' });
    assert.equal(a.concentration.top.label, 'VTI', 'the largest POSITION, not the largest line');
    assert.equal(a.concentration.positions, 2, 'cash is not a position');
    assert.equal(a.concentration.flagged, false, '20% of the portfolio is under the threshold');
    // Still a fact about the portfolio, and still reported.
    assert.equal(a.concentration.cash.value, 7000);
    assert.equal(a.concentration.cash.share, 70);
    assert.equal(slice(a, 'cash').value, 7000);
  } finally { drop(acct); }

  // The same holding across two accounts is one exposure — the demo's dollar
  // cash sits in a brokerage and an HSA, and adds up to one figure.
  const usd = P.portfolioAnalysis({ currency: 'USD' });
  assert.equal(usd.concentration.cash.value, round2(1243.5 + 312.8));
  assert.equal(usd.concentration.top.label, 'VTI');
  assert.equal(usd.concentration.top.diversified, true, 'a broad fund over the threshold is not a single-company bet');
});

test('fee coverage under the threshold suppresses the blended figure but not the funds behind it', () => {
  const acct = fixture('CHF', [['VTI', 2000], ['ARKK', 4000], ['QQQ', 1000]]);
  try {
    const a = P.portfolioAnalysis({ currency: 'CHF' });
    // 3000 of 7000 has a published ratio — the missing 4000 could be charging
    // 1% or 0.02%, and both would produce the same blended number.
    assert.equal(a.coverage.fees.share, 42.86);
    assert.equal(a.coverage.fees.enough, false);
    assert.equal(a.fees.suppressed, true);
    assert.equal(a.fees.blendedPct, null, 'a blended ratio over 43% of a portfolio is not a blended ratio');
    assert.equal(a.fees.annualCost, null, 'and the same claim in dollars is the same claim');
    // Not a dead end: what it does know is still itemised, with the gap named.
    assert.deepEqual(labels(a.fees.funds), ['QQQ', 'VTI']);
    assert.deepEqual(labels(a.fees.uncovered), ['ARKK']);
  } finally { drop(acct); }

  // The demo is covered well enough to state one, and it is stated in both a
  // percentage and the money it costs in a year.
  const a = P.portfolioAnalysis({ currency: 'USD' });
  assert.equal(a.fees.suppressed, false);
  assert.ok(a.coverage.fees.share > 60);
  assert.ok(a.fees.blendedPct > 0 && a.fees.blendedPct < 0.1, 'an index portfolio, priced like one');
  assert.equal(a.fees.annualCost, round2(a.fees.funds.reduce((s, f) => s + f.annualCost, 0)));
  assert.ok(a.notes.some((n) => /factsheet or prospectus is the authority/.test(n)));
});

test('a portfolio with one position in it has nothing to compare, and says so', () => {
  const single = fixture('AUD', [['VTI', 5000], ['CUR:AUD', 400]]);
  try {
    const a = P.portfolioAnalysis({ currency: 'AUD' });
    assert.equal(a.available, false);
    assert.match(a.reason, /only one position/);
    assert.equal(a.total, 5400, 'the total is still true, it just answers nothing');
  } finally { drop(single); }

  const allCash = fixture('JPY', [['CUR:JPY', 900]]);
  try {
    const a = P.portfolioAnalysis({ currency: 'JPY' });
    assert.equal(a.available, false);
    assert.match(a.reason, /nothing but cash/);
  } finally { drop(allCash); }

  const none = P.portfolioAnalysis({ currency: 'NZD' });
  assert.equal(none.available, false);
  assert.match(none.reason, /no holdings/);
});

test('two all-in-one funds are one finding, and a balanced fund counts at its published mix', () => {
  const a = P.portfolioAnalysis({ currency: 'CAD' });
  const f = a.overlap.findings[0];
  assert.deepEqual(labels(f.holdings), ['VEQT.TO', 'XGRO.TO'], 'the exchange suffix must not hide a known fund');
  assert.match(f.statement, /VEQT\.TO and XGRO\.TO both hold the same global stock and bond markets/);

  // XGRO's fifth in bonds is the published point of the fund, not an inference
  // about its holdings — and the note says which figure is being counted.
  const xgro = f.holdings.find((h) => h.label === 'XGRO.TO');
  assert.equal(slice(a, 'bonds').value, round2(xgro.value * 0.2));
  assert.equal(slice(a, 'equity').value, round2(a.total - a.concentration.cash.value - xgro.value * 0.2));
  assert.ok(a.notes.some((n) => /published target mix/.test(n)));
  assert.ok(a.notes.some((n) => /management expense ratio/.test(n)), 'an MER and a US expense ratio are not the same measure');

  const summed = a.mix.reduce((s, m) => s + m.value, 0);
  assert.ok(Math.abs(summed - a.total) < 0.02);
});
