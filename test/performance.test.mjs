// Tests for investment performance and target allocation (server/performance.js).
//
// The arithmetic is tested on its own first, against figures that are known
// independently of this code: Excel's documented XIRR example, and hand-built
// series whose time-weighted return can be worked out on paper. Then what the
// module refuses to say — a return over a week, an annualised rate over seven
// months, a return across a deposit it can't place in time — is asserted as
// carefully as what it says, because each refusal is a number that would
// otherwise read as confident and be wrong.
//
// The rebalancing half is held to its two promises: new money never turns into
// a sell, and it goes to the largest gap first.
//
//   npm test
//
// No network, no Plaid keys, and the real ledger in data/ is never opened.

import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

mock.timers.enable({ apis: ['Date'], now: new Date('2026-10-15T17:00:00Z') });

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-test-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';

const { seedDemo } = await import('../server/demo.js');
const P = await import('../server/performance.js');
const { resolveSecurity, mixOf } = await import('../server/securities.js');
const A = await import('../server/analytics.js');
const db = (await import('../server/db.js')).default;

seedDemo();

process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const near = (actual, expected, tol, msg) => assert.ok(Math.abs(actual - expected) <= tol, `${msg || ''} expected ${expected}, got ${actual}`);
const clearTargets = (currency) => P.saveAllocation({ currency, targets: null, band: 5, preset: null });

// ---------- the arithmetic ----------

test('XIRR matches the documented Excel example', () => {
  // Microsoft's XIRR help page: these five flows return 0.373362535.
  const r = P.xirr([
    { date: '2008-01-01', amount: -10000 },
    { date: '2008-03-01', amount: 2750 },
    { date: '2008-10-30', amount: 4250 },
    { date: '2009-02-15', amount: 3250 },
    { date: '2009-04-01', amount: 2750 },
  ]);
  near(r, 0.373362535, 1e-7, 'Excel XIRR');
});

test('XIRR on one deposit and one value is plain compounding, and refuses one-sided flows', () => {
  // 2020 is a leap year: 366 days for a 10% gain.
  near(P.xirr([{ date: '2020-01-01', amount: -1000 }, { date: '2021-01-01', amount: 1100 }]), 1.1 ** (365 / 366) - 1, 1e-9);
  near(P.xirr([{ date: '2021-01-01', amount: -1000 }, { date: '2022-01-01', amount: 900 }]), -0.1, 1e-9);
  assert.equal(P.xirr([{ date: '2021-01-01', amount: -1000 }, { date: '2022-01-01', amount: -900 }]), null,
    'no rate turns money paid in into more money paid in');
  assert.equal(P.xirr([{ date: 'sometime', amount: -1000 }, { date: '2022-01-01', amount: 1100 }]), null);
});

// A worked example: $1,000 rises 20% by March 1, $1,000 more arrives on March 2
// on a flat day, then the whole $2,200 falls 10% by June 1. The investments
// themselves did 1.2 × 0.9 − 1 = +8%. The person did worse: more of their money
// was in for the fall than for the rise.
const mid = {
  points: [
    { date: '2025-01-01', value: 1000 },
    { date: '2025-03-01', value: 1200 },
    { date: '2025-03-02', value: 2200 },
    { date: '2025-06-01', value: 1980 },
  ],
  flows: [{ date: '2025-03-02', amount: 1000 }],
};

test('TWR chains the sub-periods either side of a mid-period deposit', () => {
  const twr = P.timeWeighted(mid);
  assert.equal(twr.available, true);
  near(twr.periodPct, 8, 1e-6, 'TWR in percent');
  assert.equal(twr.estimate, false, 'a deposit with a snapshot the day before is measured, not estimated');

  const mwr = P.moneyWeighted({ start: '2025-01-01', end: '2025-06-01', startValue: 1000, endValue: 1980, flows: mid.flows });
  assert.equal(mwr.available, true);
  assert.ok(mwr.periodPct < twr.periodPct, 'the money-weighted return carries the bad timing; the time-weighted one does not');
  // And it really is the rate that fits the flows: the deposit grown at that
  // rate plus the opening value grown at it lands on the closing value.
  const days = A.daysBetween('2025-01-01', '2025-06-01');
  const p = mwr.periodPct / 100;
  const grow = (from) => (1 + p) ** (A.daysBetween(from, '2025-06-01') / days);
  near(1000 * grow('2025-01-01') + 1000 * grow('2025-03-02'), 1980, 0.01, 'MWR reproduces the closing value');
});

test('no rate is annualised under a year, and every rate is annualised over one', () => {
  const short = P.moneyWeighted({ start: '2025-01-01', end: '2025-07-20', startValue: 1000, endValue: 1100, flows: [] });
  assert.equal(short.available, true);
  near(short.periodPct, 10, 1e-6);
  assert.equal(short.annualised, false);
  assert.equal(short.annualisedPct, null, 'seven months is not extrapolated to twelve');
  assert.equal(short.annualisedNote, 'not annualised: under a year');

  const twrShort = P.timeWeighted(mid);
  assert.equal(twrShort.annualised, false);
  assert.equal(twrShort.annualisedPct, null);

  const long = P.moneyWeighted({ start: '2024-01-01', end: '2025-06-01', startValue: 1000, endValue: 1200, flows: [] });
  const days = A.daysBetween('2024-01-01', '2025-06-01');
  assert.equal(long.annualised, true);
  near(long.periodPct, 20, 1e-6, 'the period return is always shown');
  near(long.annualisedPct, (1.2 ** (365 / days) - 1) * 100, 1e-4);
});

test('short history and undatable flows are refused with a reason, not a number', () => {
  const week = P.moneyWeighted({ start: '2025-01-01', end: '2025-01-11', startValue: 1000, endValue: 1050, flows: [] });
  assert.equal(week.available, false);
  assert.match(week.reason, /under 30 days/);
  assert.equal(week.periodPct, undefined);

  const twrWeek = P.timeWeighted({ points: [{ date: '2025-01-01', value: 1000 }, { date: '2025-01-11', value: 1050 }], flows: [] });
  assert.equal(twrWeek.available, false);

  const undated = { date: '', amount: 500 };
  assert.match(P.moneyWeighted({ start: '2025-01-01', end: '2025-06-01', startValue: 1000, endValue: 1600, flows: [undated] }).reason, /no usable date/);
  assert.match(P.timeWeighted({ points: mid.points, flows: [undated] }).reason, /no usable date/);

  // Nothing at risk and nothing paid in: no return exists.
  assert.equal(P.moneyWeighted({ start: '2025-01-01', end: '2025-06-01', startValue: 0, endValue: 0, flows: [] }).available, false);
});

test('a deposit far from any snapshot makes the TWR an estimate, then a refusal', () => {
  // Ten days between readings around the deposit: close, and labelled close.
  const tenDays = P.timeWeighted({
    points: [{ date: '2025-01-01', value: 1000 }, { date: '2025-02-20', value: 1100 }, { date: '2025-03-02', value: 2150 }, { date: '2025-06-01', value: 2300 }],
    flows: [{ date: '2025-02-25', amount: 1000 }],
  });
  assert.equal(tenDays.available, true);
  assert.equal(tenDays.estimate, true);

  // Two months: no telling what the market did to the money before it arrived.
  const twoMonths = P.timeWeighted({
    points: [{ date: '2025-01-01', value: 1000 }, { date: '2025-03-02', value: 2150 }, { date: '2025-06-01', value: 2300 }],
    flows: [{ date: '2025-02-01', amount: 1000 }],
  });
  assert.equal(twoMonths.available, false);
  assert.match(twoMonths.reason, /days apart around a deposit/);
});

test('a deposit and the purchase it funded on different days is refused, not read as a crash', () => {
  // The brokerage posts a $5,000 buy on the 2nd and the contribution that paid
  // for it on the 3rd. Read literally that is +500% and then −45%.
  const lagged = P.timeWeighted({
    points: [
      { date: '2025-01-01', value: 1000 }, { date: '2025-01-02', value: 6000 },
      { date: '2025-01-03', value: 6010 }, { date: '2025-03-01', value: 6200 },
    ],
    flows: [{ date: '2025-01-03', amount: 5000 }],
  });
  assert.equal(lagged.available, false);
  assert.match(lagged.reason, /recorded on different days/);
  // The money-weighted return has no such problem: a day's misdating barely
  // moves a rate measured over two months.
  const mwr = P.moneyWeighted({ start: '2025-01-01', end: '2025-03-01', startValue: 1000, endValue: 6200, flows: [{ date: '2025-01-03', amount: 5000 }] });
  assert.equal(mwr.available, true);
});

// ---------- against the demo ----------

test('the demo has a full picture in both currencies, and the money adds up', () => {
  for (const currency of ['USD', 'CAD']) {
    const p = P.performance({ currency });
    assert.equal(p.available, true, currency);
    assert.match(p.explain, /time-weighted/i);
    for (const key of ['ytd', '1y', 'all']) {
      const w = p.windows[key];
      assert.equal(w.available, true, `${currency} ${key}`);
      // value change = what you put in + what the market did, to the cent
      near(w.endValue - w.startValue, w.netContributions + w.growth, 0.011, `${currency} ${key} identity`);
      near(w.netContributions, w.contributed - w.withdrawn, 0.011);
      assert.ok(w.twr.available && w.mwr.available, `${currency} ${key} returns`);
      assert.ok(w.series.length > 30 && w.series.every((s) => s.invested != null));
      assert.equal(w.series[0].invested, w.startValue, 'money in starts at the opening value');
    }
    assert.equal(p.windows.ytd.twr.annualised, false, 'YTD in October is under a year');
    assert.equal(p.windows['1y'].twr.annualised, true);
    assert.equal(p.windows.all.mwr.annualised, true, 'the demo has fifteen months of history');
    assert.ok(p.windows.all.income > 0, 'the demo pays dividends');
  }
});

test('performance never mixes currencies', () => {
  const usd = P.performance({ currency: 'USD' });
  const cad = P.performance({ currency: 'CAD' });
  const cur = (id) => db.prepare('SELECT currency FROM accounts WHERE id = ?').get(id).currency;
  assert.ok(usd.accounts.every((a) => cur(a.id) === 'USD'));
  assert.ok(cad.accounts.every((a) => cur(a.id) === 'CAD'));
  const usdValue = db.prepare(`SELECT SUM(balance_current) AS v FROM accounts WHERE type = 'investment' AND currency = 'USD'`).get().v;
  near(usd.windows.all.endValue, usdValue, 0.011, 'the USD end value is exactly the USD accounts');
});

test('an account with four months of history gets no 1-year figure and no annualised rate', () => {
  const item = db.prepare(`INSERT INTO items (plaid_item_id, institution_name, is_demo) VALUES ('perf_test', 'Test Broker', 1)`).run().lastInsertRowid;
  const acct = db.prepare(`INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current)
    VALUES (?, 'perf_eur', 'Test EUR brokerage', 'investment', 'brokerage', 'EUR', 1300)`).run(item).lastInsertRowid;
  const today = A.today();
  for (let i = 120; i >= 0; i--) {
    db.prepare('INSERT INTO balance_snapshots (account_id, date, balance) VALUES (?, ?, ?)')
      .run(acct, A.addDays(today, -i), i > 60 ? 1000 + (120 - i) : 1300 - i);
  }
  db.prepare(`INSERT INTO investment_transactions (id, account_id, date, type, subtype, amount, currency)
    VALUES ('perf_eur_dep', ?, ?, 'cash', 'deposit', -200, 'EUR')`).run(acct, A.addDays(today, -60));

  try {
    const p = P.performance({ currency: 'EUR' });
    assert.equal(p.windows['1y'].available, false);
    assert.match(p.windows['1y'].reason, /less than a year/);
    const all = p.windows.all;
    assert.equal(all.available, true);
    assert.equal(all.netContributions, 200);
    assert.equal(all.twr.annualised, false);
    assert.equal(all.mwr.annualisedPct, null);
    assert.match(p.accounts[0].windows['1y'].reason, /history starts/);
  } finally {
    db.prepare('DELETE FROM items WHERE id = ?').run(item);
  }
});

// ---------- target allocation ----------

test('the all-in-one funds split into regions that agree with their stock/bond mix', () => {
  for (const [ticker, split] of Object.entries(P.FUND_CLASS_SPLITS)) {
    const entry = resolveSecurity({ ticker, security_id: ticker });
    assert.ok(entry.look_through, `${ticker} is in the look-through table`);
    const assets = mixOf(entry);
    const equity = (split.us_equity || 0) + (split.ca_equity || 0) + (split.intl_equity || 0);
    near(equity, assets.equity || 0, 1e-9, `${ticker} equity`);
    near(split.bonds || 0, assets.bonds || 0, 1e-9, `${ticker} bonds`);
  }
});

test('targets are validated: classes FinStore knows, 0–100 each, summing to exactly 100', () => {
  assert.deepEqual(P.validateTargets({ us_equity: 60, intl_equity: 40, bonds: 0 }), { us_equity: 60, intl_equity: 40 });
  assert.deepEqual(P.validateTargets({ us_equity: '33.33', intl_equity: 33.33, bonds: 33.34 }), { us_equity: 33.33, intl_equity: 33.33, bonds: 33.34 });
  const bad = [
    [{ us_equity: 60, bonds: 30 }, /add up to 90%/],
    [{ us_equity: 60, bonds: 50 }, /add up to 110%/],
    [{ us_equity: 120, bonds: -20 }, /between 0 and 100/],
    [{ crypto: 100 }, /isn't an asset class/],
    [{ us_equity: 'lots' }, /between 0 and 100/],
    [null, /percentages by asset class/],
  ];
  for (const [targets, re] of bad) {
    assert.throws(() => P.validateTargets(targets), (e) => e.status === 400 && re.test(e.message), JSON.stringify(targets));
  }
  assert.throws(() => P.saveAllocation({ currency: 'USD', band: 0 }), (e) => e.status === 400);
  assert.throws(() => P.saveAllocation({ currency: 'USD', preset: 'yolo' }), (e) => e.status === 400);
  assert.throws(() => P.saveAllocation({ targets: { us_equity: 100 } }), (e) => e.status === 400, 'a currency is required');
});

test('drift is current minus target, in points and in money, and the band decides what is flagged', () => {
  try {
    const a = P.saveAllocation({ currency: 'USD', targets: { us_equity: 48, intl_equity: 32, bonds: 20 }, band: 5 });
    assert.equal(a.hasTargets, true);
    for (const r of a.rows) {
      near(r.driftPts, r.pct - r.targetPct, 0.011, r.key);
      near(r.driftValue, r.value - (a.classifiedTotal * r.targetPct) / 100, 0.011, r.key);
      assert.equal(r.outsideBand, Math.abs(r.driftPts) > 5, r.key);
    }
    // The demo is heavily US: well outside a 5-point band…
    assert.equal(a.needsRebalance, true);
    // …and inside a band wider than its largest drift.
    const wide = P.saveAllocation({ currency: 'USD', band: Math.ceil(a.maxDriftPts) + 1 });
    assert.equal(wide.needsRebalance, false);
    assert.ok(wide.rows.every((r) => !r.outsideBand));
    // CAD targets are their own; USD's don't leak across.
    assert.equal(P.allocation({ currency: 'CAD' }).hasTargets, false);
  } finally {
    clearTargets('USD');
  }
});

test('a ticker FinStore does not recognise is reported, not guessed — until you say what it is', () => {
  // Phase 3C: AAPL used to be the demo's unrecognised ticker. It is one
  // company's stock (Plaid type `equity`, quoted in USD), and the securities
  // master now places a single stock by its listing, so it counts as US stocks
  // without being told. The unrecognised case is an ETF the master has never
  // heard of, added to the demo brokerage for this test only.
  const brokerage = db.prepare(`SELECT h.account_id FROM holdings h WHERE h.security_id = 'AAPL'`).get().account_id;
  db.prepare(`INSERT OR REPLACE INTO securities (id, ticker, name, type, close_price, currency) VALUES ('ARKK', 'ARKK', 'Example Active ETF', 'etf', 50, 'USD')`).run();
  db.prepare(`INSERT INTO holdings (account_id, security_id, quantity, value, cost_basis, currency) VALUES (?, 'ARKK', 20, 1000, 1000, 'USD')`).run(brokerage);
  try {
    const before = P.allocation({ currency: 'USD' });
    assert.ok(!before.unclassified.some((u) => u.symbol === 'AAPL'), 'a single stock is classified by default');
    assert.ok(before.unclassified.some((u) => u.symbol === 'ARKK'), 'an ETF the master does not know is not guessed at');
    assert.equal(before.unclassifiedCount, 1);
    assert.ok(before.notes.some((n) => /ARKK/.test(n)));
    const total = before.rows.reduce((s, r) => s + r.value, 0);
    near(total, before.classifiedTotal, 0.05, 'unclassified holdings are outside the percentages');

    const after = P.saveAllocation({ currency: 'USD', overrides: { ARKK: 'us_equity' } });
    assert.equal(after.unclassified.length, 0);
    assert.ok(after.classifiedTotal > before.classifiedTotal);
    assert.deepEqual(after.assigned.map((x) => x.symbol), ['ARKK']);
    assert.throws(() => P.saveAllocation({ currency: 'USD', overrides: { ARKK: 'meme' } }), (e) => e.status === 400);
  } finally {
    P.saveAllocation({ currency: 'USD', overrides: { ARKK: null } });
    db.prepare(`DELETE FROM holdings WHERE security_id = 'ARKK'`).run();
  }
});

test('new money closes the largest gaps first and never suggests selling', () => {
  // After $10 lands the portfolio is $110: targets are a $22, b $44, c $44.
  // a is overweight (gap 0), b is short $14, c is short $24.
  const current = { a: 50, b: 30, c: 20 };
  const targets = { a: 20, b: 40, c: 40 };
  assert.deepEqual(P.splitNewMoney(current, targets, 10), { c: 10 }, 'all of a small amount goes to the biggest gap');
  // $15: c is raised to b's gap first ($10), then both share the last $5.
  assert.deepEqual(P.splitNewMoney(current, targets, 15), { c: 12.5, b: 2.5 });
  // Enough to reach every target: the portfolio becomes $1,100 and every class
  // lands on its target exactly, still without a sell.
  assert.deepEqual(P.splitNewMoney(current, targets, 1000), { c: 420, b: 410, a: 170 });
  // A class that stays overweight gets nothing, rather than a negative.
  const some = P.splitNewMoney(current, targets, 40);
  assert.equal(some.a, undefined);
  for (const v of Object.values(some)) assert.ok(v > 0);

  // And through the real endpoint, on the demo.
  try {
    P.saveAllocation({ currency: 'USD', targets: { us_equity: 48, intl_equity: 32, bonds: 20 } });
    const r = P.rebalance({ currency: 'USD', amount: 2500, mode: 'new-money' });
    const buys = r.trades.filter((t) => t.action === 'buy');
    assert.ok(buys.length > 0);
    // Nothing is sold: every trade buys, or spends cash already held.
    assert.ok(r.trades.every((t) => (t.action === 'buy' || (t.action === 'use' && t.key === 'cash')) && t.amount > 0), 'new money never sells');
    near(buys.reduce((s, t) => s + t.amount, 0), 2500, 0.001);
    const before = P.allocation({ currency: 'USD' });
    const biggestGap = before.rows.filter((x) => x.driftValue < 0).sort((x, y) => x.driftValue - y.driftValue)[0];
    assert.equal(buys.sort((x, y) => y.amount - x.amount)[0].key, biggestGap.key);
    assert.throws(() => P.rebalance({ currency: 'USD', amount: 0, mode: 'new-money' }), (e) => e.status === 400);
  } finally {
    clearTargets('USD');
  }
});

test('new money spends the cash already in the account first instead of counting it twice', () => {
  // The demo holds uninvested cash in the brokerage and the HSA. "I have $1,000
  // to invest" with that cash already there must not plan as though the cash
  // and the $1,000 were different money.
  try {
    P.saveAllocation({ currency: 'USD', targets: { us_equity: 48, intl_equity: 32, bonds: 20 } });
    const before = P.allocation({ currency: 'USD' });
    const held = before.rows.find((x) => x.key === 'cash').value;
    assert.ok(held > 1000, 'the demo has more cash than the amount, or this proves nothing');

    const r = P.rebalance({ currency: 'USD', amount: 1000, mode: 'new-money' });
    assert.equal(r.fromCash, 1000, 'all of it comes out of cash already held');
    assert.equal(r.newMoney, 0, 'so nothing has to be deposited');
    const use = r.trades.find((t) => t.action === 'use');
    assert.equal(use.amount, 1000);
    near(use.legs.reduce((s, l) => s + l.amount, 0), 1000, 0.001, 'and it says which accounts the cash is in');
    // The portfolio does not grow by money that never arrived.
    const total = r.after.reduce((s, x) => s + x.value, 0);
    near(total, before.classifiedTotal, 0.05, 'the total is unchanged — the money was already there');
    near(r.after.find((x) => x.key === 'cash').value, held - 1000, 0.01);

    // More than the cash held: the cash goes first and only the rest is new.
    const big = P.rebalance({ currency: 'USD', amount: 5000, mode: 'new-money' });
    near(big.fromCash, held, 0.01);
    near(big.fromCash + big.newMoney, 5000, 0.001);
    near(big.after.reduce((s, x) => s + x.value, 0), before.classifiedTotal + big.newMoney, 0.05);

    // A cash target keeps that much back: with the cash already under it,
    // none is spent.
    P.saveAllocation({ currency: 'USD', targets: { us_equity: 45, intl_equity: 30, bonds: 15, cash: 10 } });
    const kept = P.rebalance({ currency: 'USD', amount: 1000, mode: 'new-money' });
    assert.ok(before.rows.find((x) => x.key === 'cash').pct < 10);
    assert.equal(kept.fromCash, 0, 'cash below its own target is not spent');
    assert.ok(kept.after.find((x) => x.key === 'cash').value >= held - 0.01);
  } finally {
    clearTargets('USD');
  }
});

test('a full rebalance lands on target, sells in sheltered accounts first and says when a sell is taxable', () => {
  try {
    P.saveAllocation({ currency: 'USD', targets: { us_equity: 48, intl_equity: 32, bonds: 20 } });
    const r = P.rebalance({ currency: 'USD', mode: 'full' });
    for (const row of r.after) near(row.driftPts, 0, 0.02, row.key);
    const sells = r.trades.filter((t) => t.action === 'sell');
    assert.ok(sells.length > 0);
    // The demo's US stocks sit in a Roth, an HSA and a taxable brokerage; the
    // Roth and the HSA are drawn on before the brokerage is touched.
    const us = sells.find((t) => t.key === 'us_equity');
    const firstTaxable = us.legs.findIndex((l) => !l.sheltered);
    assert.ok(us.legs[0].sheltered);
    assert.ok(firstTaxable === -1 || us.legs.slice(firstTaxable).every((l) => !l.sheltered));
    // Every leg nets to zero per account: sells fund buys in the same account.
    const net = new Map();
    for (const t of r.trades) for (const l of t.legs) {
      const sign = ['sell', 'use'].includes(t.action) ? 1 : -1;
      net.set(l.accountId, (net.get(l.accountId) || 0) + sign * l.amount);
    }
    for (const [id, v] of net) near(v, 0, 0.05, `account ${id} nets to zero`);

    // Force a taxable sell: a target that needs more US selling than the
    // sheltered accounts hold.
    P.saveAllocation({ currency: 'USD', targets: { intl_equity: 50, bonds: 50 } });
    const deep = P.rebalance({ currency: 'USD', mode: 'full' });
    assert.ok(deep.trades.some((t) => t.legs.some((l) => l.realisesGains)));
    assert.ok(deep.notes.some((n) => /can realise a capital gain/.test(n)));
  } finally {
    clearTargets('USD');
  }
});

test('presets are labelled examples, valid as targets, and offered per currency', () => {
  for (const currency of ['USD', 'CAD']) {
    const { presets } = P.allocation({ currency });
    assert.ok(presets.length >= 3);
    for (const p of presets) assert.doesNotThrow(() => P.validateTargets(p.targets), p.key);
  }
  assert.ok(P.allocation({ currency: 'CAD' }).presets.some((p) => p.targets.ca_equity > 0), 'a Canadian preset holds Canadian stocks');
  assert.throws(() => P.rebalance({ currency: 'CAD', amount: 100 }), (e) => e.status === 400 && /Set target/.test(e.message));
});
