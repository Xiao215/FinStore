// Regression tests for four figures that were wrong in a way nobody could see.
//
// Each one here is a number that looked reasonable on the page and was not: a
// blended expense ratio quoted over money that pays no fee, a fund described by
// what its siblings hold, a percentage measured against one denominator and
// worded as another, spending that vanished out of a diagram that still added
// up, and two currencies summed at par. What they have in common is that the
// output stayed plausible while the claim behind it stopped being true — so the
// assertions below are mostly about what the modules now refuse to say.
//
//   npm test
//
// No network, no Plaid keys, and the real ledger in data/ is never opened.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-fixes-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';

const { seedDemo } = await import('../server/demo.js');
const A = await import('../server/analytics.js');
const P = await import('../server/portfolio.js');
const { moneyFlow } = await import('../server/flow.js');
const { search } = await import('../server/search.js');
const db = (await import('../server/db.js')).default;

seedDemo();

process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const cents = (n) => Math.round(n * 100);
const round2 = (n) => Math.round(n * 100) / 100;

// An account of this file's own, in a currency the seed never uses, so nothing
// below depends on a demo total. Torn down again after each case.
const testItem = db.prepare(`
  INSERT INTO items (plaid_item_id, access_token, institution_name, institution_id, is_demo)
  VALUES ('test_fixes', NULL, 'Test Broker', 'test', 1)`).run().lastInsertRowid;

let seq = 0;
function fixture(currency, rows) {
  const n = ++seq;
  const account = db.prepare(`
    INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current)
    VALUES (?, ?, ?, 'investment', 'brokerage', ?, 0)`)
    .run(testItem, `fixes_acct_${n}`, `Fixes account ${n}`, currency).lastInsertRowid;
  for (const [id, value] of rows) {
    const cash = id.startsWith('CUR:');
    db.prepare('INSERT OR REPLACE INTO securities (id, ticker, name, type, close_price, currency) VALUES (?, ?, ?, ?, 1, ?)')
      .run(id, cash ? null : id, id, cash ? 'cash' : 'etf', currency);
    db.prepare('INSERT OR REPLACE INTO holdings (account_id, security_id, quantity, value, cost_basis, currency) VALUES (?, ?, ?, ?, NULL, ?)')
      .run(account, id, value, value, currency);
  }
  return account;
}
const drop = (account) => db.prepare('DELETE FROM accounts WHERE id = ?').run(account);

// ---------------------------------------------------------------- portfolio --

test('cash is not evidence about the funds FinStore could not price', () => {
  // The shape that broke it: most of the money in cash, and neither fund in the
  // table. Counting cash as covered made this 70% covered — over the bar — and
  // the module then reported a 0% blended ratio and no annual cost for a
  // portfolio paying real money to two funds it knows nothing about.
  const acct = fixture('XTS', [['CUR:XTS', 70000], ['ARKK', 15000], ['POAGX', 15000]]);
  try {
    const a = P.portfolioAnalysis({ currency: 'XTS' });
    assert.equal(a.coverage.fees.share, 0, 'nothing priced is nothing covered, whatever the cash pile');
    assert.equal(a.coverage.fees.enough, false);
    assert.equal(a.fees.suppressed, true);
    assert.equal(a.fees.blendedPct, null, '0% would be a claim about two funds it has never heard of');
    assert.equal(a.fees.annualCost, null);
    assert.deepEqual(a.fees.funds, [], 'and nothing to itemise behind it');
  } finally { drop(acct); }

  // The milder, commoner shape: a third in cash and one of two funds unlisted.
  // Half the funds priced is under the bar, so there is no figure to state.
  const mild = fixture('XTS', [['CUR:XTS', 30000], ['VTI', 35000], ['POAGX', 35000]]);
  try {
    const a = P.portfolioAnalysis({ currency: 'XTS' });
    assert.equal(a.coverage.fees.share, 50, '35,000 of the 70,000 in funds — the cash is not in the question');
    assert.equal(a.fees.suppressed, true);
    assert.equal(a.fees.blendedPct, null, '0.0162% was VTI\'s ratio diluted by cash and by a fund it cannot price');
    assert.equal(a.fees.annualCost, null);
  } finally { drop(mild); }
});

test('the blended ratio is quoted over the funds, and the dollar figure over everything', () => {
  // Both funds priced, a third of the portfolio in cash. The ratio answers "what
  // do these funds charge" and so is measured across the funds; the annual cost
  // answers "what does this cost me" and is the whole bill. Averaging the cash in
  // at 0% would have made the same portfolio read as 0.021% — cheaper for holding
  // cash, which tells nobody anything about the funds they chose.
  const acct = fixture('XTS', [['CUR:XTS', 30000], ['VTI', 40000], ['VOO', 30000]]);
  try {
    const a = P.portfolioAnalysis({ currency: 'XTS' });
    assert.equal(a.total, 100000);
    assert.equal(a.coverage.fees.funds, 70000, 'the denominator is the funds, and it is stated');
    assert.equal(a.coverage.fees.share, 100);
    assert.equal(a.fees.suppressed, false);
    assert.equal(a.fees.blendedPct, 0.03, 'both funds charge 0.03%, so the blend is 0.03%');
    assert.equal(a.fees.annualCost, 21, 'and 0.03% of 70,000 is what leaves the account in a year');
    assert.equal(a.fees.funds.every((f) => f.label !== 'CUR:XTS'), true, 'cash is not a fund with a fee of zero');
  } finally { drop(acct); }
});

test('a fund is described by what it holds, not by what its siblings hold', () => {
  // VEQT is 100% equity. Its group covers the Canadian all-in-one funds, most of
  // which do hold bonds, and borrowing the group's words made the page tell a
  // holder of an all-stock fund it covered "global stocks and bonds".
  const acct = fixture('XTT', [['VEQT.TO', 90000], ['VTI', 1000]]);
  try {
    const a = P.portfolioAnalysis({ currency: 'XTT' });
    assert.equal(a.concentration.top.label, 'VEQT.TO');
    assert.equal(a.concentration.top.diversified, true);
    assert.equal(a.concentration.top.tracks, 'global stocks');
    assert.equal(/bond/.test(a.concentration.top.tracks), false, 'a fund holding no bonds may not be sold as holding some');
    // And the asset mix agrees with the sentence, which is the point.
    assert.equal(a.mix.some((m) => m.key === 'bonds' && m.value > 1000), false);
  } finally { drop(acct); }

  // A sibling that does hold bonds keeps the words that were always right.
  const bal = fixture('XTT', [['VGRO.TO', 90000], ['VTI', 1000]]);
  try {
    const a = P.portfolioAnalysis({ currency: 'XTT' });
    assert.equal(a.concentration.top.tracks, 'global stocks and bonds');
  } finally { drop(bal); }

  // A fund holding its group's own mix still speaks with its group's label.
  const us = fixture('XTT', [['VTI', 90000], ['BND', 1000]]);
  try {
    const a = P.portfolioAnalysis({ currency: 'XTT' });
    assert.equal(a.concentration.top.tracks, 'the whole US stock market');
  } finally { drop(us); }

  // The demo's Canadian side is the case that was reported live.
  const cad = P.portfolioAnalysis({ currency: 'CAD' });
  assert.equal(cad.available, true);
  assert.equal(cad.concentration.top.label, 'VEQT.TO');
  assert.equal(cad.concentration.top.tracks, 'global stocks');
});

test('the denominator every share here is measured against is named', () => {
  // The cards say a percentage of "the CAD holdings FinStore has line by line",
  // because that is the only total this module is handed. An investment account
  // carried as a single balance — a wallet, a broker it cannot link — is in the
  // total at the top of the Investments page and in none of these figures, so
  // the notes say which is which rather than leaving the two to be read as one.
  const a = P.portfolioAnalysis({ currency: 'USD' });
  const note = a.notes.find((n) => /measured against/.test(n));
  assert.ok(note, 'the denominator has to be stated somewhere the reader sees it');
  assert.match(note, /line by line/);
  assert.match(note, /single balance/);
  assert.match(note, /USD/, 'and it is the one currency this answer is about');
});

// --------------------------------------------------------------------- flow --

// The invariant every consumer of the flow module is allowed to rely on, plus
// the one this file adds: nothing charged may leave the diagram unexplained.
function assertBalanced(f, where) {
  const nodes = new Map(f.nodes.map((n) => [n.id, n]));
  assert.equal(nodes.size, f.nodes.length, `${where}: duplicate node id`);
  const out = new Map();
  const into = new Map();
  for (const l of f.links) {
    assert.ok(nodes.has(l.source) && nodes.has(l.target), `${where}: link to an unknown node`);
    assert.ok(l.value > 0, `${where}: a zero-width ribbon is not a flow`);
    out.set(l.source, (out.get(l.source) || 0) + cents(l.value));
    into.set(l.target, (into.get(l.target) || 0) + cents(l.value));
  }
  for (const n of f.nodes) {
    assert.ok(n.value > 0, `${where}: ${n.id} is drawn at or below zero`);
    if (n.column < 2) assert.equal(out.get(n.id) || 0, cents(n.value), `${where}: ${n.id} sends out something else`);
    if (n.column > 0) assert.equal(into.get(n.id) || 0, cents(n.value), `${where}: ${n.id} receives something else`);
  }
  const col = (c) => f.nodes.filter((n) => n.column === c).reduce((s, n) => s + cents(n.value), 0);
  assert.equal(col(0), cents(f.total), `${where}: sources must sum to the total`);
  assert.equal(col(1), cents(f.total), `${where}: destinations must sum to the total`);
  assert.equal(col(2), cents(f.total), `${where}: leaves must sum to the total`);
}

test('a branch that nets negative takes its categories with it into its sibling', () => {
  const month = A.shiftMonth(A.monthOf(A.today()), -1);
  const acct = db.prepare(`SELECT id FROM accounts WHERE type = 'credit' AND currency = 'USD' LIMIT 1`).get();
  const before = moneyFlow({ currency: 'USD', month });
  const rent = db.prepare(`
    SELECT COALESCE(merchant, name) AS m FROM transactions
    WHERE currency = 'USD' AND substr(date, 1, 7) = ? AND category = 'RENT_AND_UTILITIES' AND amount > 0
    LIMIT 1`).get(month);

  // A refund at a merchant that bills on a rhythm, larger than everything
  // committed that month: a rent overpayment returned, a deposit released. The
  // committed branch ends the month below zero and cannot be drawn — but the
  // subscriptions and services charged inside it were still charged.
  const committedBefore = before.notes.committed;
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, pending)
    VALUES ('t-fixes-fold', ?, ?, ?, ?, ?, 'USD', 'RENT_AND_UTILITIES', 0)`)
    .run(acct.id, `${month}-09`, rent.m, rent.m, -(committedBefore + 50));
  // The credit comes off the largest category, and one it covers whole is not
  // drawn. A one-off purchase as big as the refund keeps that out of this test,
  // whatever the demo happened to spend in the month it runs over.
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, pending)
    VALUES ('t-fixes-fold-buy', ?, ?, 'Fold Fixture Sofa', 'Fold Fixture Sofa', ?, 'USD', 'GENERAL_MERCHANDISE', 0)`)
    .run(acct.id, `${month}-10`, committedBefore + 50);

  try {
    const f = moneyFlow({ currency: 'USD', month });
    assert.equal(f.notes.committed, 0, 'the fixture has to actually fold the branch, or it tests nothing');
    assert.equal(f.nodes.some((n) => n.id === 'to:committed'), false, 'a branch at zero has no ribbon');
    assertBalanced(f, 'USD folded month');

    // The refund is named. It was the whole reason the branch folded, and it used
    // to disappear with it.
    const credit = f.notes.credited.find((c) => c.category === 'RENT_AND_UTILITIES');
    assert.ok(credit, 'the credit that folded the branch has to be reported');
    assert.equal(credit.label, 'Rent & utilities');

    // The committed branch's own leaves survive, under the branch that absorbed
    // them. Nothing charged is missing from the picture.
    const leafCats = new Set(f.nodes.filter((n) => n.column === 2).map((n) => n.category));
    const committedCats = db.prepare(`
      SELECT COALESCE(category, 'OTHER') AS category, ROUND(SUM(amount), 2) AS total
      FROM transactions
      WHERE currency = 'USD' AND substr(date, 1, 7) = ? AND ${A.SPEND_FILTER}
      GROUP BY 1 HAVING total > 0`).all(month);
    for (const c of committedCats) {
      assert.ok(leafCats.has(c.category) || f.nodes.some((n) => n.fold),
        `${c.category} was charged in this month and is nowhere in the diagram`);
    }

    // What the leaves add up to, plus what was credited, is what was charged —
    // the surviving branch's largest leaf is smaller than its category's charges
    // by exactly the refund, and that difference is in `notes` rather than
    // nowhere.
    const spendLeaves = f.nodes.filter((n) => n.column === 2 && /^leaf:(committed|everyday):/.test(n.id));
    const charged = round2(committedCats.reduce((s, c) => s + c.total, 0));
    const creditedTotal = round2(f.notes.credited.reduce((s, c) => s + c.total, 0));
    assert.equal(
      cents(spendLeaves.reduce((s, n) => s + n.value, 0)) + cents(creditedTotal),
      cents(charged),
      'every dollar charged is either drawn as a leaf or named as a credit',
    );
  } finally {
    db.prepare(`DELETE FROM transactions WHERE id IN ('t-fixes-fold', 't-fixes-fold-buy')`).run();
  }
});

test('every month the demo has still ties out, in both currencies', () => {
  // The fold changed which leaves get drawn, so the invariant is re-asserted over
  // the whole ledger rather than only over the month the fixture touches.
  for (const currency of A.activeCurrencies()) {
    for (const month of A.lastWholeMonths(11).concat(A.monthOf(A.today()))) {
      const f = moneyFlow({ currency, month });
      if (!f.available) {
        assert.ok(f.reason, `${currency} ${month}: refusing to draw needs a reason`);
        continue;
      }
      assertBalanced(f, `${currency} ${month}`);
      assert.equal(cents(f.notes.committed + f.notes.everyday), cents(f.notes.spend));
      for (const branch of ['committed', 'everyday', 'kept']) {
        const leaves = f.nodes.filter((n) => n.column === 2 && n.id.startsWith(`leaf:${branch}:`));
        assert.ok(leaves.length <= 7, `${currency} ${month}: ${branch} has ${leaves.length} leaves`);
      }
    }
  }
});

// ------------------------------------------------------------------- search --

const txAccount = db.prepare(`SELECT id FROM accounts WHERE currency = 'USD' LIMIT 1`).get().id;
const addTx = db.prepare(`INSERT OR REPLACE INTO transactions
  (id, account_id, date, name, merchant, amount, currency, category, category_detail, pending)
  VALUES (?, ?, date('now', ?), ?, ?, ?, ?, ?, NULL, 0)`);
const dropTx = (...ids) => ids.forEach((id) => db.prepare('DELETE FROM transactions WHERE id = ?').run(id));

test('a merchant billing in two currencies is reached without a total', () => {
  addTx.run('t-fx-usd1', txAccount, '-30 days', 'Zedbury Coffee', 'Zedbury Coffee', 12.50, 'USD', 'FOOD_AND_DRINK');
  addTx.run('t-fx-usd2', txAccount, '-20 days', 'Zedbury Coffee', 'Zedbury Coffee', 7.50, 'USD', 'FOOD_AND_DRINK');
  try {
    const one = search('zedbury').merchants[0];
    assert.equal(one.spent, 20, 'one currency, one total');
    assert.equal(one.currency, 'USD');

    // One charge in another currency, and the sum stops meaning anything: 20 + 40
    // is not 60 of either currency, and labelling it with whichever came last is
    // wrong in both. The row stays — reaching the merchant is what it is for.
    addTx.run('t-fx-cad', txAccount, '-2 days', 'Zedbury Coffee', 'Zedbury Coffee', 40.00, 'CAD', 'FOOD_AND_DRINK');
    const rows = search('zedbury').merchants;
    assert.equal(rows.length, 1, 'one merchant is one row, whatever it bills in');
    assert.equal(rows[0].spent, null, 'no total is the honest answer, and 60 is not');
    assert.equal(rows[0].count, 3, 'the count is true across currencies');
    assert.match(rows[0].last_date, /^\d{4}-\d{2}-\d{2}$/);
    // The shape the palette renders, whether or not there is a figure in it.
    for (const key of ['merchant', 'count', 'spent', 'last_date', 'currency']) {
      assert.ok(key in rows[0], `the palette reads ${key}`);
    }
  } finally { dropTx('t-fx-usd1', 't-fx-usd2', 't-fx-cad'); }
});

test('a total is only stated in the currency the row is labelled with', () => {
  // All the spending is in one currency, but the most recent charge — the one the
  // row's name and currency come from — is a transfer in another. The total is
  // real and the label would be wrong, so the total is withheld rather than
  // mislabelled.
  addTx.run('t-fx-spend', txAccount, '-30 days', 'Zedbury Hardware', 'Zedbury Hardware', 90.00, 'USD', 'HOME_IMPROVEMENT');
  addTx.run('t-fx-xfer', txAccount, '-1 days', 'Zedbury Hardware', 'Zedbury Hardware', 500.00, 'CAD', 'TRANSFER_OUT');
  try {
    const m = search('zedbury hardware').merchants[0];
    assert.equal(m.currency, 'CAD', 'the label still comes from the most recent charge');
    assert.equal(m.spent, null);
  } finally { dropTx('t-fx-spend', 't-fx-xfer'); }

  // A merchant with charges but no spending among them keeps its zero: that is a
  // fact about the merchant, not a currency FinStore cannot resolve.
  addTx.run('t-fx-only-xfer', txAccount, '-3 days', 'Zedbury Transfers', 'Zedbury Transfers', 200.00, 'USD', 'TRANSFER_OUT');
  try {
    const m = search('zedbury transfers').merchants[0];
    assert.equal(m.spent, 0);
    assert.equal(m.count, 1);
  } finally { dropTx('t-fx-only-xfer'); }
});
