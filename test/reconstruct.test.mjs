// Reconstruction's trust rules: which transactions get replayed when walking an
// investment account's history back from today's holdings.
//
// Pure log-vs-holdings checks — no prices, no network. The motivating case: a
// stock plan reported monthly "Distribution" transfers worth ~20× the shares
// actually held, and the walk back drew a −$500k net worth.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.FINSTORE_DB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-recon-test-'));
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';

const { seedDemo } = await import('../server/demo.js');
const { default: db } = await import('../server/db.js');
const { unitDeltasByDate } = await import('../server/reconstruct.js');
seedDemo();

const item = db.prepare('SELECT id FROM items LIMIT 1').get().id;
let n = 0;
function account(name) {
  return Number(db.prepare(`INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current)
    VALUES (?, ?, ?, 'investment', 'brokerage', 'USD', 0)`).run(item, `recon-${name}`, name).lastInsertRowid);
}
function tx(acct, date, type, quantity, sec = 'SEC', name = null) {
  db.prepare(`INSERT INTO investment_transactions (id, account_id, security_id, date, type, subtype, quantity, price, amount, name)
    VALUES (?, ?, ?, ?, ?, ?, ?, 100, ?, ?)`).run(`rt-${++n}`, acct, sec, date, type, type, quantity, quantity * 100, name);
}
const startQty = (byDate, held, sec = 'SEC') => held - [...byDate.values()].reduce((s, m) => s + (m.get(sec) || 0), 0);

test('grant bookkeeping posing as transfers is set aside; real buys are kept', () => {
  const a = account('stock plan');
  tx(a, '2025-11-28', 'buy', 15.45);
  tx(a, '2025-12-30', 'buy', 7.73);
  for (const d of ['2025-11-25', '2025-12-25', '2026-01-24']) {
    for (let g = 0; g < 13; g++) tx(a, d, 'transfer', 13, 'SEC', 'Distribution');
  }
  const held = new Map([['SEC', 30]]);
  const { byDate, distrusted } = unitDeltasByDate(a, held);
  assert.deepEqual(distrusted, [{ security_id: 'SEC', dropped: 'transfers', rows: 39 }]);
  assert.equal(Math.round(startQty(byDate, 30) * 100) / 100, 6.82); // 30 − 15.45 − 7.73: never negative
});

test('small drift is replayed as reported — rounding is not a reason to discard history', () => {
  const a = account('brokerage');
  tx(a, '2026-01-05', 'buy', 40);
  tx(a, '2026-03-05', 'buy', 25.54);
  tx(a, '2026-06-05', 'sell', -0.0001);
  const { byDate, distrusted } = unitDeltasByDate(a, new Map([['SEC', 64.81]]));
  assert.deepEqual(distrusted, []);
  assert.ok(startQty(byDate, 64.81) < 0 && startQty(byDate, 64.81) > -1); // slightly short, and left alone
});

test('401(k) source/fund pairs still net out, and their mild drift is tolerated', () => {
  const a = account('401k');
  tx(a, '2026-02-01', 'transfer', 10, 'FUND', 'Source to Source/Fund to Fund Transfer In');
  tx(a, '2026-02-01', 'transfer', -10, 'FUND', 'Source to Source/Fund to Fund Transfer Out');
  tx(a, '2026-03-01', 'transfer', 12, 'FUND', 'Source to Source/Fund to Fund Transfer In');
  const { byDate, distrusted } = unitDeltasByDate(a, new Map([['FUND', 20]]));
  assert.deepEqual(distrusted, []);
  assert.equal(startQty(byDate, 20, 'FUND'), -2); // negative leg dropped as before: 20 − 10 − 12
});

test('a security whose buys alone still contradict holdings is not replayed at all', () => {
  const a = account('nonsense');
  tx(a, '2026-01-01', 'buy', 500);
  tx(a, '2026-02-01', 'transfer', 50);
  const { byDate, distrusted } = unitDeltasByDate(a, new Map([['SEC', 10]]));
  assert.deepEqual(distrusted, [{ security_id: 'SEC', dropped: 'all', rows: 2 }]);
  assert.equal(byDate.size, 0);
});

// ---------- estimates meet the readings ----------

const { anchorToReadings, currentPositions } = await import('../server/reconstruct.js');

test('estimates take their level from the readings, with no step where they meet', () => {
  // The walk runs $9,000 high (a vest the log never recorded): readings on the
  // 2nd and the 6th, estimates between and around them.
  const walked = new Map([
    ['2026-08-01', 37000], ['2026-08-02', 37500], ['2026-08-03', 37200], ['2026-08-04', 37400],
    ['2026-08-05', 37100], ['2026-08-06', 37300], ['2026-08-07', 37600],
  ]);
  const readings = [{ date: '2026-08-02', balance: 28500 }, { date: '2026-08-06', balance: 28100 }];
  const out = anchorToReadings(walked, readings);
  assert.deepEqual([...out.keys()], ['2026-08-01', '2026-08-03', '2026-08-04', '2026-08-05', '2026-08-07'], 'read days are left to their readings');
  assert.equal(out.get('2026-08-01'), 28000, 'before the first reading: its gap, carried back');
  // Gap −9,000 on the 2nd, −9,200 on the 6th, spread evenly between.
  assert.equal(out.get('2026-08-03'), 37200 - 9050);
  assert.equal(out.get('2026-08-04'), 37400 - 9100);
  assert.equal(out.get('2026-08-05'), 37100 - 9150);
  assert.equal(out.get('2026-08-07'), 37600 - 9200, 'after the last reading: its gap, carried forward');
  // An account opened inside the log held nothing before it: the gap starts from nothing.
  const born = anchorToReadings(walked, readings.slice(1), { bornOn: '2026-08-01' });
  assert.equal(born.get('2026-08-01'), 37000);
  assert.equal(born.get('2026-08-03'), 37200 - 9200 / 5 * 2);
  assert.deepEqual(anchorToReadings(walked, []).get('2026-08-04'), 37400, 'no readings: the walk as it is');
});

test('a cash sweep the holdings leave out is rebuilt from what moves the cash, on the trade date', () => {
  // Fidelity's shape: a deposit as a cash row, the buy it pays for, and the
  // money-market fund's own sweep rows a business day later. Holdings list the
  // stock but not the fund; the balance holds the cash beyond it.
  const a = account('fidelity');
  db.prepare("INSERT OR IGNORE INTO securities (id, ticker, name, type) VALUES ('SWP', 'SPAXX', 'Government Money Market', 'cash')").run();
  db.prepare("INSERT OR IGNORE INTO securities (id, ticker, name, type) VALUES ('SEC', 'SECX', 'A stock', 'equity')").run();
  const row = (date, type, sec, quantity, amount) => db.prepare(`INSERT INTO investment_transactions (id, account_id, security_id, date, type, subtype, quantity, price, amount, name)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, '')`).run(`rt-${++n}`, a, sec, date, type, type, quantity, amount);
  row('2026-03-02', 'cash', null, 0, -10000); // deposit: cash in
  row('2026-03-02', 'buy', 'SWP', 10000, 10000); // swept into the fund
  row('2026-03-05', 'buy', 'SEC', 60, 6000); // bought on the 5th…
  row('2026-03-06', 'sell', 'SWP', -6000, -6000); // …paid for from the fund on the 6th
  row('2026-03-20', 'cash', null, 0, -12.5); // interest, as a cash row
  db.prepare('INSERT INTO holdings (account_id, security_id, quantity, value, currency) VALUES (?, ?, 60, 6000, ?)').run(a, 'SEC', 'USD');
  db.prepare('UPDATE accounts SET balance_current = 10012.5 WHERE id = ?').run(a);

  const current = currentPositions(a);
  assert.equal(current.get('SWP'), 4012.5, 'cash today is what the deposits, trades and interest leave');
  const { byDate, distrusted } = unitDeltasByDate(a, current);
  assert.deepEqual(distrusted, []);
  assert.equal(byDate.get('2026-03-02').get('SWP'), 10000, 'the deposit is cash the day it is booked');
  assert.equal(byDate.get('2026-03-05').get('SWP'), -6000, 'the buy spends it the day it trades, not when the sweep settles');
  assert.equal(byDate.get('2026-03-06'), undefined, 'the sweep rows themselves move nothing');
  assert.equal(startQty(byDate, 4012.5, 'SWP'), 0, 'and it all walks back to nothing before the account existed');
});

test('a transfer the balance shows days after it was booked is dated by the balance', async () => {
  const { postingShifts } = await import('../server/posting.js');
  const readings = [
    { date: '2026-08-19', balance: 47805 }, { date: '2026-08-21', balance: 47795 }, { date: '2026-08-22', balance: 57526 },
  ];
  // Booked on the 20th; the reading on the 21st doesn't show it, the 22nd does.
  assert.deepEqual([...postingShifts(0, [{ date: '2026-08-20', amount: 10000 }], readings)], [['2026-08-20', '2026-08-22']]);
  // The first reading already shows it: as booked.
  const prompt = [{ date: '2026-08-19', balance: 47805 }, { date: '2026-08-20', balance: 57700 }, { date: '2026-08-21', balance: 57600 }];
  assert.equal(postingShifts(0, [{ date: '2026-08-20', amount: 10000 }], prompt).size, 0);
  // No reading in the window, or none before it to measure from: as booked.
  assert.equal(postingShifts(0, [{ date: '2026-07-01', amount: 10000 }], readings).size, 0);
  assert.equal(postingShifts(0, [{ date: '2026-08-10', amount: 10000 }], readings.slice(1)).size, 0);
  // A market move the other way in between is not read as the transfer landing.
  const noisy = [{ date: '2026-08-19', balance: 47805 }, { date: '2026-08-21', balance: 47795 }, { date: '2026-08-22', balance: 41000 }];
  assert.equal(postingShifts(0, [{ date: '2026-08-20', amount: 10000 }], noisy).size, 0);
  // A withdrawal waits the same way.
  const out = [{ date: '2026-03-01', balance: 20000 }, { date: '2026-03-03', balance: 20050 }, { date: '2026-03-04', balance: 15100 }];
  assert.deepEqual([...postingShifts(0, [{ date: '2026-03-02', amount: -5000 }], out)], [['2026-03-02', '2026-03-04']]);
});
