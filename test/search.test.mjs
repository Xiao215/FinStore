// Regression tests for palette search.
//
// Search is the one query in FinStore that runs on every keystroke and is read
// by someone who is already half-committed to a destination, so the things worth
// pinning down are the ranking (the row you meant has to be the first one) and
// the handling of characters that would otherwise be read as SQL.
//
//   npm test
//
// Same fixture as the analysis tests: a freshly seeded demo database in a temp
// directory, no network, and the real ledger in data/ never opened.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-search-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';

const { seedDemo } = await import('../server/demo.js');
const { search } = await import('../server/search.js');
const db = (await import('../server/db.js')).default;

seedDemo();

process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const at = (rows, i) => rows[i] || {};

test('an empty query is answered with nothing, not with everything', () => {
  assert.deepEqual(search(''), {});
  assert.deepEqual(search('   '), {});
  assert.deepEqual(search(null), {});
  assert.deepEqual(search(undefined), {});
});

test('a word start outranks a match buried mid-string', () => {
  // Two merchants share "star": one begins with it, one hides it in the middle.
  db.prepare(`INSERT OR REPLACE INTO transactions
    (id, account_id, date, name, merchant, amount, currency, category, category_detail, pending)
    VALUES ('t_rank_mid', (SELECT id FROM accounts LIMIT 1), date('now','-20 days'),
            'Northstar Gas Bar', 'Northstar Gas Bar', 61.40, 'USD', 'TRANSPORTATION', NULL, 0)`).run();

  const merchants = search('star').merchants.map((m) => m.merchant);
  const starbucks = merchants.findIndex((m) => /^starbucks/i.test(m));
  const northstar = merchants.findIndex((m) => /^northstar/i.test(m));
  assert.ok(starbucks >= 0 && northstar >= 0, 'both merchants should be found');
  assert.ok(starbucks < northstar, 'Starbucks is what "star" means; Northstar is a coincidence');

  // The same rule across the fields of one account: the institution matches too,
  // but the account whose own name starts with the word comes first.
  const accounts = search('chase').accounts.map((a) => a.name.toLowerCase());
  assert.ok(accounts.length > 1);
  assert.ok(accounts[0].startsWith('chase'), `expected a Chase-named account first, got ${accounts[0]}`);

  db.prepare(`DELETE FROM transactions WHERE id = 't_rank_mid'`).run();
});

test('categories answer to the label people read, not to the Plaid enum', () => {
  assert.equal(at(search('shopping').categories, 0).category, 'GENERAL_MERCHANDISE');
  assert.equal(at(search('groceries').categories, 0).category, 'FOOD_AND_DRINK');
  assert.equal(at(search('bills').categories, 0).category, 'RENT_AND_UTILITIES');
  // The enum's own words still work, since that is what the alias table extends.
  assert.equal(at(search('entertain').categories, 0).category, 'ENTERTAINMENT');
  assert.ok(search('shopping').categories[0].count > 0, 'a category with no charges is a dead link');
});

test("a merchant's total is spending, so transfers and card payments are not in it", () => {
  const acct = db.prepare('SELECT id FROM accounts LIMIT 1').get().id;
  const add = db.prepare(`INSERT OR REPLACE INTO transactions
    (id, account_id, date, name, merchant, amount, currency, category, category_detail, pending)
    VALUES (?, ?, date('now','-10 days'), 'Kettleman Bagels', 'Kettleman Bagels', ?, 'USD', ?, NULL, ?)`);
  add.run('t_spend_real', acct, 24.00, 'FOOD_AND_DRINK', 0);
  add.run('t_spend_xfer', acct, 500.00, 'TRANSFER_OUT', 0);
  add.run('t_spend_loan', acct, 300.00, 'LOAN_PAYMENTS', 0);
  add.run('t_spend_pend', acct, 11.00, 'FOOD_AND_DRINK', 1);

  const m = search('kettleman').merchants[0];
  assert.equal(m.count, 4, 'every charge counts as activity');
  assert.equal(m.spent, 24, 'only the ones that are spending count as spent');

  for (const id of ['t_spend_real', 't_spend_xfer', 't_spend_loan', 't_spend_pend']) {
    db.prepare('DELETE FROM transactions WHERE id = ?').run(id);
  }
});

test('wildcards, quotes and backslashes are characters, not syntax', () => {
  const acct = db.prepare('SELECT id FROM accounts LIMIT 1').get().id;
  const add = db.prepare(`INSERT OR REPLACE INTO transactions
    (id, account_id, date, name, merchant, amount, currency, category, category_detail, pending)
    VALUES (?, ?, date('now','-5 days'), ?, ?, 12.00, 'USD', 'GENERAL_MERCHANDISE', NULL, 0)`);
  add.run('t_lit_pct', acct, 'Reitmans 50% Off', 'Reitmans 50% Off');
  add.run('t_lit_und', acct, 'Wave_Pool Rental', 'Wave_Pool Rental');
  add.run('t_lit_qot', acct, "Sam's Club", "Sam's Club");

  // "%" would match everything if it reached LIKE as a wildcard.
  const pct = search('50%').merchants;
  assert.equal(pct.length, 1);
  assert.match(pct[0].merchant, /Reitmans/);

  // "_" would stand in for any single character, so this would also find "Wave Pool".
  const und = search('wave_pool').merchants;
  assert.equal(und.length, 1);
  assert.match(und[0].merchant, /Wave_Pool/);
  assert.equal(search('wave pool').merchants ?? undefined, undefined, 'the underscore is not a space either');

  const quote = search("sam's").merchants;
  assert.equal(quote.length, 1);
  assert.match(quote[0].merchant, /Sam's/);

  // A lone backslash must not escape the character the pattern ends on.
  assert.deepEqual(search('\\'), {});
  assert.deepEqual(search("'; DROP TABLE transactions; --"), {});
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM transactions').get().n > 0, 'the table is still there');

  for (const id of ['t_lit_pct', 't_lit_und', 't_lit_qot']) {
    db.prepare('DELETE FROM transactions WHERE id = ?').run(id);
  }
});

test('accents and separators do not stand between a query and its answer', () => {
  const acct = db.prepare('SELECT id FROM accounts LIMIT 1').get().id;
  db.prepare(`INSERT OR REPLACE INTO transactions
    (id, account_id, date, name, merchant, amount, currency, category, category_detail, pending)
    VALUES ('t_accent', ?, date('now','-8 days'), 'AMZN*MKTPL CAFÉ OLIMPICO', 'Café Olimpico',
            18.25, 'CAD', 'FOOD_AND_DRINK', NULL, 0)`).run(acct);

  assert.ok(search('cafe').merchants?.length, 'nobody types the accent');
  assert.ok(search('café').merchants?.length, 'and it still works when they do');
  assert.ok(search('mktpl').transactions?.length, 'a separator hides the start of a word from LIKE');

  db.prepare(`DELETE FROM transactions WHERE id = 't_accent'`).run();
});

test('each group carries the fact the row is chosen on', () => {
  const r = search('starbucks');
  const m = r.merchants[0];
  assert.ok(m.count > 0 && m.spent > 0 && /^\d{4}-\d{2}-\d{2}$/.test(m.last_date) && m.currency);

  const t = r.transactions[0];
  assert.ok(t.id && t.date && t.amount != null && t.currency && t.account_name && t.institution);

  const a = search('sapphire').accounts[0];
  assert.ok(a.id && a.currency && a.type && a.institution);
  assert.ok('manual_kind' in a, 'accounts added by hand are accounts like any other');
});

test('an account added by hand is findable the same way a linked one is', async () => {
  const M = await import('../server/manual.js');
  const asset = M.createManual({ name: 'Rue Rachel condo', kind: 'property', currency: 'CAD', value: 615000 });
  const hit = search('rachel').accounts[0];
  assert.equal(hit.id, asset.id);
  assert.equal(hit.manual_kind, 'property');
  assert.equal(hit.institution, 'Added by you');
  M.deleteManual(asset.id);
});

test('the cap is honoured, and a hostile one cannot ask for the whole table', () => {
  assert.ok(search('a', { limit: 2 }).transactions.length <= 2);
  assert.ok(search('a', { limit: 100000 }).transactions.length <= 25);
  assert.ok(search('a', { limit: 0 }).transactions.length >= 1);
  assert.ok(search('a', { limit: 'nonsense' }).transactions.length <= 8);
});
