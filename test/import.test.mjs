// CSV import: the parser, the guesses it makes about a bank's file, and the
// promises an import makes — the same file twice adds nothing twice, a row the
// bank feed already delivered isn't doubled, and undo takes back exactly what
// the import added.
//
// Same setup as the other suites: a freshly seeded demo database in a temp
// directory, no network, no Plaid keys, and the real ledger in data/ never
// opened.
//
//   npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-import-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';

const { seedDemo } = await import('../server/demo.js');
const I = await import('../server/importcsv.js');
const { addRule, deleteRule } = await import('../server/rules.js');
const db = (await import('../server/db.js')).default;

seedDemo();

process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const rowsOf = (accountId) => db.prepare('SELECT * FROM transactions WHERE account_id = ? ORDER BY date, id').all(accountId);
const newAccount = (over = {}) => ({ name: 'Test chequing', type: 'depository', subtype: 'checking', currency: 'CAD', ...over });

// A linked account of this file's own, standing in for one Plaid syncs.
const feedItem = db.prepare(`
  INSERT INTO items (plaid_item_id, access_token, institution_name, institution_id, is_demo)
  VALUES ('test_import_feed', NULL, 'Test Bank', 'test', 1)`).run().lastInsertRowid;
let seq = 0;
function feedAccount(type = 'depository') {
  return db.prepare(`
    INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current)
    VALUES (?, ?, ?, ?, 'checking', 'CAD', 1000)`).run(feedItem, `import_feed_${++seq}`, `Feed ${seq}`, type).lastInsertRowid;
}
function feedTx(accountId, id, date, name, amount, category = 'FOOD_AND_DRINK') {
  db.prepare(`
    INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, pending)
    VALUES (?, ?, ?, ?, ?, ?, 'CAD', ?, 0)`).run(id, accountId, date, name, name, amount, category);
}

// ------------------------------------------------------------------ parser --

test('quoted fields keep their commas, quotes and line breaks', () => {
  const recs = I.parseCsv('﻿Date,Description,Amount\r\n2026-01-05,"LOBLAWS, TORONTO",-1.00\r\n'
    + '2026-01-06,"He said ""hi""\nsecond line",2\r\n\r\n2026-01-07,plain,3');
  assert.deepEqual(recs.map((r) => r.cells), [
    ['Date', 'Description', 'Amount'],
    ['2026-01-05', 'LOBLAWS, TORONTO', '-1.00'],
    ['2026-01-06', 'He said "hi"\nsecond line', '2'],
    ['2026-01-07', 'plain', '3'],
  ], 'BOM stripped, blank line dropped, CRLF and an embedded LF handled');
  assert.equal(recs[3].line, 6, 'line numbers count the embedded newline and the blank line');
});

test('the delimiter is whichever splits rows consistently', () => {
  assert.equal(I.detectDelimiter('Date;Description;Montant\n05/01/2026;Café, rue X;-54,20\n06/01/2026;Paie;2 500,00\n'), ';');
  assert.equal(I.detectDelimiter('Date\tDescription\tAmount\n2026-01-05\tA, B\t-1\n2026-01-06\tC\t2\n'), '\t');
  assert.equal(I.detectDelimiter('Date,Description,Amount\n2026-01-05,"A; B",-1\n2026-01-06,C,2\n'), ',');
});

test('amounts as banks write them', () => {
  assert.equal(I.parseAmount('$1,234.56'), 1234.56);
  assert.equal(I.parseAmount('-$54.20'), -54.2);
  assert.equal(I.parseAmount('(54.20)'), -54.2);
  assert.equal(I.parseAmount('54.20-'), -54.2);
  assert.equal(I.parseAmount('54.20 CR'), -54.2, 'CR is money coming back');
  assert.equal(I.parseAmount('CAD 12.00'), 12);
  assert.equal(I.parseAmount('1 234,56', true), 1234.56);
  assert.equal(I.parseAmount('-54,20', true), -54.2);
  assert.equal(I.parseAmount(''), null);
  assert.equal(I.parseAmount('E3'), null, 'a code in a description is not three dollars');
  assert.equal(I.parseAmount('N/A'), null);
});

// ------------------------------------------------------------------- dates --

test('dates in every common shape', () => {
  assert.equal(I.toIsoDate('2026-01-05'), '2026-01-05');
  assert.equal(I.toIsoDate('20260105'), '2026-01-05');
  assert.equal(I.toIsoDate('Jan 5, 2026'), '2026-01-05');
  assert.equal(I.toIsoDate('05 Jan. 2026'), '2026-01-05');
  assert.equal(I.toIsoDate('5-Jan-26'), '2026-01-05');
  assert.equal(I.toIsoDate('2026-01-05T13:45:00Z'), '2026-01-05');
  assert.equal(I.toIsoDate('1/5/26', 'mdy'), '2026-01-05');
  assert.equal(I.toIsoDate('1/5/26', 'dmy'), '2026-05-01');
  assert.equal(I.toIsoDate('02/30/2026', 'mdy'), null, 'not a real day');
});

test('day/month order is settled by the whole column, or asked', () => {
  assert.equal(I.analyzeDates(['01/05/2026', '01/13/2026']).order, 'mdy', 'a 13 in the second position');
  assert.equal(I.analyzeDates(['05/01/2026', '13/01/2026']).order, 'dmy', 'a 13 in the first position');
  const amb = I.analyzeDates(['01/05/2026', '01/06/2026', '01/07/2026']);
  assert.equal(amb.order, null, 'nothing above 12 anywhere: never guessed silently');
  assert.equal(amb.ambiguous, true);
  assert.equal(amb.suggested, 'mdy', 'consecutive days read month-first sit a day apart');
  assert.deepEqual(amb.example, { raw: '01/05/2026', mdy: '2026-01-05', dmy: '2026-05-01' });
  assert.equal(I.analyzeDates(['01/05/2026'], 'dmy').suggested, 'dmy', 'a known bank’s order is the suggestion');
  assert.equal(I.analyzeDates(['13/05/2026', '05/13/2026']).conflict, true);
  assert.equal(I.analyzeDates(['2026-01-05', 'Jan 6, 2026']).ambiguous, false);
});

test('an ambiguous file can’t be imported until the order is chosen', () => {
  const csv = 'Date,Description,Amount\n01/05/2026,LOBLAWS,-54.20\n01/06/2026,STARBUCKS,-5.25\n';
  const p = I.previewCsv(csv);
  assert.equal(p.dates.needsAnswer, true);
  assert.throws(() => I.importCsv({ text: csv, newAccount: newAccount(), dryRun: true }), /day\/month or month\/day/);
  const dry = I.importCsv({ text: csv, newAccount: newAccount(), dateOrder: 'dmy', dryRun: true });
  assert.equal(dry.dateFrom, '2026-05-01', 'the answer is what decides');
});

// ------------------------------------------------------ recognising a file --

test('known exports are named, and their columns found', () => {
  const rbc = I.previewCsv(`"Account Type","Account Number","Transaction Date","Cheque Number","Description 1","Description 2","CAD$","USD$"
Chequing,06542-5012345,1/3/2026,,"LOBLAWS #1234","TORONTO",-54.20,
Chequing,06542-5012345,1/15/2026,,"PAYROLL DEPOSIT","ACME CORP",2500.00,
`);
  assert.equal(rbc.format.description, 'Looks like an RBC chequing export.');
  assert.deepEqual(rbc.mapping.description, [4, 5], 'both description columns');
  assert.equal(rbc.mapping.amount, 6);
  assert.equal(rbc.suggestedAccount.currency, 'CAD');
  assert.equal(rbc.dates.order, 'mdy');

  // TD writes no header at all: date, description, withdrawal, deposit, balance.
  const td = I.previewCsv('01/05/2026,LOBLAWS #1234,54.20,,1945.80\n01/06/2026,PAYROLL ACME,,2500.00,4445.80\n01/13/2026,TIM HORTONS,2.15,,4443.65\n');
  assert.equal(td.format.id, 'td');
  assert.equal(td.hasHeader, false);
  assert.equal(td.headers[0], 'Column 1');
  assert.deepEqual([td.mapping.date, td.mapping.debit, td.mapping.credit, td.mapping.balance], [0, 2, 3, 4]);
  assert.equal(td.sample[1].amount, -2500, 'a deposit is money in');

  const amex = I.previewCsv('Date,Description,Card Member,Account #,Amount\n01/15/2026,LOBLAWS,J DOE,-12345,54.20\n');
  assert.equal(amex.format.description, 'Looks like an Amex credit card export.');
  assert.equal(amex.suggestedAccount.type, 'credit');

  const generic = I.previewCsv('When,What,How much\n2026-01-05,Loblaws,54.20\n');
  assert.equal(generic.format.id, 'generic');
  assert.match(generic.format.description, /didn’t recognise/);
  assert.equal(generic.mapping.date, 0, 'still finds the date by its contents');
  assert.equal(generic.mapping.amount, 2);
});

test('a bank preamble above the header is skipped', () => {
  const p = I.previewCsv(`Description,,Summary Amt.
Beginning balance as of 01/01/2026,,"1,000.00"

Date,Description,Amount,Running Bal.
01/01/2026,Beginning balance as of 01/01/2026,,"1,000.00"
01/15/2026,"LOBLAWS, TORONTO",-54.20,945.80
`);
  assert.equal(p.format.id, 'boa');
  assert.equal(p.counts.readable, 1);
  assert.equal(p.counts.noAmount, 1, 'the opening-balance line moves no money');
  assert.equal(p.counts.withBalance, 2, 'but its balance still counts');
});

// -------------------------------------------------------------------- sign --

test('which way is money out is guessed from the rows, and explained', () => {
  const negative = I.previewCsv('When,What,Value\n2026-01-05,LOBLAWS,-54.20\n2026-01-06,STARBUCKS,-5.25\n2026-01-07,PAYROLL ACME,2500\n2026-01-08,UBER TRIP,-14.10\n');
  assert.equal(negative.sign.flipSign, true);
  assert.match(negative.sign.reason, /negative/);
  assert.equal(negative.sample[0].amount, 54.2, 'stored the Plaid way: money out is positive');
  assert.equal(negative.examples.out.name, 'LOBLAWS');

  const positive = I.previewCsv('When,What,Value\n2026-01-05,LOBLAWS,54.20\n2026-01-06,STARBUCKS,5.25\n2026-01-07,PAYROLL ACME,-2500\n');
  assert.equal(positive.sign.flipSign, false);

  // The person can always overrule it.
  const forced = I.previewCsv('When,What,Value\n2026-01-05,LOBLAWS,54.20\n', { flipSign: true });
  assert.equal(forced.sample[0].amount, -54.2);
  assert.equal(forced.sign.guessed, false, 'and the guess is still reported beside the choice');

  const columns = I.guessSign([{ name: 'x', raw: 1 }], 'columns');
  assert.equal(columns.flipSign, false);
  assert.equal(columns.confidence, 'high');
});

test('categories: the file’s own when they map cleanly, else keywords, never a deposit as spending', () => {
  assert.equal(I.csvCategory('Groceries', 10), 'FOOD_AND_DRINK');
  assert.equal(I.csvCategory('Merchandise & Supplies-Groceries', 10), 'FOOD_AND_DRINK');
  assert.equal(I.csvCategory('Transfer', -10), 'TRANSFER_IN');
  assert.equal(I.csvCategory('Something odd', 10), null);
  assert.equal(I.categorise({ name: 'STARBUCKS #123', csvCategory: null }, 5).category, 'FOOD_AND_DRINK');
  assert.deepEqual(I.categorise({ name: 'ACME PAYROLL', csvCategory: null }, -2500), { category: 'INCOME', detail: 'INCOME_WAGES' });
  assert.equal(I.categorise({ name: 'MYSTERY SHOP', csvCategory: null }, 12).category, 'OTHER');
  assert.equal(I.categorise({ name: 'MYSTERY DEPOSIT', csvCategory: null }, -12).category, 'TRANSFER_IN',
    'unknown money in is not negative spending');
});

// ------------------------------------------------------------------ import --

const STATEMENT = `Date,Description,Amount,Balance
2026-02-02,LOBLAWS #1234 TORONTO,-54.20,945.80
2026-02-02,TIM HORTONS #22,-2.15,943.65
2026-02-02,TIM HORTONS #22,-2.15,941.50
2026-02-15,ACME PAYROLL,2500.00,3441.50
2026-02-20,MYSTERY SHOP,-12.00,3429.50
`;

test('importing into a new account files it with the accounts Plaid can’t reach', () => {
  const r = I.importCsv({ text: STATEMENT, filename: 'feb.csv', newAccount: newAccount({ name: 'Credit union' }) });
  assert.equal(r.inserted, 5, 'two identical coffees on one day are two coffees');
  assert.equal(r.accountCreated, true);
  const acct = db.prepare('SELECT a.*, i.is_manual FROM accounts a JOIN items i ON i.id = a.item_id WHERE a.id = ?').get(r.accountId);
  assert.equal(acct.is_manual, 1, 'so sync, autosync and item removal leave it alone');
  assert.equal(acct.manual_kind, 'cash');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM items WHERE is_demo = 0 AND is_manual = 0').get().n, 0,
    'nothing for sync to pick up');
  assert.equal(acct.balance_current, 3429.5, 'the last balance in the file');

  const rows = rowsOf(r.accountId);
  assert.ok(rows.every((t) => t.import_id === r.importId && t.id.startsWith('csv_')));
  const lob = rows.find((t) => t.name.startsWith('LOBLAWS'));
  assert.equal(lob.amount, 54.2);
  assert.equal(lob.category, 'FOOD_AND_DRINK');
  assert.equal(rows.find((t) => t.name === 'ACME PAYROLL').category, 'INCOME');

  const snaps = db.prepare(`SELECT date, balance FROM balance_snapshots WHERE account_id = ? AND source = 'import' ORDER BY date`).all(r.accountId);
  assert.deepEqual(snaps, [
    { date: '2026-02-02', balance: 941.5 },
    { date: '2026-02-15', balance: 3441.5 },
    { date: '2026-02-20', balance: 3429.5 },
  ], 'one closing balance per day: the last row of the day');

  const listed = I.listImports().find((x) => x.id === r.importId);
  assert.equal(listed.filename, 'feb.csv');
  assert.equal(listed.inserted, 5);
  assert.equal(listed.date_from, '2026-02-02');
  assert.equal(listed.date_to, '2026-02-20');
});

test('the same file twice, or an overlapping one, adds nothing twice', () => {
  const first = I.importCsv({ text: STATEMENT, newAccount: newAccount({ name: 'Overlap test' }) });
  const again = I.importCsv({ text: STATEMENT, accountId: first.accountId });
  assert.equal(again.inserted, 0);
  assert.equal(again.skipped.alreadyImported, 5);
  assert.equal(again.importId, null, 'nothing new and nothing to undo: no entry in the history');

  const flipped = I.importCsv({ text: STATEMENT, accountId: first.accountId, flipSign: false });
  assert.equal(flipped.inserted, 0, 're-importing with the sign the other way round is still the same rows');

  const overlap = `Date,Description,Amount,Balance
2026-02-15,ACME PAYROLL,2500.00,3441.50
2026-02-20,MYSTERY SHOP,-12.00,3429.50
2026-03-01,RENT MARCH,-1500.00,1929.50
`;
  const r = I.importCsv({ text: overlap, accountId: first.accountId });
  assert.equal(r.inserted, 1);
  assert.equal(r.skipped.alreadyImported, 2);
  assert.equal(rowsOf(first.accountId).length, 6);
  assert.equal(db.prepare('SELECT balance_current FROM accounts WHERE id = ?').get(first.accountId).balance_current, 1929.5);
});

test('rows the bank feed already delivered are skipped, and said so', () => {
  const acct = feedAccount();
  // What Plaid delivered: cleaned names, the purchase date.
  feedTx(acct, 'plaid_1', '2026-03-03', 'Loblaws', 54.2);
  feedTx(acct, 'plaid_2', '2026-03-04', 'Starbucks', 5.25);
  feedTx(acct, 'plaid_3', '2026-03-04', 'Starbucks', 5.25);
  const csv = `Date,Description,Amount
2026-03-04,LOBLAWS #1234 TORONTO ON,-54.20
2026-03-05,STARBUCKS #881,-5.25
2026-03-05,STARBUCKS #881,-5.25
2026-03-05,STARBUCKS #881,-5.25
2026-03-06,LOBLAWS #1234 TORONTO ON,-54.20
2026-03-09,INDIE BOOKSHOP,-30.00
`;
  const dry = I.importCsv({ text: csv, accountId: acct, dryRun: true });
  assert.equal(dry.inserted, 3);
  assert.equal(rowsOf(acct).length, 3, 'a dry run writes nothing');

  const r = I.importCsv({ text: csv, accountId: acct });
  assert.equal(r.skipped.inFeed, 3, 'posting a day later, under the raw descriptor, is still the same charge');
  assert.equal(r.inserted, 3, 'the third coffee, the Loblaws three days on, and the bookshop are new');
  const names = rowsOf(acct).filter((t) => t.import_id).map((t) => `${t.date} ${t.name}`);
  assert.deepEqual(names.sort(), ['2026-03-05 STARBUCKS #881', '2026-03-06 LOBLAWS #1234 TORONTO ON', '2026-03-09 INDIE BOOKSHOP']);
  assert.equal(db.prepare('SELECT balance_current FROM accounts WHERE id = ?').get(acct).balance_current, 1000,
    'a linked account’s balance belongs to its feed');
});

test('the user’s rules apply to imported rows', () => {
  const { rule } = addRule({ match_type: 'merchant', pattern: 'corner store', label: 'Corner Store', category: 'GENERAL_MERCHANDISE' });
  try {
    const r = I.importCsv({ text: 'Date,Description,Amount\n2026-02-10,CORNER STORE,-8.00\n2026-02-11,CORNER STORE,-9.00\n', newAccount: newAccount({ name: 'Rules test' }) });
    const rows = rowsOf(r.accountId);
    assert.ok(rows.every((t) => t.category === 'GENERAL_MERCHANDISE' && t.category_source === 'rule'));
  } finally { deleteRule(rule.id); }
});

test('a file with several accounts in it asks which one', () => {
  const mint = `"Date","Description","Original Description","Amount","Transaction Type","Category","Account Name","Labels","Notes"
"1/15/2026","Loblaws","LOBLAWS #1234","54.20","debit","Groceries","Chequing","",""
"1/16/2026","Acme","ACME PAYROLL","2500.00","credit","Paycheck","Chequing","",""
"1/17/2026","Netflix","NETFLIX.COM","16.99","debit","Movies & DVDs","Visa","",""
`;
  const p = I.previewCsv(mint);
  assert.equal(p.format.id, 'mint');
  assert.deepEqual(p.accounts.map((a) => a.value), ['Chequing', 'Visa']);
  assert.throws(() => I.importCsv({ text: mint, newAccount: newAccount(), dryRun: true }), /more than one account/);
  const r = I.importCsv({ text: mint, newAccount: newAccount({ name: 'Mint chequing' }), accountValue: 'Chequing' });
  assert.equal(r.inserted, 2);
  assert.equal(r.otherAccount, 1);
  const rows = rowsOf(r.accountId);
  assert.equal(rows.find((t) => t.name === 'Acme').amount, -2500, 'the credit row is money in');
  assert.equal(rows.find((t) => t.name === 'Loblaws').category, 'FOOD_AND_DRINK', 'from the file’s own category');
});

// -------------------------------------------------------------------- undo --

test('undo removes exactly what the import added', () => {
  const acct = feedAccount();
  feedTx(acct, 'plaid_u1', '2026-04-03', 'Loblaws', 54.2);
  db.prepare(`INSERT INTO balance_snapshots (account_id, date, balance) VALUES (?, '2026-04-30', 1000)`).run(acct);
  const csv = `Date,Description,Amount,Balance
2026-04-03,LOBLAWS #1234,-54.20,945.80
2026-04-10,HARDWARE STORE,-40.00,905.80
2026-04-12,PHARMACY 22,-15.00,890.80
`;
  const r = I.importCsv({ text: csv, accountId: acct });
  assert.equal(r.inserted, 2);
  assert.equal(rowsOf(acct).length, 3);
  assert.ok(db.prepare(`SELECT COUNT(*) AS n FROM balance_snapshots WHERE account_id = ? AND source = 'import'`).get(acct).n > 0);

  const u = I.undoImport(r.importId);
  assert.equal(u.removed, 2);
  assert.equal(u.accountRemoved, false, 'not its account to remove');
  assert.deepEqual(rowsOf(acct).map((t) => t.id), ['plaid_u1'], 'the feed’s row was never the import’s to take');
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM balance_snapshots WHERE account_id = ? AND source = 'import'`).get(acct).n, 0);
  assert.equal(db.prepare(`SELECT balance FROM balance_snapshots WHERE account_id = ? AND date = '2026-04-30'`).get(acct).balance, 1000,
    'an observed balance is untouched');
  assert.ok(!I.listImports().some((x) => x.id === r.importId));
  assert.throws(() => I.undoImport(r.importId), /already been undone/);
});

test('undoing the import that created an account removes the account too', () => {
  const r = I.importCsv({ text: STATEMENT, newAccount: newAccount({ name: 'Short-lived' }) });
  const u = I.undoImport(r.importId);
  assert.equal(u.accountRemoved, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM accounts WHERE id = ?').get(r.accountId).n, 0);
});

test('undo un-pairs a synced refund from an imported charge', () => {
  const acct = feedAccount('credit');
  // The refund came through the feed, filed as a transfer the way banks do.
  feedTx(acct, 'plaid_refund', '2026-05-20', 'Hotel Example', -300, 'TRANSFER_IN');
  const r = I.importCsv({ text: 'Date,Description,Amount\n2026-05-10,HOTEL EXAMPLE,300.00\n2026-05-11,LOBLAWS,20.00\n', accountId: acct, flipSign: false });
  assert.equal(r.inserted, 2);
  let refund = db.prepare('SELECT * FROM transactions WHERE id = ?').get('plaid_refund');
  assert.equal(refund.category_source, 'reversal', 'matched to the imported charge it cancels');
  assert.equal(refund.category, 'TRAVEL');

  I.undoImport(r.importId);
  refund = db.prepare('SELECT * FROM transactions WHERE id = ?').get('plaid_refund');
  assert.equal(refund.reversal_of, null, 'no longer pointing at a charge that is gone');
  assert.equal(refund.category, 'TRANSFER_IN', 'and back to what the bank said');
});

test('a typed opening balance is a valuation, and history is drawn back from it', () => {
  const r = I.importCsv({
    text: 'Date,Description,Amount\n2026-06-01,LOBLAWS,-50.00\n2026-06-02,ACME PAYROLL,1000.00\n',
    newAccount: newAccount({ name: 'With balance', balance: 2000 }),
  });
  const acct = db.prepare('SELECT balance_current FROM accounts WHERE id = ?').get(r.accountId);
  assert.equal(acct.balance_current, 2000);
  const val = db.prepare('SELECT COUNT(*) AS n FROM balance_snapshots WHERE account_id = ? AND is_valuation = 1').get(r.accountId).n;
  assert.equal(val, 1);
  const before = db.prepare(`SELECT balance FROM balance_snapshots WHERE account_id = ? AND date = '2026-06-01'`).get(r.accountId);
  assert.equal(before?.balance, 1000, 'the evening before the paycheque: 2000 − 1000');

  const u = I.undoImport(r.importId);
  assert.equal(u.accountRemoved, false, 'it holds a balance you typed, so it stays');
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM balance_snapshots WHERE account_id = ? AND source = 'reconstructed'`).get(r.accountId).n, 0,
    'history drawn from the removed rows goes with them');
});

test('bad input is refused with a reason, not a crash', () => {
  assert.throws(() => I.previewCsv(''), /empty/);
  assert.throws(() => I.previewCsv('PK\u0003\u0004binary'), /Excel/);
  assert.throws(() => I.previewCsv('OFXHEADER:100\nDATA:OFXSGML'), /OFX/);
  assert.throws(() => I.importCsv({ text: STATEMENT, newAccount: { name: '', type: 'depository', currency: 'CAD' } }), /needs a name/);
  assert.throws(() => I.importCsv({ text: STATEMENT, newAccount: newAccount({ type: 'property' }) }), /bank account, a credit card or an investment/);
  assert.throws(() => I.importCsv({ text: STATEMENT, accountId: 999999 }), /no longer exists/);
  const p = I.previewCsv('Date,Description,Amount\n2026-01-05,A,1\nnot a date,B,2\n');
  assert.equal(p.counts.unreadable, 1);
  assert.equal(p.counts.unreadableSample[0].line, 3);
});

// ------------------------------------------------- Phase 1.7: correctness --

test('consecutive statements keep the repeat charges either side of the boundary', () => {
  const jan = `Date,Description,Amount
2026-01-29,TIM HORTONS #22,-2.15
2026-01-30,TIM HORTONS #22,-2.15
2026-01-31,TIM HORTONS #22,-2.15
`;
  const feb = `Date,Description,Amount
2026-02-01,TIM HORTONS #22,-2.15
2026-02-02,TIM HORTONS #22,-2.15
2026-02-03,LOBLAWS #1234,-54.20
`;
  const a = I.importCsv({ text: jan, newAccount: newAccount({ name: 'Boundary test' }) });
  const b = I.importCsv({ text: feb, accountId: a.accountId });
  assert.equal(b.inserted, 3, 'the coffees on 1 and 2 February are new coffees, not January’s again');
  assert.equal(b.skipped.alreadyImported, 0);

  // A second export of the same days, from the same bank, written slightly
  // differently and dated by posting: inside the overlap it's the same coffees.
  const overlap = `Date,Description,Amount
2026-01-31,TIM HORTONS 22 TORONTO,-2.15
2026-02-01,TIM HORTONS 22 TORONTO,-2.15
2026-02-02,TIM HORTONS 22 TORONTO,-2.15
2026-02-03,TIM HORTONS 22 TORONTO,-2.15
`;
  const c = I.importCsv({ text: overlap, accountId: a.accountId });
  assert.equal(c.skipped.alreadyImported, 3, 'three coffees both files cover');
  assert.equal(c.inserted, 1, 'the coffee on the 3rd was in neither earlier file');
  assert.equal(rowsOf(a.accountId).length, 7);
});

test('a statement row from before the bank feed starts is not taken for the feed’s first purchase', () => {
  const acct = feedAccount();
  feedTx(acct, 'plaid_b1', '2026-07-01', 'Starbucks', 5.25);   // the feed's first day
  const r = I.importCsv({ accountId: acct, text: `Date,Description,Amount
2026-06-30,STARBUCKS #881,-5.25
2026-07-02,STARBUCKS #881,-5.25
` });
  assert.equal(r.inserted, 1, 'the coffee the day before the feed began is its own');
  assert.equal(r.skipped.inFeed, 1, 'the one a day after the feed’s is that coffee posting late');
  assert.deepEqual(rowsOf(acct).filter((t) => t.import_id).map((t) => t.date), ['2026-06-30']);
});

test('an Interac debit purchase is spending; an Interac e-Transfer is a transfer', () => {
  assert.equal(I.categorise({ name: 'INTERAC PURCHASE - 1234 CORNER STORE', csvCategory: null }, 18).category, 'OTHER');
  assert.equal(I.categorise({ name: 'INTERAC PURCHASE - 1234 LOBLAWS', csvCategory: null }, 54.2).category, 'FOOD_AND_DRINK');
  assert.equal(I.categorise({ name: 'INTERAC E-TRANSFER SENT', csvCategory: null }, 100).category, 'TRANSFER_OUT');
  assert.equal(I.categorise({ name: 'INTERAC E-TRANSFER RECEIVED', csvCategory: null }, -100).category, 'TRANSFER_IN');
  const p = I.previewCsv('When,What,Value\n2026-01-05,INTERAC PURCHASE CORNER STORE,-18.00\n2026-01-06,INTERAC PURCHASE BAKERY,-6.00\n2026-01-07,DEPOSIT,500\n');
  assert.equal(p.sign.flipSign, true, 'and counts as money out when guessing the sign');
});

test('an RBC download holding a CAD and a USD account reads both, each in its own currency', () => {
  const rbc = `"Account Type","Account Number","Transaction Date","Cheque Number","Description 1","Description 2","CAD$","USD$"
Chequing,06542-5012345,1/3/2026,,"LOBLAWS #1234","TORONTO",-54.20,
Chequing,06542-5012345,1/5/2026,,"TIM HORTONS","TORONTO",-2.15,
Chequing,06542-5012345,1/15/2026,,"PAYROLL DEPOSIT","ACME CORP",2500.00,
Savings,06542-5098765,1/9/2026,,"US VENDOR","",,-40.00
Savings,06542-5098765,1/20/2026,,"INTEREST PAID","",,1.10
`;
  const all = I.previewCsv(rbc);
  assert.equal(all.counts.readable, 5, 'no row dropped for having its amount in the other column');
  assert.equal(all.counts.noAmount, 0);
  assert.equal(all.counts.otherCurrency, 2, 'and the rows in the other currency are counted, not folded in');

  const usd = I.previewCsv(rbc, { accountValue: '06542-5098765' });
  assert.equal(usd.counts.readable, 2);
  assert.equal(usd.suggestedAccount.currency, 'USD', 'the chosen account’s currency, not the busier column’s');
  assert.ok(usd.sample.every((r) => r.currency === 'USD'));

  const r = I.importCsv({ text: rbc, accountValue: '06542-5098765', newAccount: newAccount({ name: 'RBC USD', currency: 'USD' }) });
  assert.equal(r.inserted, 2);
  assert.deepEqual(rowsOf(r.accountId).map((t) => [t.amount, t.currency]), [[40, 'USD'], [-1.1, 'USD']]);
});

const ACTIVITY = `transaction_date,settlement_date,account_id,account_type,activity_type,activity_sub_type,direction,symbol,name,currency,quantity,unit_price,commission,net_cash_amount
2026-08-03,2026-08-03,ACC1,TFSA,MoneyMovement,EFT,,,,CAD,,,,1000.00
2026-08-04,2026-08-05,ACC1,TFSA,Trade,BUY,LONG,VFV,Example S&P 500 ETF,CAD,5,100.00,0,-500.00
2026-08-17,2026-08-17,ACC1,TFSA,Dividend,,,VFV,Example S&P 500 ETF,CAD,,,,12.34
2026-08-20,2026-08-21,ACC1,TFSA,Trade,SELL,LONG,VFV,Example S&P 500 ETF,CAD,2,110.00,0,220.00
`;

test('investment activity goes to investment transactions, not to spending', () => {
  const p = I.previewCsv(ACTIVITY);
  assert.equal(p.format.id, 'wealthsimple_activity');
  const dry = I.importCsv({ text: ACTIVITY, newAccount: newAccount({ name: 'TFSA', type: 'investment', subtype: 'tfsa' }), dryRun: true });
  assert.equal(dry.investments, true);
  assert.equal(dry.inserted, 4);

  const r = I.importCsv({ text: ACTIVITY, newAccount: newAccount({ name: 'TFSA', type: 'investment', subtype: 'tfsa' }) });
  assert.equal(r.inserted, 4);
  assert.equal(rowsOf(r.accountId).length, 0, 'nothing in the spending ledger');
  const inv = db.prepare('SELECT date, type, subtype, quantity, price, amount FROM investment_transactions WHERE account_id = ? ORDER BY date').all(r.accountId);
  assert.deepEqual(inv, [
    { date: '2026-08-03', type: 'cash', subtype: 'deposit', quantity: null, price: null, amount: -1000 },
    { date: '2026-08-04', type: 'buy', subtype: 'buy', quantity: 5, price: 100, amount: 500 },
    { date: '2026-08-17', type: 'cash', subtype: 'dividend', quantity: null, price: null, amount: -12.34 },
    { date: '2026-08-20', type: 'sell', subtype: 'sell', quantity: -2, price: 110, amount: -220 },
  ], 'in Plaid’s vocabulary and sign: cash in is negative, a sale takes units away');

  const again = I.importCsv({ text: ACTIVITY, accountId: r.accountId });
  assert.equal(again.inserted, 0, 'the same file twice adds nothing twice');
  assert.equal(I.listImports().find((x) => x.id === r.importId).present, 4);

  const u = I.undoImport(r.importId);
  assert.equal(u.removed, 4);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM investment_transactions WHERE account_id = ?').get(r.accountId).n, 0);
  assert.equal(u.accountRemoved, true, 'the account it made goes with it');
});

test('investment activity imported into a bank account still never counts as a purchase', () => {
  const r = I.importCsv({ text: ACTIVITY, newAccount: newAccount({ name: 'Activity in chequing' }) });
  const cats = Object.fromEntries(rowsOf(r.accountId).map((t) => [t.date, t.category]));
  assert.deepEqual(cats, {
    '2026-08-03': 'TRANSFER_IN', '2026-08-04': 'TRANSFER_OUT', '2026-08-17': 'INCOME', '2026-08-20': 'TRANSFER_IN',
  });
});
