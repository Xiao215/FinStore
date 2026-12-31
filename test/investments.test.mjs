// Regression tests for the two rules the Investments page rests on.
//
// The page shows one currency at a time, and every figure on it has to come from
// the same side of that line: a donut that adds a CAD account to a USD total at
// 1:1 is not a rough number, it is a wrong one stated confidently. The demo seed
// carries both currencies, so the separation is testable against it directly.
//
// The second rule is about an investment account with a balance and no positions
// behind it — a wallet added by hand. Its value is real and the page counts it,
// but the per-holding figures (largest position, concentration) must not see it,
// or an unclassifiable balance quietly dilutes every share they report.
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
const { portfolioAnalysis } = await import('../server/portfolio.js');
const { createManual } = await import('../server/manual.js');
const db = (await import('../server/db.js')).default;

seedDemo();

process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const holdingsTotal = (currency) => db.prepare(
  'SELECT COALESCE(SUM(value), 0) AS v FROM holdings WHERE currency = ?').get(currency).v;
const accountsTotal = (currency) => db.prepare(
  `SELECT COALESCE(SUM(balance_current), 0) AS v FROM accounts WHERE type = 'investment' AND currency = ?`).get(currency).v;
const round2 = (n) => Math.round(n * 100) / 100;

test('the seed holds investments in both currencies, and they never merge', () => {
  const usd = holdingsTotal('USD');
  const cad = holdingsTotal('CAD');
  assert.ok(usd > 0 && cad > 0, 'demo seed should hold both USD and CAD investments');

  // What the page's totals card and account donut are built from, per currency.
  assert.equal(round2(accountsTotal('USD')), round2(usd));
  assert.equal(round2(accountsTotal('CAD')), round2(cad));

  // And the look-through view behind them draws the same line.
  assert.equal(round2(portfolioAnalysis({ currency: 'USD' }).total), round2(usd));
  assert.equal(round2(portfolioAnalysis({ currency: 'CAD' }).total), round2(cad));
  assert.notEqual(round2(portfolioAnalysis({ currency: 'USD' }).total), round2(usd + cad));
});

test('a balance-only account counts in the total but not in the position figures', () => {
  const before = portfolioAnalysis({ currency: 'USD' });
  const accountsBefore = accountsTotal('USD');

  const wallet = createManual({ name: 'Test hardware wallet', kind: 'crypto', currency: 'USD', value: 9000 });
  assert.equal(db.prepare('SELECT type FROM accounts WHERE id = ?').get(wallet.id).type, 'investment');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM holdings WHERE account_id = ?').get(wallet.id).n, 0);

  // The page's total and account donut both move by the balance…
  assert.equal(round2(accountsTotal('USD')), round2(accountsBefore + 9000));

  // …and nothing measured over holdings does. A share of the portfolio that
  // shifted here would be one FinStore cannot justify: it has no idea what the
  // wallet holds, so it cannot say what fraction of anything it is.
  const after = portfolioAnalysis({ currency: 'USD' });
  assert.equal(round2(after.total), round2(before.total));
  assert.equal(after.concentration.positions, before.concentration.positions);
  assert.equal(after.concentration.top.share, before.concentration.top.share);
});
