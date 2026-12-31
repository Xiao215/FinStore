// Phase 3C: the securities master and the importers that remember their columns.
//
// The master is what every holding IS — class, region, fee, the market a fund
// holds, whether it is the employer's stock — seeded from a short fund list and
// the feed's security type, and corrected by the person. The tests hold it to
// three promises: a person's edit survives every re-seed, "not classified" is
// the exception and is counted, and the portfolio and allocation views read
// the master rather than tables of their own.
//
// The importers are held to one: a layout confirmed once for an account is the
// layout the next file into that account is read with — before any guess, and
// before the bank signatures that used to be the whole mechanism.
//
//   npm test
//
// No network, no Plaid keys, and the real ledger in data/ is never opened.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-phase3c-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';

const { seedDemo } = await import('../server/demo.js');
const S = await import('../server/securities.js');
const I = await import('../server/importcsv.js');
const M = await import('../server/importmap.js');
const { portfolioAnalysis } = await import('../server/portfolio.js');
const { allocation } = await import('../server/performance.js');
const db = (await import('../server/db.js')).default;
const express = (await import('express')).default;
const importRoutes = (await import('../server/routes/import.js')).default;
const securityRoutes = (await import('../server/routes/securities.js')).default;

seedDemo();

const app = express();
app.use(express.json());
app.use(importRoutes);
app.use(securityRoutes);
const server = http.createServer(app);
server.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}/api`;
const call = async (method, p, body) => {
  const r = await fetch(base + p, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json() };
};

process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
test.after(() => server.close());

const masterRow = (key) => db.prepare('SELECT * FROM securities_master WHERE key = ?').get(key);
const invRows = (accountId) => db.prepare(`
  SELECT date, type, subtype, quantity, price, amount, security_id FROM investment_transactions WHERE account_id = ? ORDER BY date, id`).all(accountId);

// ------------------------------------------------------------ the master --

test('seeding writes the fund list and the feed’s securities; a user edit survives a re-seed', () => {
  S.seedSecuritiesMaster();
  const vti = masterRow('VTI');
  assert.equal(vti.source, 'seeded');
  assert.equal(vti.asset_class, 'equity_fund');
  assert.equal(vti.look_through, 'us_total_market');
  assert.equal(vti.expense_ratio, 0.03);
  // The Canadian listing is keyed on its bare symbol, with its region split.
  assert.deepEqual(JSON.parse(masterRow('XGRO').weights), { us_equity: 0.36, ca_equity: 0.20, intl_equity: 0.24, bonds: 0.20 });
  // A security the feed delivered gets a row from its type.
  assert.equal(masterRow('AAPL').source, 'plaid');
  // Cash is cash wherever it appears; it needs no row.
  assert.equal(masterRow('id:CUR:USD'), undefined);

  const edited = S.updateSecurity('VTI', { expenseRatio: 0.05, employerStock: false });
  assert.equal(edited.source, 'user');
  assert.equal(edited.expense_ratio, 0.05);
  S.seedSecuritiesMaster();
  S.seedSecuritiesMaster();
  assert.equal(masterRow('VTI').expense_ratio, 0.05, 'the person’s figure, not the seed’s');
  assert.equal(masterRow('VTI').source, 'user');
  assert.equal(masterRow('VTI').look_through, 'us_total_market', 'and the rest of the row is kept as it was');

  // Undoing the edit hands the row back to the seeds.
  S.resetSecurity('VTI');
  assert.equal(masterRow('VTI').source, 'seeded');
  assert.equal(masterRow('VTI').expense_ratio, 0.03);
  assert.throws(() => S.resetSecurity('VTI'), (e) => e.status === 404, 'nothing of yours left to undo');
});

test('an individual stock defaults to a single-company equity class, placed by its listing', () => {
  const aapl = S.resolveSecurity({ security_id: 'AAPL', ticker: 'AAPL', name: 'Apple Inc', type: 'equity', currency: 'USD' });
  assert.equal(aapl.asset_class, 'stock');
  assert.equal(aapl.region, 'us');
  assert.equal(S.isFund(aapl), false, 'one company is not a fund');
  assert.deepEqual(S.allocationSplit(aapl), { us_equity: 1 });

  const ca = S.defaultFor({ ticker: 'ACME.TO', name: 'ACME Corp', type: 'equity', currency: 'CAD' });
  assert.equal(ca.asset_class, 'stock');
  assert.equal(ca.region, 'ca');
  // A listing that says nothing FinStore can read is a stock of no region:
  // classified for the asset mix, left out of the regional split.
  const eur = S.defaultFor({ ticker: 'ACME', name: 'ACME AG', type: 'equity', currency: 'EUR' });
  assert.equal(eur.asset_class, 'stock');
  assert.equal(eur.region, null);
  assert.equal(S.allocationSplit({ ...eur, cash: false }), null);
  assert.deepEqual(S.mixOf(eur), { equity: 1 });

  // An ETF the master has never heard of is NOT guessed from its wrapper.
  assert.equal(S.defaultFor({ ticker: 'ZZZQ', name: 'Example Thematic ETF', type: 'etf', currency: 'USD' }).asset_class, null);
});

test('a target-date fund is a blend, never a concentration risk', () => {
  for (const name of ['Vanguard Target Retirement 2055 Fund', 'LifePath Index 2050 Q', 'Freedom 2045 Fund', 'Tgt Retire 2060 Trust']) {
    const e = S.defaultFor({ ticker: null, security_id: 'x', name, type: 'mutual fund', currency: 'USD' });
    assert.equal(e.asset_class, 'blended', name);
    assert.equal(S.isFund(e), true);
    assert.deepEqual(S.mixOf(e), { blended: 1 });
    assert.deepEqual(S.allocationSplit({ ...e, cash: false }), { blended: 1 });
  }
  // The word alone is not enough: a company called Target is a company.
  assert.equal(S.defaultFor({ ticker: 'TGT', name: 'Target Corp', type: 'equity', currency: 'USD' }).asset_class, 'stock');
});

// ------------------------------------------------- holdings and the views --

const HOLDINGS = `Positions as of 2026-11-13
Symbol,Description,Quantity,Price,Market Value,Cost Basis
VTI,Total Stock Market ETF,10,300.00,"3,000.00",2500.00
ACME,ACME Corp,5,20.00,100.00,80.00
,Target Retirement 2055 Trust,100,50.00,5000.00,
Cash,Cash & Cash Investments,,,250.00,
Account Total,,,,8350.00,
`;

let eurAccount;
test('a holdings list imports as one snapshot, and the views read the master — with the unclassified counted', () => {
  const p = I.previewCsv(HOLDINGS, { mode: 'holdings' });
  assert.equal(p.kind, 'holdings');
  assert.deepEqual(p.problems, []);
  assert.equal(p.counts.readable, 4, 'the total line is a sum, not a holding');
  assert.equal(p.total, 8350);

  const r = I.importCsv({ text: HOLDINGS, mode: 'holdings', newAccount: { name: 'ACME plan', type: 'investment', subtype: 'brokerage', currency: 'EUR' } });
  eurAccount = r.accountId;
  assert.equal(r.holdings, 4);
  assert.equal(r.total, 8350);
  const held = db.prepare('SELECT security_id, quantity, value FROM holdings WHERE account_id = ? ORDER BY value DESC').all(r.accountId);
  assert.equal(held.length, 4);
  assert.equal(held.find((h) => h.security_id === 'VTI').value, 3000, 'a ticker FinStore knows is that security');
  assert.ok(held.some((h) => h.security_id === 'CUR:EUR' && h.value === 250), 'the cash line is the account currency’s cash');
  assert.equal(db.prepare('SELECT balance_current FROM accounts WHERE id = ?').get(r.accountId).balance_current, 8350);

  // What the master makes of it: VTI is seeded, the trust is a target-date
  // blend by its name, ACME arrived with no type and is not classified.
  const a = portfolioAnalysis({ currency: 'EUR' });
  assert.equal(a.available, true);
  assert.deepEqual(a.unclassified, { count: 1, value: 100, share: 1.2 });
  assert.deepEqual(a.overlap.unknown.map((u) => u.label), ['ACME']);
  assert.equal(a.mix.find((m) => m.key === 'blended').value, 5000);
  assert.equal(a.mix.find((m) => m.key === 'equity').value, 3000);
  // The target-date fund is the largest position and over the threshold —
  // but it is a fund, so it is not called a single-company bet.
  assert.equal(a.concentration.top.label, 'Target Retirement 2055 Trust');
  assert.equal(a.concentration.flagged, true);
  assert.equal(a.concentration.top.diversified, true);
  assert.equal(a.concentration.employerStock, null);
  assert.equal(a.fees.funds.find((f) => f.label === 'VTI').expensePct, 0.03, 'fees come from the master');

  const before = allocation({ currency: 'EUR' });
  assert.equal(before.unclassifiedCount, 1);
  assert.deepEqual(before.rows.map((x) => [x.key, x.value]), [['us_equity', 3000], ['blended', 5000], ['cash', 250]]);
});

test('allocation and the look-through read the person’s edit; employer stock is named', async () => {
  const listed = await call('GET', '/securities');
  assert.equal(listed.status, 200);
  const acme = listed.body.securities.find((s) => s.key === 'ACME');
  assert.equal(acme.assetClass, null);
  assert.equal(listed.body.unclassified, 1, 'how many held securities FinStore can’t classify');
  assert.equal(listed.body.securities[listed.body.securities.length - 1].key, 'ACME', 'listed last, after the classified ones');

  const bad = await call('PUT', '/securities/ACME', { assetClass: 'meme' });
  assert.equal(bad.status, 400);
  const badWeights = await call('PUT', '/securities/ACME', { weights: { us_equity: 0.5 } });
  assert.equal(badWeights.status, 400);

  const put = await call('PUT', '/securities/ACME', { assetClass: 'stock', region: 'us', employerStock: true });
  assert.equal(put.status, 200);
  assert.equal(put.body.source, 'user');

  const a = portfolioAnalysis({ currency: 'EUR' });
  assert.equal(a.unclassified.count, 0);
  assert.deepEqual(a.concentration.employerStock, { value: 100, share: 1.2, holdings: ['ACME'] });
  assert.ok(a.notes.some((n) => /ACME is your employer's stock/.test(n)));

  const after = allocation({ currency: 'EUR' });
  assert.equal(after.unclassifiedCount, 0);
  assert.equal(after.rows.find((x) => x.key === 'us_equity').value, 3100, 'the stock counts once the master places it');

  // Changing a seeded fund changes where it lands, too.
  await call('PUT', '/securities/VTI', { region: 'intl' });
  assert.equal(allocation({ currency: 'EUR' }).rows.find((x) => x.key === 'intl_equity').value, 3000);
  await call('DELETE', '/securities/VTI');
  assert.equal(allocation({ currency: 'EUR' }).rows.find((x) => x.key === 'intl_equity'), undefined);

  const after2 = await call('GET', '/securities');
  assert.equal(after2.body.unclassified, 0);
});

test('a linked account’s holdings are its feed’s: a holdings list is refused there', () => {
  const linked = db.prepare(`SELECT a.id FROM accounts a JOIN items i ON i.id = a.item_id WHERE a.type = 'investment' AND i.is_manual = 0 LIMIT 1`).get().id;
  assert.throws(() => I.importCsv({ text: HOLDINGS, mode: 'holdings', accountId: linked }), (e) => e.status === 400 && /reports its holdings itself/.test(e.message));
});

// ------------------------------------------------ investment activity CSV --

const ACTIVITY_1 = `Trade Date,Action,Ticker,Units,Unit Price,Net Amount,Memo
2026-09-02,Contribution,,,,500.00,Payroll contribution
2026-09-03,Buy,VTI,1.5,300.00,-450.00,Bought shares
2026-09-15,Dividend,VTI,,,3.21,Quarterly dividend
`;
// The same export a month later, with its columns in another order — read by
// header name, so it still reads.
const ACTIVITY_2 = `Ticker,Trade Date,Memo,Action,Units,Unit Price,Net Amount
,2026-10-01,Payroll contribution,Contribution,,,500.00
VTI,2026-10-02,Bought shares,Buy,2,250.00,-500.00
VTI,2026-10-20,Sold shares,Sell,1,260.00,260.00
`;

test('a generic investment CSV: mapped once, saved for the account, reused on the next file without mapping', () => {
  // Nothing about this layout is a known export: the date column isn't named
  // like one and the money runs the brokerage way (money in is positive).
  const mapping = { date: 0, activity: [1], symbol: 2, quantity: 3, price: 4, amount: 5, description: [6] };
  const r = I.importCsv({
    text: ACTIVITY_1, mapping, flipSign: true,
    newAccount: { name: 'ACME 401k', type: 'investment', subtype: '401k', currency: 'USD' },
  });
  assert.equal(r.inserted, 3);
  assert.equal(r.investments, true);
  assert.equal(r.mappingSource, 'request');
  assert.deepEqual(invRows(r.accountId), [
    { date: '2026-09-02', type: 'cash', subtype: 'contribution', quantity: null, price: null, amount: -500, security_id: null },
    { date: '2026-09-03', type: 'buy', subtype: 'buy', quantity: 1.5, price: 300, amount: 450, security_id: 'VTI' },
    { date: '2026-09-15', type: 'cash', subtype: 'dividend', quantity: null, price: null, amount: -3.21, security_id: null },
  ], 'in Plaid’s sign; the buy names the security whose units moved');

  const saved = M.getMapping(r.accountId, 'investment');
  assert.equal(saved.mapping.date, 'trade date', 'saved by header name');
  assert.deepEqual(saved.mapping.activity, ['action']);
  assert.equal(saved.mapping.symbol, 'ticker');
  assert.equal(saved.flipSign, true);

  // Without the account the second file is a stranger: no ticker or units.
  const cold = I.previewCsv(ACTIVITY_2);
  assert.equal(cold.mapping.symbol, null);
  // Into the account, the saved layout reads it — re-ordered columns and all.
  const warm = I.previewCsv(ACTIVITY_2, { accountId: r.accountId });
  assert.equal(warm.mappingSource, 'saved');
  assert.equal(warm.mapping.symbol, 0);
  assert.equal(warm.mapping.amount, 6);
  assert.match(warm.format.description, /columns you confirmed for ACME 401k/);

  const again = I.importCsv({ text: ACTIVITY_2, accountId: r.accountId });
  assert.equal(again.mappingSource, 'saved');
  assert.equal(again.inserted, 3);
  assert.deepEqual(invRows(r.accountId).slice(3), [
    { date: '2026-10-01', type: 'cash', subtype: 'contribution', quantity: null, price: null, amount: -500, security_id: null },
    { date: '2026-10-02', type: 'buy', subtype: 'buy', quantity: 2, price: 250, amount: 500, security_id: 'VTI' },
    { date: '2026-10-20', type: 'sell', subtype: 'sell', quantity: -1, price: 260, amount: -260, security_id: 'VTI' },
  ], 'read with the saved columns and the saved sign');
});

// --------------------------------------------------------- bank CSV layout --

// A Chase card export by its headers: the signature reads the Transaction Date
// and writes spending as negative. This person's card statement is booked by
// the Post Date instead — and that is what they confirmed.
const CARD_1 = `Transaction Date,Post Date,Description,Category,Type,Amount,Memo
09/14/2026,09/16/2026,ACME COFFEE,Food & Drink,Sale,-4.50,
09/20/2026,09/22/2026,ACME HARDWARE,Shopping,Sale,-32.10,
09/25/2026,09/26/2026,Payment Thank You,,Payment,200.00,
`;
const CARD_2 = `Transaction Date,Post Date,Description,Category,Type,Amount,Memo
10/13/2026,10/15/2026,ACME GROCER,Groceries,Sale,-61.00,
10/18/2026,10/19/2026,ACME BOOKS,Shopping,Sale,-12.00,
`;

test('a bank CSV layout is saved per account and wins over signature detection next time', () => {
  const p = I.previewCsv(CARD_1);
  assert.equal(p.format.id, 'chase_card');
  assert.equal(p.mapping.date, 0, 'the signature dates by the transaction date');

  const mine = { ...p.mapping, date: 1 };
  const r = I.importCsv({ text: CARD_1, mapping: mine, flipSign: true, newAccount: { name: 'ACME card', type: 'credit', subtype: 'credit card', currency: 'USD' } });
  assert.equal(r.inserted, 3);
  assert.deepEqual(db.prepare('SELECT date FROM transactions WHERE account_id = ? ORDER BY date').all(r.accountId).map((t) => t.date),
    ['2026-09-16', '2026-09-22', '2026-09-26']);
  assert.equal(M.getMapping(r.accountId, 'bank').mapping.date, 'post date');

  // The next file: the signature still says Transaction Date on its own…
  assert.equal(I.previewCsv(CARD_2).mapping.date, 0);
  // …but into this account, the saved layout comes first.
  const warm = I.previewCsv(CARD_2, { accountId: r.accountId });
  assert.equal(warm.mappingSource, 'saved');
  assert.equal(warm.mapping.date, 1);
  assert.equal(warm.format.id, 'chase_card', 'the export is still recognised, it just isn’t in charge');

  const again = I.importCsv({ text: CARD_2, accountId: r.accountId });
  assert.equal(again.mappingSource, 'saved');
  const rows = db.prepare('SELECT date, amount FROM transactions WHERE account_id = ? AND date >= ? ORDER BY date').all(r.accountId, '2026-10-01');
  assert.deepEqual(rows, [{ date: '2026-10-15', amount: 61 }, { date: '2026-10-19', amount: 12 }]);

  // A different account is untouched by this one's layout.
  const other = I.importCsv({ text: CARD_2, newAccount: { name: 'ACME card two', type: 'credit', subtype: 'credit card', currency: 'USD' } });
  assert.equal(other.mappingSource, 'guess');
  assert.deepEqual(db.prepare('SELECT date FROM transactions WHERE account_id = ? ORDER BY date').all(other.accountId).map((t) => t.date),
    ['2026-10-13', '2026-10-18']);

  // A file whose columns aren't the saved ones is guessed afresh, and says so.
  const renamed = CARD_2.replace('Post Date', 'Posting Day');
  const fresh = I.previewCsv(renamed, { accountId: r.accountId });
  assert.equal(fresh.mappingSource, 'guess');
  assert.equal(fresh.saved.applied, false);
  assert.match(fresh.saved.reason, /guessed afresh/);
});

test('a mapping that names no date or no amount is refused with a 400', async () => {
  const acct = db.prepare(`SELECT id FROM accounts WHERE name = 'ACME card'`).get().id;

  const noDate = await call('POST', '/import', { text: CARD_2, accountId: acct, mapping: { description: [2], amount: 5 } });
  assert.equal(noDate.status, 400);
  assert.match(noDate.body.error, /date/);
  const noAmount = await call('POST', '/import', { text: CARD_2, accountId: acct, mapping: { date: 1, description: [2] } });
  assert.equal(noAmount.status, 400);
  assert.match(noAmount.body.error, /amount/);
  const noValue = await call('POST', '/import', { text: HOLDINGS, mode: 'holdings', accountId: eurAccount, mapping: { symbol: 0 } });
  assert.equal(noValue.status, 400);
  assert.match(noValue.body.error, /market value/);

  // Set by hand: the same rules, and nothing saved when they fail.
  const before = M.getMapping(acct, 'bank');
  const putNoAmount = await call('PUT', `/import/mappings/${acct}`, { kind: 'bank', columns: { date: 'Post Date', description: 'Description' } });
  assert.equal(putNoAmount.status, 400);
  const putNoDate = await call('PUT', `/import/mappings/${acct}`, { kind: 'bank', columns: { description: 'Description', amount: 'Amount' } });
  assert.equal(putNoDate.status, 400);
  const putBadField = await call('PUT', `/import/mappings/${acct}`, { kind: 'bank', columns: { date: 'Post Date', amount: 'Amount', description: 'Description', colour: 'Memo' } });
  assert.equal(putBadField.status, 400);
  assert.deepEqual(M.getMapping(acct, 'bank'), before, 'a refused layout changes nothing');

  // A good one is saved and used.
  const ok = await call('PUT', `/import/mappings/${acct}`, { kind: 'bank', columns: { date: 'Transaction Date', description: ['Description'], amount: 'Amount' }, flipSign: true });
  assert.equal(ok.status, 200);
  assert.equal(I.previewCsv(CARD_2, { accountId: acct }).mapping.date, 0);
  const listed = await call('GET', '/import/mappings');
  assert.ok(listed.body.mappings.some((m) => m.accountId === acct && m.kind === 'bank'));
  assert.equal((await call('DELETE', `/import/mappings/${acct}?kind=bank`)).status, 200);
  assert.equal(M.getMapping(acct, 'bank'), null);
});
