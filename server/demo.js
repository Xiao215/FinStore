import { applyAllRules } from './rules.js';
import db from './db.js';
import { localDate } from './analytics.js';

// Deterministic RNG so demo data is stable across reseeds
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(215);
const pick = (arr) => arr[Math.floor(rand() * arr.length)];
const between = (lo, hi) => lo + rand() * (hi - lo);
const cents = (n) => Math.round(n * 100) / 100;

const DAY = 86400000;
const today = new Date();
const iso = localDate; // the user's calendar day, same as every reader of these rows
const daysAgo = (n) => new Date(today.getTime() - n * DAY);

const HISTORY_DAYS = 455; // ~15 months of balance history
const TX_MONTHS = 14;

// Random walk from `start` ending exactly at `end`
function walkSeries(days, start, end, vol) {
  const pts = [start];
  for (let i = 1; i < days; i++) pts.push(pts[i - 1] + between(-vol, vol) + (end - start) / days);
  const drift = end - pts[days - 1];
  return pts.map((v, i) => cents(v + (drift * i) / (days - 1 || 1)));
}

// Credit card sawtooth: builds up over the month, drops on payment day
function sawtoothSeries(days, avgPeak) {
  const pts = [];
  let bal = avgPeak * 0.4;
  for (let i = 0; i < days; i++) {
    const d = daysAgo(HISTORY_DAYS - 1 - i);
    bal += between(10, avgPeak / 12);
    if (d.getDate() === 5) bal = between(0.05, 0.25) * avgPeak; // statement paid
    pts.push(cents(bal));
  }
  return pts;
}

function insertItem(name, instId) {
  return db.prepare(`INSERT INTO items (plaid_item_id, access_token, institution_name, institution_id, is_demo, last_sync)
    VALUES (?, NULL, ?, ?, 1, datetime('now'))`).run(`demo_${instId}`, name, instId).lastInsertRowid;
}

function insertAccount(itemId, a) {
  return db.prepare(`INSERT INTO accounts (item_id, plaid_account_id, name, official_name, mask, type, subtype, currency, balance_current, balance_available, credit_limit, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`)
    .run(itemId, `demo_acct_${a.name.replace(/\W+/g, '_')}`, a.name, a.official || a.name, a.mask, a.type, a.subtype, a.currency, a.balance, a.available ?? null, a.limit ?? null).lastInsertRowid;
}

// Prepared per call — module-scope statements would pin the pre-switchDb connection
const insertSnap = { run: (...a) => db.prepare('INSERT OR REPLACE INTO balance_snapshots (account_id, date, balance) VALUES (?, ?, ?)').run(...a) };
const insertTx = { run: (...a) => db.prepare(`INSERT OR REPLACE INTO transactions (id, account_id, date, name, merchant, amount, currency, category, category_detail, pending)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`).run(...a) };

let txSeq = 0;
function tx(accountId, date, name, amount, currency, category, detail = null, merchant = null) {
  if (date > today) return;
  insertTx.run(`demo_tx_${txSeq++}`, accountId, iso(date), name, merchant || name, cents(amount), currency, category, detail);
}

function snapshots(accountId, series) {
  const insertMany = db.transaction(() => {
    series.forEach((bal, i) => insertSnap.run(accountId, iso(daysAgo(HISTORY_DAYS - 1 - i)), bal));
  });
  insertMany();
}

// Iterate each month going back TX_MONTHS, calling fn(year, month, monthStart,
// monthsAgo). monthsAgo lets the seed tell a story over time — a subscription
// that raises its price, one that stops — which is what the insight engine is
// there to catch.
function eachMonth(fn) {
  for (let m = TX_MONTHS - 1; m >= 0; m--) {
    const d = new Date(today.getFullYear(), today.getMonth() - m, 1);
    fn(d.getFullYear(), d.getMonth(), d, m);
  }
}
const onDay = (y, mo, day) => new Date(y, mo, day, 12);

export function seedDemo() {
  const count = db.prepare('SELECT COUNT(*) AS n FROM items').get().n;
  if (count > 0) return false;

  // ---------- Chase (USD) ----------
  const chase = insertItem('Chase', 'chase');
  const chaseChk = insertAccount(chase, { name: 'Chase Total Checking', mask: '4021', type: 'depository', subtype: 'checking', currency: 'USD', balance: 4236.12, available: 4236.12 });
  const chaseSav = insertAccount(chase, { name: 'Chase Savings', mask: '8830', type: 'depository', subtype: 'savings', currency: 'USD', balance: 12150.4, available: 12150.4 });
  const chaseCC = insertAccount(chase, { name: 'Chase Sapphire Preferred', mask: '7712', type: 'credit', subtype: 'credit card', currency: 'USD', balance: 1842.33, limit: 10000 });

  snapshots(chaseChk, walkSeries(HISTORY_DAYS, 3100, 4236.12, 260));
  snapshots(chaseSav, walkSeries(HISTORY_DAYS, 7800, 12150.4, 40));
  const ccSeries = sawtoothSeries(HISTORY_DAYS, 2400); ccSeries[HISTORY_DAYS - 1] = 1842.33;
  snapshots(chaseCC, ccSeries);

  eachMonth((y, mo, _d, ago) => {
    tx(chaseChk, onDay(y, mo, 1), 'Bay Street Lofts Rent', 1450, 'USD', 'RENT_AND_UTILITIES', 'RENT');
    // Both sides of money moving between your own accounts, the way a bank
    // feed reports them: the classifier pairs the legs and counts neither.
    const chasePaid = cents(between(1400, 2300));
    tx(chaseChk, onDay(y, mo, 5), 'Payment to Chase Card', chasePaid, 'USD', 'LOAN_PAYMENTS', 'CREDIT_CARD_PAYMENT');
    tx(chaseCC, onDay(y, mo, 5), 'Payment Thank You - Web', -chasePaid, 'USD', 'LOAN_PAYMENTS', 'CREDIT_CARD_PAYMENT');
    tx(chaseChk, onDay(y, mo, 6), 'Transfer to Savings', 300, 'USD', 'TRANSFER_OUT', 'SAVINGS');
    tx(chaseSav, onDay(y, mo, 6), 'Transfer from Checking', -300, 'USD', 'TRANSFER_IN', 'SAVINGS');
    tx(chaseChk, onDay(y, mo, 12), 'ACME Labs Payroll', -2350, 'USD', 'INCOME', 'INCOME_WAGES');
    tx(chaseChk, onDay(y, mo, 26), 'ACME Labs Payroll', -2350, 'USD', 'INCOME', 'INCOME_WAGES');
    tx(chaseChk, onDay(y, mo, 15), 'Con Edison', between(60, 110), 'USD', 'RENT_AND_UTILITIES', 'GAS_AND_ELECTRICITY');
    tx(chaseChk, onDay(y, mo, 18), 'Verizon Wireless', 65, 'USD', 'GENERAL_SERVICES', 'PHONE');

    // Credit card spending
    for (let i = 0; i < 5; i++) tx(chaseCC, onDay(y, mo, Math.ceil(between(1, 28))), pick(['Trader Joe\'s', 'Whole Foods Market', 'H Mart']), between(28, 95), 'USD', 'FOOD_AND_DRINK', 'GROCERIES');
    for (let i = 0; i < 6; i++) tx(chaseCC, onDay(y, mo, Math.ceil(between(1, 28))), pick(['Chipotle', 'Sweetgreen', 'Joe\'s Shanghai', 'Shake Shack', 'Ippudo']), between(13, 48), 'USD', 'FOOD_AND_DRINK', 'RESTAURANT');
    for (let i = 0; i < 7; i++) tx(chaseCC, onDay(y, mo, Math.ceil(between(1, 28))), 'Starbucks', between(5.5, 8.5), 'USD', 'FOOD_AND_DRINK', 'COFFEE');
    for (let i = 0; i < 3; i++) tx(chaseCC, onDay(y, mo, Math.ceil(between(1, 28))), 'Amazon', between(14, 130), 'USD', 'GENERAL_MERCHANDISE', 'ONLINE_MARKETPLACES');
    for (let i = 0; i < 4; i++) tx(chaseCC, onDay(y, mo, Math.ceil(between(1, 28))), 'Uber', between(11, 34), 'USD', 'TRANSPORTATION', 'TAXIS_AND_RIDE_SHARES');
    // Netflix raised its price three months ago, and the news subscription was
    // cancelled five months ago — both are things a person should be told, so
    // the demo has to actually contain them.
    tx(chaseCC, onDay(y, mo, 3), 'Netflix', ago <= 2 ? 17.99 : 15.49, 'USD', 'ENTERTAINMENT', 'TV_AND_MOVIES');
    if (ago >= 5) tx(chaseCC, onDay(y, mo, 21), 'NYT Digital', 12.99, 'USD', 'ENTERTAINMENT', 'NEWS');
    tx(chaseCC, onDay(y, mo, 7), 'Spotify', 11.99, 'USD', 'ENTERTAINMENT', 'MUSIC_AND_AUDIO');
    tx(chaseCC, onDay(y, mo, 9), 'Claude Pro', 20, 'USD', 'GENERAL_SERVICES', 'SOFTWARE');
    tx(chaseCC, onDay(y, mo, 11), 'iCloud+', 2.99, 'USD', 'GENERAL_SERVICES', 'SOFTWARE');
    tx(chaseCC, onDay(y, mo, 14), 'Crunch Fitness', 45, 'USD', 'PERSONAL_CARE', 'GYMS_AND_FITNESS_CENTERS');
    if (mo % 3 === 1) tx(chaseCC, onDay(y, mo, Math.ceil(between(15, 25))), 'Air Canada', between(320, 480), 'USD', 'TRAVEL', 'FLIGHTS');
  });

  // ---------- Fidelity (USD) ----------
  const fidelity = insertItem('Fidelity', 'fidelity');
  const secs = [
    ['VTI', 'Vanguard Total Stock Market ETF', 'etf', 289.4],
    ['VXUS', 'Vanguard Total Intl Stock ETF', 'etf', 64.2],
    ['AAPL', 'Apple Inc', 'equity', 232.1],
    ['FXAIX', 'Fidelity 500 Index Fund', 'mutual fund', 195.3],
    ['VOO', 'Vanguard S&P 500 ETF', 'etf', 540.2],
    ['BND', 'Vanguard Total Bond Market ETF', 'etf', 72.4],
    ['CUR:USD', 'US Dollar Cash', 'cash', 1],
  ];
  const insSec = db.prepare('INSERT OR REPLACE INTO securities (id, ticker, name, type, close_price, currency) VALUES (?, ?, ?, ?, ?, ?)');
  for (const [t, n, ty, p] of secs) insSec.run(t, t === 'CUR:USD' ? null : t, n, ty, p, 'USD');
  const insHold = db.prepare('INSERT OR REPLACE INTO holdings (account_id, security_id, quantity, value, cost_basis, currency) VALUES (?, ?, ?, ?, ?, ?)');

  const holdingsFor = (accId, rows) => {
    let total = 0;
    for (const [sec, qty, price, cost] of rows) {
      const value = cents(qty * price);
      insHold.run(accId, sec, qty, value, cost, 'USD');
      total += value;
    }
    return cents(total);
  };

  const fidBrok = insertAccount(fidelity, { name: 'Fidelity Brokerage', mask: '1180', type: 'investment', subtype: 'brokerage', currency: 'USD', balance: 0 });
  const fidBrokTotal = holdingsFor(fidBrok, [['VTI', 62, 289.4, 14880], ['AAPL', 24, 232.1, 4440], ['VXUS', 85, 64.2, 4930], ['CUR:USD', 1243.5, 1, 1243.5]]);
  const fidHsa = insertAccount(fidelity, { name: 'Fidelity HSA', mask: '3327', type: 'investment', subtype: 'hsa', currency: 'USD', balance: 0 });
  const fidHsaTotal = holdingsFor(fidHsa, [['FXAIX', 22, 195.3, 3520], ['CUR:USD', 312.8, 1, 312.8]]);
  db.prepare('UPDATE accounts SET balance_current = ? WHERE id = ?').run(fidBrokTotal, fidBrok);
  db.prepare('UPDATE accounts SET balance_current = ? WHERE id = ?').run(fidHsaTotal, fidHsa);
  snapshots(fidBrok, walkSeries(HISTORY_DAYS, fidBrokTotal * 0.62, fidBrokTotal, fidBrokTotal * 0.011));
  snapshots(fidHsa, walkSeries(HISTORY_DAYS, fidHsaTotal * 0.55, fidHsaTotal, fidHsaTotal * 0.009));

  // ---------- Vanguard (USD) ----------
  const vanguard = insertItem('Vanguard', 'vanguard');
  const vanRoth = insertAccount(vanguard, { name: 'Vanguard Roth IRA', mask: '9942', type: 'investment', subtype: 'roth', currency: 'USD', balance: 0 });
  const vanTotal = holdingsFor(vanRoth, [['VOO', 32, 540.2, 13760], ['BND', 45, 72.4, 3330]]);
  db.prepare('UPDATE accounts SET balance_current = ? WHERE id = ?').run(vanTotal, vanRoth);
  snapshots(vanRoth, walkSeries(HISTORY_DAYS, vanTotal * 0.6, vanTotal, vanTotal * 0.012));

  // Contributions into the tax-advantaged accounts, so the Plan page's
  // contribution-room view has something true to show. Plaid credits cash with a
  // NEGATIVE amount for money coming IN, and the readers rely on that sign.
  const insInvTx = { run: (...a) => db.prepare(`INSERT OR REPLACE INTO investment_transactions
    (id, account_id, security_id, date, type, subtype, quantity, price, amount, fees, name, currency)
    VALUES (?, ?, NULL, ?, 'cash', 'contribution', NULL, NULL, ?, 0, ?, 'USD')`).run(...a) };
  let invSeq = 0;
  // January carries a prior-year IRA contribution — the case that makes a Roth
  // look over its limit until the description is read.
  const jan = onDay(today.getFullYear(), 0, 18);
  if (jan <= today) {
    db.prepare(`INSERT OR REPLACE INTO investment_transactions
      (id, account_id, security_id, date, type, subtype, quantity, price, amount, fees, name, currency)
      VALUES (?, ?, NULL, ?, 'cash', 'contribution', NULL, NULL, ?, 0, ?, 'USD')`)
      .run('demo_inv_prior', vanRoth, iso(jan), -2000, 'CASH CONTRIBUTION PRIOR YEAR (Cash)');
  }
  eachMonth((y, mo) => {
    const roth = onDay(y, mo, 2);
    const hsa = onDay(y, mo, 15);
    if (roth <= today) insInvTx.run(`demo_inv_${invSeq++}`, vanRoth, iso(roth), -541.67, 'Roth IRA contribution');
    if (hsa <= today) insInvTx.run(`demo_inv_${invSeq++}`, fidHsa, iso(hsa), -300, 'HSA payroll contribution');
  });

  // ---------- RBC (CAD) ----------
  const rbc = insertItem('RBC Royal Bank', 'rbc');
  const rbcChk = insertAccount(rbc, { name: 'RBC Advantage Chequing', mask: '5510', type: 'depository', subtype: 'checking', currency: 'CAD', balance: 3121.75, available: 3121.75 });
  const rbcSav = insertAccount(rbc, { name: 'RBC High Interest eSavings', mask: '2208', type: 'depository', subtype: 'savings', currency: 'CAD', balance: 8404.9, available: 8404.9 });
  const rbcCC = insertAccount(rbc, { name: 'RBC ION+ Visa', mask: '6644', type: 'credit', subtype: 'credit card', currency: 'CAD', balance: 736.2, limit: 5000 });
  const rbcLoc = insertAccount(rbc, { name: 'RBC Student Line of Credit', mask: '0071', type: 'loan', subtype: 'line of credit', currency: 'CAD', balance: 5200 });

  snapshots(rbcChk, walkSeries(HISTORY_DAYS, 2400, 3121.75, 190));
  snapshots(rbcSav, walkSeries(HISTORY_DAYS, 6200, 8404.9, 30));
  const rbcCcSeries = sawtoothSeries(HISTORY_DAYS, 950); rbcCcSeries[HISTORY_DAYS - 1] = 736.2;
  snapshots(rbcCC, rbcCcSeries);
  snapshots(rbcLoc, walkSeries(HISTORY_DAYS, 6900, 5200, 15));

  eachMonth((y, mo) => {
    tx(rbcChk, onDay(y, mo, 25), 'ACME College TA Payroll', -1250, 'CAD', 'INCOME', 'INCOME_WAGES');
    const rbcPaid = cents(between(550, 950));
    tx(rbcChk, onDay(y, mo, 5), 'Payment to RBC Visa', rbcPaid, 'CAD', 'LOAN_PAYMENTS', 'CREDIT_CARD_PAYMENT');
    tx(rbcCC, onDay(y, mo, 5), 'Payment - Thank You', -rbcPaid, 'CAD', 'LOAN_PAYMENTS', 'CREDIT_CARD_PAYMENT');
    tx(rbcChk, onDay(y, mo, 20), 'Student LOC Payment', 145, 'CAD', 'LOAN_PAYMENTS', 'PERSONAL_LOAN_PAYMENT');
    tx(rbcLoc, onDay(y, mo, 20), 'Payment Received', -145, 'CAD', 'LOAN_PAYMENTS', 'PERSONAL_LOAN_PAYMENT');
    tx(rbcChk, onDay(y, mo, 8), 'Freedom Mobile', 45, 'CAD', 'GENERAL_SERVICES', 'PHONE');
    for (let i = 0; i < 3; i++) tx(rbcChk, onDay(y, mo, Math.ceil(between(1, 28))), 'Presto Card Reload', 20, 'CAD', 'TRANSPORTATION', 'PUBLIC_TRANSIT');
    if (mo === 8 || mo === 0) tx(rbcChk, onDay(y, mo, 10), 'ACME College Tuition', 2840, 'CAD', 'GENERAL_SERVICES', 'EDUCATION');

    for (let i = 0; i < 4; i++) tx(rbcCC, onDay(y, mo, Math.ceil(between(1, 28))), pick(['T&T Supermarket', 'No Frills', 'Loblaws']), between(22, 85), 'CAD', 'FOOD_AND_DRINK', 'GROCERIES');
    for (let i = 0; i < 5; i++) tx(rbcCC, onDay(y, mo, Math.ceil(between(1, 28))), pick(['Tim Hortons', 'A&W', 'Gyubee', 'KINKA Izakaya']), between(6, 52), 'CAD', 'FOOD_AND_DRINK', 'RESTAURANT');
    if (mo % 2 === 0) tx(rbcCC, onDay(y, mo, Math.ceil(between(5, 25))), 'Cineplex', between(16, 34), 'CAD', 'ENTERTAINMENT', 'TV_AND_MOVIES');
  });

  // ---------- Wealthsimple (CAD) ----------
  // A TFSA and an RRSP, because the registered-room view has nothing to say
  // without them and they are where most Canadians' investing actually happens.
  // Deliberately modest and deliberately CAD: the demo is a graduate student,
  // and the point of the card is the rules, not the balance.
  const ws = insertItem('Wealthsimple', 'wealthsimple');
  const wsTfsa = insertAccount(ws, { name: 'Wealthsimple TFSA', mask: '3391', type: 'investment', subtype: 'tfsa', currency: 'CAD', balance: 0 });
  const wsRrsp = insertAccount(ws, { name: 'Wealthsimple RRSP', mask: '3392', type: 'investment', subtype: 'rrsp', currency: 'CAD', balance: 0 });

  const insSecC = db.prepare('INSERT OR REPLACE INTO securities (id, ticker, name, type, close_price, currency) VALUES (?, ?, ?, ?, ?, ?)');
  for (const [t, n, ty, p] of [
    ['VEQT.TO', 'Vanguard All-Equity ETF Portfolio', 'etf', 44.82],
    ['XGRO.TO', 'iShares Core Growth ETF Portfolio', 'etf', 30.15],
    ['CUR:CAD', 'Canadian Dollar Cash', 'cash', 1],
  ]) insSecC.run(t, t === 'CUR:CAD' ? null : t, n, ty, p, 'CAD');
  const insHoldC = db.prepare('INSERT OR REPLACE INTO holdings (account_id, security_id, quantity, value, cost_basis, currency) VALUES (?, ?, ?, ?, ?, ?)');
  const holdCad = (accId, rows) => {
    let total = 0;
    for (const [sec, qty, price, cost] of rows) {
      const value = cents(qty * price);
      insHoldC.run(accId, sec, qty, value, cost, 'CAD');
      total += value;
    }
    db.prepare('UPDATE accounts SET balance_current = ? WHERE id = ?').run(cents(total), accId);
    return cents(total);
  };
  const tfsaTotal = holdCad(wsTfsa, [['VEQT.TO', 268, 44.82, 10420], ['CUR:CAD', 184.2, 1, 184.2]]);
  const rrspTotal = holdCad(wsRrsp, [['XGRO.TO', 141, 30.15, 3810]]);
  snapshots(wsTfsa, walkSeries(HISTORY_DAYS, tfsaTotal * 0.44, tfsaTotal, tfsaTotal * 0.012));
  snapshots(wsRrsp, walkSeries(HISTORY_DAYS, rrspTotal * 0.5, rrspTotal, rrspTotal * 0.013));

  const insInvTxCad = { run: (...a) => db.prepare(`INSERT OR REPLACE INTO investment_transactions
    (id, account_id, security_id, date, type, subtype, quantity, price, amount, fees, name, currency)
    VALUES (?, ?, NULL, ?, 'cash', 'contribution', NULL, NULL, ?, 0, ?, 'CAD')`).run(...a) };
  eachMonth((y, mo) => {
    const t = onDay(y, mo, 27);
    if (t <= today) insInvTxCad.run(`demo_inv_${invSeq++}`, wsTfsa, iso(t), -200, 'TFSA contribution');
  });
  // One RRSP top-up inside the first 60 days, which belongs to the PREVIOUS tax
  // year — the rule that makes an RRSP look over its limit until the date is read.
  const feb = onDay(today.getFullYear(), 1, 24);
  if (feb <= today) insInvTxCad.run('demo_inv_rrsp_prior', wsRrsp, iso(feb), -1500, 'RRSP contribution (prior year)');

  seedTaxDemo({ ws, rbcSav, rbcCC, chaseSav, chaseCC, fidBrok });
  // After the tax data, so the redrawn investment histories carry its dividends too.
  seedInvestmentPerformance();
  applyAllRules(); // kinds and pairs for the seeded ledger, as after a sync
  return true;
}

// ---------- investment performance ----------
//
// Added after the seed above, and kept apart from it. The investment histories
// above are random walks that never heard of the contributions beside them: the
// Roth's balance doesn't move on the day $541.67 lands in it. That was harmless
// while nothing measured returns, but a time-weighted return reads a deposit the
// balance ignores as a loss of exactly that much, and the demo would show every
// saver losing money. So this:
//   1. gives the taxable brokerage the deposits (and one withdrawal) it never
//      had, and gives the funds the dividends they would pay, and
//   2. redraws each investment account's history as a market path with those
//      cash flows actually in it — ending on exactly the balance the seed set,
//      so every total, holding and contribution figure stays what it was.
// Its own RNG, so nothing drawn above changes.
function seedInvestmentPerformance() {
  // Two generators: one for the market, one for dividend amounts. How many
  // dividends fall inside the window depends on today's month, and sharing one
  // generator would hand the demo a different market every month.
  const rng = mulberry32(4701);
  const market = mulberry32(305);
  const gauss = () => Math.sqrt(-2 * Math.log(market() || 1e-12)) * Math.cos(2 * Math.PI * market());
  const span = (lo, hi) => cents(lo + rng() * (hi - lo));
  const accounts = db.prepare(`
    SELECT a.id, a.name, a.currency, a.balance_current AS balance FROM accounts a JOIN items i ON i.id = a.item_id
    WHERE i.is_demo = 1 AND a.type = 'investment'`).all();
  const acct = Object.fromEntries(accounts.map((a) => [a.name, a]));
  const cash = (id, a, date, subtype, amount, name) => {
    if (!a || date > today) return;
    db.prepare(`INSERT OR REPLACE INTO investment_transactions
      (id, account_id, security_id, date, type, subtype, quantity, price, amount, fees, name, currency)
      VALUES (?, ?, NULL, ?, 'cash', ?, NULL, NULL, ?, 0, ?, ?)`).run(id, a.id, iso(date), subtype, amount, name, a.currency);
  };

  // Money in from outside the brokerage: a bonus deposited a year ago and a
  // withdrawal for a trip, so both directions have something to show. Both sit
  // well before the last three whole months on purpose — the money-flow view
  // counts deposits as money moved into investments, and the demo's steady
  // "kept but left in chequing" pattern is one of the things it exists to show.
  // Dividends: quarterly for the US ETFs, once a year in December for the
  // Canadian all-in-one fund and the index mutual fund, the way they pay.
  let n = 0;
  eachMonth((y, mo, _d, ago) => {
    if (ago === 12) cash(`demo_perf_${n++}`, acct['Fidelity Brokerage'], onDay(y, mo, 10), 'deposit', -4000, 'Electronic funds transfer received');
    if (ago === 7) cash(`demo_perf_${n++}`, acct['Fidelity Brokerage'], onDay(y, mo, 19), 'withdrawal', 2000, 'Electronic funds transfer paid');
    if (mo % 3 === 2) {
      cash(`demo_perf_${n++}`, acct['Fidelity Brokerage'], onDay(y, mo, 26), 'dividend', -span(92, 118), 'Dividend received VTI');
      cash(`demo_perf_${n++}`, acct['Fidelity Brokerage'], onDay(y, mo, 26), 'dividend', -span(30, 44), 'Dividend received VXUS');
      cash(`demo_perf_${n++}`, acct['Vanguard Roth IRA'], onDay(y, mo, 27), 'dividend', -span(58, 74), 'Dividend received VOO');
      cash(`demo_perf_${n++}`, acct['Vanguard Roth IRA'], onDay(y, mo, 27), 'interest', -span(9, 13), 'Interest BND');
    }
    if (mo === 11) {
      cash(`demo_perf_${n++}`, acct['Wealthsimple TFSA'], onDay(y, mo, 30), 'dividend', -span(168, 196), 'Distribution VEQT');
      cash(`demo_perf_${n++}`, acct['Fidelity HSA'], onDay(y, mo, 22), 'dividend', -span(44, 56), 'Dividend received FXAIX');
    }
  });

  // One market per currency, on calendar days: roughly 9% a year for stocks
  // with a correction about seven months ago that recovers, and a quiet 3% for
  // bonds. Each account blends the two by what it holds.
  const days = HISTORY_DAYS;
  const path = (mu, vol, dip) => {
    const shape = (t) => -dip * Math.exp(-(((t - (days - 210)) / 38) ** 2));
    const out = [0];
    for (let t = 1; t < days; t++) {
      out.push(Math.exp(Math.log(1 + mu) / 365 + (vol / Math.sqrt(365)) * gauss() + shape(t) - shape(t - 1)) - 1);
    }
    return out;
  };
  const markets = {
    USD: { eq: path(0.09, 0.13, 0.11), bd: path(0.03, 0.04, 0.015) },
    CAD: { eq: path(0.085, 0.12, 0.10), bd: path(0.03, 0.04, 0.015) },
  };
  const equityShare = {
    'Fidelity Brokerage': 0.96, 'Fidelity HSA': 0.93, 'Vanguard Roth IRA': 0.8,
    'Wealthsimple TFSA': 0.985, 'Wealthsimple RRSP': 0.8,
  };

  const index = new Map(Array.from({ length: days }, (_, i) => [iso(daysAgo(days - 1 - i)), i]));
  for (const [name, w] of Object.entries(equityShare)) {
    const a = acct[name];
    if (!a) continue;
    const m = markets[a.currency];
    const r = m.eq.map((e, t) => w * e + (1 - w) * m.bd[t]);
    const flows = new Array(days).fill(0);
    for (const f of db.prepare(`SELECT date, -amount AS amount FROM investment_transactions
      WHERE account_id = ? AND type = 'cash' AND subtype IN ('contribution', 'deposit', 'withdrawal')`).all(a.id)) {
      if (index.has(f.date)) flows[index.get(f.date)] += f.amount;
    }
    // Value from an opening balance x is x·growth plus what the flows grow to,
    // so the opening balance that lands on today's figure is one division.
    // Each day's flow is invested at the start of that day, the way
    // reconstruct.js values a day's transactions.
    let growth = 1;
    let fromFlows = 0;
    for (let t = 1; t < days; t++) {
      growth *= 1 + r[t];
      fromFlows = (fromFlows + flows[t]) * (1 + r[t]);
    }
    const open = (a.balance - fromFlows) / growth;
    if (!(open > 0)) continue; // keep the seed's own walk rather than start below zero
    const series = [open];
    for (let t = 1; t < days; t++) series.push((series[t - 1] + flows[t]) * (1 + r[t]));
    series[days - 1] = a.balance;
    snapshots(a.id, series.map(cents));
  }
}

// ---------- the tax helper's raw material ----------
//
// Kept apart from the seed above so that nothing it adds can change a figure an
// existing page or test was built on: no new holdings, no balances moved, and the
// one new account is a non-registered one that has already sold everything it
// bought. What it adds is the stuff a tax return is made of and a bank feed
// rarely shows on its own — a little interest, dividends, a couple of donations
// and a dentist, and sales that exercise each rule the helper has to get right:
// a lot held over a year next to one that wasn't, a loss bought back inside 30
// days in each country, and an average cost across two purchases.
function seedTaxDemo({ ws, rbcSav, rbcCC, chaseSav, chaseCC, fidBrok }) {
  const at = (n) => daysAgo(n);
  // Interest on the two savings accounts, monthly. Money in is negative.
  eachMonth((y, mo) => {
    tx(rbcSav, onDay(y, mo, 28), 'Interest earned', -between(12, 19), 'CAD', 'INCOME', 'INCOME_INTEREST_EARNED');
    tx(chaseSav, onDay(y, mo, 28), 'Interest payment', -between(3, 6), 'USD', 'INCOME', 'INCOME_INTEREST_EARNED');
  });
  // Plaid's sign convention: money out is positive, so a gift is positive.
  for (const [acct, n, name, amount, cur] of [
    [rbcCC, 300, 'Canadian Red Cross', 50, 'CAD'],
    [rbcCC, 44, 'SickKids Foundation', 100, 'CAD'],
    [chaseCC, 118, 'Doctors Without Borders USA', 60, 'USD'],
  ]) tx(acct, at(n), name, amount, cur, 'GOVERNMENT_AND_NON_PROFIT', 'DONATIONS');
  tx(rbcCC, at(81), 'Bloor West Dental', 180, 'CAD', 'MEDICAL', 'DENTAL_CARE');
  tx(rbcCC, at(19), 'Shoppers Drug Mart Pharmacy', 32.5, 'CAD', 'MEDICAL', 'PHARMACIES_AND_SUPPLEMENTS');

  const sec = db.prepare('INSERT OR IGNORE INTO securities (id, ticker, name, type, close_price, currency) VALUES (?, ?, ?, ?, ?, ?)');
  sec.run('MSFT', 'MSFT', 'Microsoft Corp', 'equity', 430.5, 'USD');
  sec.run('TSLA', 'TSLA', 'Tesla Inc', 'equity', 244.8, 'USD');
  sec.run('XEQT.TO', 'XEQT.TO', 'iShares Core Equity ETF Portfolio', 'etf', 34.1, 'CAD');
  sec.run('VFV.TO', 'VFV.TO', 'Vanguard S&P 500 Index ETF', 'etf', 146.2, 'CAD');

  // A taxable CAD account, empty today because everything it bought was sold.
  const wsPersonal = insertAccount(ws, { name: 'Wealthsimple Personal', mask: '3393', type: 'investment', subtype: 'non-registered', currency: 'CAD', balance: 0 });

  let n = 0;
  const trade = (acct, days, security, type, qty, price, cur) => {
    const d = at(days);
    if (d > today) return;
    const amount = cents(type === 'buy' ? qty * price : -qty * price);
    db.prepare(`INSERT OR REPLACE INTO investment_transactions
      (id, account_id, security_id, date, type, subtype, quantity, price, amount, fees, name, currency)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`)
      .run(`demo_tax_${n++}`, acct, security, iso(d), type, type, type === 'buy' ? qty : -qty, price, amount,
        `${type === 'buy' ? 'BOUGHT' : 'SOLD'} ${security}`, cur);
  };
  const dividend = (acct, days, security, amount, cur) => {
    const d = at(days);
    if (d > today) return;
    db.prepare(`INSERT OR REPLACE INTO investment_transactions
      (id, account_id, security_id, date, type, subtype, quantity, price, amount, fees, name, currency)
      VALUES (?, ?, ?, ?, 'cash', 'dividend', NULL, NULL, ?, 0, ?, ?)`)
      .run(`demo_tax_${n++}`, acct, security, iso(d), -amount, `DIVIDEND ${security}`, cur);
  };

  // US, first in first out: ten shares held well over a year and five that
  // weren't, sold together — one sale, two holding periods.
  trade(fidBrok, 430, 'MSFT', 'buy', 10, 310, 'USD');
  trade(fidBrok, 120, 'MSFT', 'buy', 5, 405, 'USD');
  trade(fidBrok, 35, 'MSFT', 'sell', 15, 430, 'USD');
  // A loss, bought back twelve days later: a wash sale.
  trade(fidBrok, 95, 'TSLA', 'buy', 8, 260, 'USD');
  trade(fidBrok, 62, 'TSLA', 'sell', 8, 205, 'USD');
  trade(fidBrok, 50, 'TSLA', 'buy', 8, 215, 'USD');
  trade(fidBrok, 15, 'TSLA', 'sell', 8, 245, 'USD');
  for (const d of [280, 190, 100, 10]) dividend(fidBrok, d, 'VTI', 58.9, 'USD');

  // Canada, average cost: two purchases at different prices, sold as one pool.
  trade(wsPersonal, 420, 'XEQT.TO', 'buy', 50, 27.8, 'CAD');
  trade(wsPersonal, 160, 'XEQT.TO', 'buy', 30, 31.9, 'CAD');
  trade(wsPersonal, 28, 'XEQT.TO', 'sell', 80, 34.1, 'CAD');
  for (const d of [300, 210, 120, 40]) dividend(wsPersonal, d, 'XEQT.TO', 21.4, 'CAD');
  // A loss with the same ETF bought back inside 30 days and still held at the
  // end of them: a superficial loss.
  trade(wsPersonal, 130, 'VFV.TO', 'buy', 20, 142, 'CAD');
  trade(wsPersonal, 75, 'VFV.TO', 'sell', 20, 131, 'CAD');
  trade(wsPersonal, 60, 'VFV.TO', 'buy', 20, 129, 'CAD');
  trade(wsPersonal, 12, 'VFV.TO', 'sell', 20, 146, 'CAD');
}
