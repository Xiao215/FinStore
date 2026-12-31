// The Phase 3 review: one test per finding, each failing on 56ebe91 and
// passing with the fix. Invented names and figures only (Jane Doe, ACME).
//
// A fixed clock (Monday 16 November 2026, Toronto) and a scratch database.
//
//   npm test

import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import express from 'express';
import Database from 'better-sqlite3';

process.env.TZ = 'America/Toronto';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-p3review-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T17:00:00Z') });

const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const { default: db, MIGRATIONS } = await import('../server/db.js');
const A = await import('../server/analytics.js');
const C = await import('../server/categories.js');
const { addRule, applyAllRules } = await import('../server/rules.js');
const P = await import('../server/performance.js');
const S = await import('../server/securities.js');
const R = await import('../server/retirement.js');
const L = await import('../server/limits.js');
const Q = await import('../server/quirks.js');
const T = await import('../server/tax.js');
const I = await import('../server/importcsv.js');
const F = await import('../server/fx.js');
const Prof = await import('../server/profile.js');
const { generateInsights } = await import('../server/insights.js');
const limitsRoutes = (await import('../server/routes/limits.js')).default;
const securityRoutes = (await import('../server/routes/securities.js')).default;

assert.equal(A.today(), '2026-11-16');
const AS_OF = '2026-11-16';

// ---------- the routes, on a local port ----------
const app = express();
app.use(express.json());
app.use(limitsRoutes);
app.use(securityRoutes);
const server = http.createServer(app);
server.keepAliveTimeout = 0;
server.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}`;
const call = async (method, p, body) => {
  const r = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json() };
};
test.after(() => server.close());

// ---------- fixtures ----------
let items = 0;
const item = (name) => db.prepare(`INSERT INTO items (plaid_item_id, access_token, institution_name, is_demo, status)
  VALUES (?, 'tok', ?, 0, 'ok')`).run(`rv${++items}`, name).lastInsertRowid;
const account = (itemId, name, type, subtype, currency, balance = 0) => Number(db.prepare(`
  INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current)
  VALUES (?, ?, ?, ?, ?, ?, ?)`).run(itemId, `pa_rv_${name}`, name, type, subtype, currency, balance).lastInsertRowid);
let n = 0;
const tx = (acct, date, name, amount, category, currency = 'CAD') => {
  const id = `rv-t${++n}`;
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, pending)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`).run(id, acct, date, name, name, amount, currency, category);
  return id;
};
const dropItem = (id) => db.prepare('DELETE FROM items WHERE id = ?').run(id);
const is400 = (e) => e.status === 400;
const setProfile = (patch) => Prof.updateProfile(patch);

// ======================================================================
// B1. Deleting a top-level category takes its sub-categories with it
// ======================================================================

test('B1: deleting a top-level category leaves no trace of its sub-categories, even through a rule on one', () => {
  const bank = item('ACME Bank');
  const chk = account(bank, 'Jane Doe Chequing', 'depository', 'checking', 'CAD', 1000);
  try {
    const t1 = tx(chk, '2026-11-10', 'ACME PET SUPPLY', 40, 'GENERAL_MERCHANDISE');
    const pets = C.createCategory({ label: 'Pets' });
    const vet = C.createCategory({ label: 'Vet', parent: pets.key });
    const merchantKey = db.prepare('SELECT merchant_key FROM transactions WHERE id = ?').get(t1).merchant_key || 'acme pet supply';
    addRule({ match_type: 'merchant', pattern: merchantKey, category: vet.key });
    assert.deepEqual(db.prepare('SELECT category, subcategory FROM transactions WHERE id = ?').get(t1), { category: pets.key, subcategory: vet.key });

    const r = C.deleteCategory(pets.key, { reapply: applyAllRules });
    assert.deepEqual(r.deleted.sort(), [pets.key, vet.key].sort());
    // The rule had nothing left to do once its sub-category went: it goes,
    // rather than pointing at the deleted parent.
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM category_rules WHERE category IN (?, ?)').get(pets.key, vet.key).n, 0);
    assert.deepEqual(db.prepare('SELECT category, subcategory FROM transactions WHERE id = ?').get(t1),
      { category: 'GENERAL_MERCHANDISE', subcategory: null }, 'the row goes back to what the bank said');
    const listed = C.listCategories();
    const keys = [...listed.map((c) => c.key), ...listed.flatMap((c) => c.subcategories.map((s) => s.key))];
    assert.ok(!keys.includes(pets.key) && !keys.includes(vet.key), 'listCategories has no trace of either');
  } finally {
    dropItem(bank);
  }
});

test('B1: a sub-category deleted on its own still files its rows and rules under its parent', () => {
  const bank = item('ACME Bank');
  const chk = account(bank, 'Jane Doe Chequing 2', 'depository', 'checking', 'CAD', 1000);
  try {
    const t1 = tx(chk, '2026-11-10', 'ACME GARDEN CENTRE', 25, 'HOME_IMPROVEMENT');
    const garden = C.createCategory({ label: 'Garden' });
    const seeds = C.createCategory({ label: 'Seeds', parent: garden.key });
    addRule({ match_type: 'merchant', pattern: db.prepare('SELECT merchant_key FROM transactions WHERE id = ?').get(t1).merchant_key || 'acme garden centre', category: seeds.key });
    C.deleteCategory(seeds.key, { reapply: applyAllRules });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM category_rules WHERE category = ?').get(garden.key).n, 1);
    assert.deepEqual(db.prepare('SELECT category, subcategory FROM transactions WHERE id = ?').get(t1), { category: garden.key, subcategory: null });
    C.deleteCategory(garden.key, { reapply: applyAllRules });
  } finally {
    dropItem(bank);
  }
});

// ======================================================================
// B2. Blended funds and targets with no blended class
// ======================================================================

test('B2: without a blended target, a target-date fund is left out of drift and trades — with a note — and counts once one is set', () => {
  const rk = item('ACME Recordkeeper');
  const plan = account(rk, 'Jane Doe 401k', 'investment', '401k', 'USD', 100000);
  const brok = account(rk, 'Jane Doe Brokerage', 'investment', 'brokerage', 'USD', 0);
  db.prepare(`INSERT INTO securities (id, ticker, name, type, close_price, currency) VALUES
    ('rv-s1', 'VTI', 'Vanguard Total', 'etf', 300, 'USD'), ('rv-s2', NULL, 'Target Retirement 2055 Trust', 'mutual fund', 50, 'USD'),
    ('rv-s3', 'BND', 'Bond', 'etf', 70, 'USD')`).run();
  db.prepare(`INSERT INTO holdings (account_id, security_id, quantity, value, currency) VALUES
    (?, 'rv-s2', 1200, 60000, 'USD'), (?, 'rv-s1', 100, 32000, 'USD'), (?, 'rv-s3', 100, 8000, 'USD')`).run(plan, brok, brok);
  try {
    // The 80/20 preset, as saved before Phase 3: no blended class.
    P.saveAllocation({ currency: 'USD', targets: { us_equity: 48, intl_equity: 32, bonds: 20 } });
    const al = P.allocation({ currency: 'USD' });
    assert.equal(al.rows.some((r) => r.key === 'blended'), false, 'no blended row to drift');
    assert.equal(al.classifiedTotal, 40000, 'percentages over what the targets cover');
    assert.deepEqual(al.blendedLeftOut, [{ label: 'Target Retirement 2055 Trust', value: 60000 }]);
    assert.ok(al.notes.some((x) => /blended fund.*left out.*until you set a target for blended funds/.test(x)), al.notes.join(' | '));

    const rb = P.rebalance({ currency: 'USD', mode: 'full' });
    assert.equal(rb.trades.some((t) => t.key === 'blended'), false, 'nothing sells the target-date fund');
    assert.ok(rb.trades.every((t) => t.legs.every((l) => !(l.funds || []).includes('Target Retirement 2055 Trust'))));
    assert.ok(rb.notes.some((x) => /left out of these suggestions/.test(x)));

    // A real blended target brings it back into the arithmetic.
    P.saveAllocation({ currency: 'USD', targets: { us_equity: 25, intl_equity: 10, bonds: 5, blended: 60 } });
    const al2 = P.allocation({ currency: 'USD' });
    assert.equal(al2.classifiedTotal, 100000);
    assert.equal(al2.rows.find((r) => r.key === 'blended').pct, 60);
    assert.deepEqual(al2.blendedLeftOut, []);
  } finally {
    P.saveAllocation({ currency: 'USD', targets: null });
    dropItem(rk);
    db.prepare("DELETE FROM securities WHERE id LIKE 'rv-s%'").run();
  }
});

// ======================================================================
// S1. Renumbered migrations
// ======================================================================

const PHASE3 = ['user_categories', 'fx_rates', 'workplace_sources', 'securities_master', 'import_mappings'];

test('S1: migrations 5, 6 and 7 are idempotent and order-free, so migration 8 can run them again', () => {
  const conn = new Database(':memory:');
  // The schema-4 tables migrations 5 to 8 touch.
  conn.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE accounts (id INTEGER PRIMARY KEY);
    CREATE TABLE transactions (id TEXT PRIMARY KEY, category TEXT);
    CREATE TABLE imports (id INTEGER PRIMARY KEY, account_id INTEGER);`);
  for (const v of [6, 4, 5, 4, 6, 5]) MIGRATIONS[v](conn);
  MIGRATIONS[7](conn);
  MIGRATIONS[7](conn);
  const tables = conn.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all().map((r) => r.name);
  for (const t of PHASE3) assert.ok(tables.includes(t), t);
  const cols = (t) => conn.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
  assert.ok(cols('transactions').includes('subcategory'));
  assert.ok(cols('imports').includes('restore'));
  conn.close();
  assert.ok(MIGRATIONS.length >= 8);
});

test('S1: a file a branch build stamped 5, with only the securities tables, gets everything it skipped', () => {
  const branch = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-branch-'));
  const env = {
    ...process.env, FINSTORE_DB_DIR: branch, FINSTORE_KEYS_FILE: path.join(branch, 'keys.env'),
    PLAID_CLIENT_ID: 'test-client', PLAID_SECRET: 'test-secret', PLAID_ENV: 'sandbox',
  };
  const report = `const { default: db } = await import(${JSON.stringify(path.join(root, 'server/db.js'))});
    const cols = (t) => db.prepare('PRAGMA table_info(' + t + ')').all().map((c) => c.name);
    console.log(JSON.stringify({ v: db.pragma('user_version', { simple: true }),
      tables: db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name),
      tx: cols('transactions'), imports: cols('imports') }));`;
  try {
    execFileSync(process.execPath, ['--input-type=module', '-e', report], { env });
    // Wind it back to what a Phase 3C-only build wrote: its tables, stamped 5.
    const conn = new Database(path.join(branch, 'finstore-sandbox.db'));
    conn.exec('DROP TABLE user_categories; DROP TABLE fx_rates; DROP TABLE workplace_sources; ALTER TABLE transactions DROP COLUMN subcategory;');
    conn.pragma('user_version = 5');
    conn.close();
    const out = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', report], { env, encoding: 'utf8' }).trim().split('\n').pop());
    assert.equal(out.v, MIGRATIONS.length);
    for (const t of PHASE3) assert.ok(out.tables.includes(t), `${t} after migrating`);
    assert.ok(out.tx.includes('subcategory'), 'transactions.subcategory after migrating');
  } finally {
    fs.rmSync(branch, { recursive: true, force: true });
  }
});

// ======================================================================
// S2. One source of truth for the employer match
// ======================================================================

test('S2: entered match dollars are the truth; without them the match is estimated from the profile, and says so', () => {
  const rk = item('ACME Recordkeeper');
  const wp = account(rk, 'Jane Doe ACME 401k', 'investment', '401k', 'USD', 50000);
  const bucket = () => R.contributionStatus({ asOf: AS_OF }).buckets.find((b) => b.key === 'workplace');
  try {
    // An unknown cap is allowed: the match carried over from a percentage.
    setProfile({ workplacePlan: { match: { type: 'formula', percent: 50, upToPercentOfPay: null } } });
    assert.equal(bucket().employerMatch, null, 'no deferrals entered: nothing to match yet');

    R.saveWorkplaceSources({ accountId: wp, year: 2026, sources: { pretax: 10000, roth: 2000 } });
    let b = bucket();
    assert.equal(b.employerMatch, 6000, '50% of the 12,000 entered, uncapped with no pay figure');
    assert.equal(b.matchEstimated, true);
    assert.equal(b.allIn, 18000, 'every source known: the estimate is part of everything in');

    setProfile({ workplacePlan: { match: { type: 'dollars', annual: 4000 } } });
    b = bucket();
    assert.equal(b.employerMatch, 4000);
    assert.equal(b.matchEstimated, true);

    R.saveWorkplaceSources({ accountId: wp, year: 2026, sources: { match: 5000 } });
    b = bucket();
    assert.equal(b.employerMatch, 5000, 'the entered dollars win');
    assert.equal(b.matchEstimated, false);
    assert.equal(b.allIn, 17000);

    // The formula, with pay known, matches deferrals only up to the cap.
    assert.deepEqual(R.estimateMatch({ type: 'formula', percent: 50, upToPercentOfPay: 6 }, { deferrals: 20000, pay: 100000 }), { amount: 3000, upperBound: false });
    assert.deepEqual(R.estimateMatch({ type: 'formula', percent: 100, upToPercentOfPay: 4 }, { deferrals: 2000, pay: 100000 }), { amount: 2000, upperBound: false });
  } finally {
    setProfile({ workplacePlan: { match: null } });
    dropItem(rk);
  }
});

test('S2: a capped formula with no pay figure is only an upper bound, kept out of everything in', () => {
  const rk = item('ACME Recordkeeper');
  const wp = account(rk, 'Jane Doe Capped 401k', 'investment', '401k', 'USD', 50000);
  const bucket = () => R.contributionStatus({ asOf: AS_OF }).buckets.find((b) => b.key === 'workplace');
  try {
    R.saveWorkplaceSources({ accountId: wp, year: 2026, sources: { pretax: 24500, after_tax: 10000 } });
    setProfile({ workplacePlan: { match: { type: 'formula', percent: 50, upToPercentOfPay: 6 } } });
    let b = bucket();
    assert.equal(b.employerMatch, 12250, 'the most the formula could give, uncapped');
    assert.equal(b.matchEstimated, true);
    assert.equal(b.matchUpperBound, true);
    assert.equal(b.allIn, 34500, 'not counted as money in: the cap could make it far less');

    // An uncapped formula (one carried over from the old percentage) is a figure.
    setProfile({ workplacePlan: { match: { type: 'formula', percent: 50, upToPercentOfPay: null } } });
    b = bucket();
    assert.equal(b.matchUpperBound, false);
    assert.equal(b.allIn, 46750);
    assert.deepEqual(R.estimateMatch({ type: 'formula', percent: 50, upToPercentOfPay: 6 }, { deferrals: 24500 }), { amount: 12250, upperBound: true });
  } finally {
    setProfile({ workplacePlan: { match: null } });
    dropItem(rk);
  }
});

// ======================================================================
// S3. Payee words in SQL
// ======================================================================

test('S3: payee words are bound as parameters, and refused unless they are short plain text', () => {
  const bank = item('ACME Bank');
  const chk = account(bank, 'Jane Doe USD Chequing', 'depository', 'checking', 'USD', 1000);
  try {
    tx(chk, '2026-05-01', "O'DOE LOAN SERVICES", 200, 'LOAN_PAYMENTS', 'USD');
    tx(chk, '2026-05-02', 'ACME 100% LOANS', 150, 'LOAN_PAYMENTS', 'USD');
    Q.saveQuirks({ payees: { studentLoan: ["o'doe loan"] } });
    const loans = () => T.taxSummary({ country: 'US', year: 2026, asOf: AS_OF }).deductions.find((d) => d.key === 'studentLoan');
    assert.deepEqual(loans().groups.map((g) => g.payee), ["O'DOE LOAN SERVICES"], 'a quote is just a character');
    // % and _ are literal, not wildcards.
    Q.saveQuirks({ payees: { studentLoan: ['acme 1_0%'] } });
    assert.equal(loans(), undefined);

    const bad = [["o'doe\u0000x"], ['x'], ['a'.repeat(61)], [42], Array.from({ length: 21 }, (_, i) => `acme ${i}`)];
    for (const words of bad) assert.throws(() => Q.saveQuirks({ payees: { studentLoan: words } }), is400, JSON.stringify(words).slice(0, 40));
    assert.throws(() => Q.saveQuirks({ payees: JSON.parse('{"__proto__": ["acme"]}') }), is400);
  } finally {
    Q.saveQuirks({ payees: { studentLoan: [] } });
    dropItem(bank);
  }
});

// ======================================================================
// S4. taxYearLabels as keywords
// ======================================================================

test('S4: taxYearLabels are lists of plain keywords; anything else is a 400; the defaults read exactly as before', () => {
  const bad = ['nonsense', { prior: '' }, { prior: [] }, { prior: ['ok'], other: ['x'] }, { prior: ['x'.repeat(41)] }, { current: [7] }, ['prior year']];
  for (const v of bad) {
    assert.throws(() => Q.saveQuirks({ institutionId: 'ins_rv', quirks: { taxYearLabels: v } }), is400, JSON.stringify(v));
  }
  // A keyword is matched literally, as whole words.
  Q.saveQuirks({ institutionId: 'ins_rv', quirks: { taxYearLabels: { prior: ['last yr.', '(a+)+'] } } });
  try {
    const p = Q.taxYearPatterns(Q.quirksFor('ins_rv'));
    assert.equal(R.taxYearOf({ date: '2026-02-02', name: 'IRA contribution LAST YR.' }, p), 2025);
    assert.equal(R.taxYearOf({ date: '2026-02-02', name: 'IRA contribution (a+)+' }, p), 2025);
    assert.equal(R.taxYearOf({ date: '2026-02-02', name: 'IRA contribution aaaa' }, p), 2026, 'not a regular expression');
    assert.equal(R.taxYearOf({ date: '2026-02-02', name: 'pastlast yr.' }, p), 2026, 'whole words only');
  } finally {
    Q.saveQuirks({ institutionId: 'ins_rv', quirks: { taxYearLabels: null } });
  }

  // The defaults against the expressions they replaced.
  const OLD = { prior: /\bprior[\s-]*(?:tax[\s-]*)?year\b|\bfor\s+20\d\d\b/i, current: /\bcurrent[\s-]*(?:tax[\s-]*)?year\b/i };
  const now = Q.taxYearPatterns();
  const names = ['PRIOR YEAR IRA', 'prior-year contribution', 'Prior Tax Year', 'prior-tax-year', 'prioryear', 'CURRENT YEAR', 'current tax-year',
    'Contribution for 2025', 'for  2031 x', 'Plan Contribution', 'superprior year', 'prior years', 'priority yearly', 'currently yearning'];
  for (const s of names) {
    assert.equal(now.prior.test(s), OLD.prior.test(s), `prior: ${s}`);
    assert.equal(now.current.test(s), OLD.current.test(s), `current: ${s}`);
  }
});

// ======================================================================
// S5. Allow-lists by own keys
// ======================================================================

test('S5: "constructor", "toString" and "__proto__" are refused everywhere a name is looked up', async () => {
  const brok = item('ACME Brokerage');
  const a = account(brok, 'Jane Doe Brokerage 2', 'investment', 'brokerage', 'USD', 30000);
  db.prepare(`INSERT INTO securities (id, ticker, name, type, close_price, currency) VALUES ('rv-p1', 'ABCD', 'Some fund', 'etf', 10, 'USD')`).run();
  db.prepare(`INSERT INTO holdings (account_id, security_id, quantity, value, currency) VALUES (?, 'rv-p1', 1500, 15000, 'USD')`).run(a);
  const wp = account(brok, 'Jane Doe 401k 2', 'investment', '401k', 'USD', 1000);
  try {
    for (const bad of ['constructor', 'toString', '__proto__']) {
      for (const field of ['assetClass', 'region', 'lookThrough']) {
        assert.throws(() => S.updateSecurity('ABCD', { [field]: bad }), is400, `${field}: ${bad}`);
      }
      assert.throws(() => P.validateTargets(JSON.parse(`{"${bad}": 100}`)), is400, `target ${bad}`);
      assert.throws(() => P.saveAllocation({ currency: 'USD', overrides: { ABCD: bad } }), is400, `override ${bad}`);
      assert.throws(() => L.saveLimitFigure({ country: 'US', year: 2026, key: bad, value: 1 }), is400, `limit ${bad}`);
      assert.throws(() => R.saveConfig({ limits: JSON.parse(`{"${bad}": 1}`) }), is400, `retirement limit ${bad}`);
      assert.throws(() => R.importWorkplaceSources([{ accountId: wp, year: 2026, source: bad, amount: 1 }]), is400, `source ${bad}`);
      assert.throws(() => Q.saveQuirks({ institutionId: 'ins_rv', quirks: JSON.parse(`{"${bad}": 1}`) }), is400, `quirk ${bad}`);
      const put = await call('PUT', '/api/limits', { country: 'US', year: 2026, key: bad, value: 1 });
      assert.equal(put.status, 400, `PUT /api/limits ${bad}`);
      const sec = await call('PUT', '/api/securities/ABCD', { lookThrough: bad });
      assert.equal(sec.status, 400, `PUT /securities ${bad}`);
    }
    assert.equal(S.resolveSecurity({ ticker: 'ABCD', security_id: 'rv-p1' }).look_through, null, 'nothing was stored');
    assert.equal(S.coversOf({ look_through: 'toString' }), null, 'a stored oddity reads as nothing');
  } finally {
    dropItem(brok);
    db.prepare("DELETE FROM securities_master WHERE key = 'ABCD'").run();
    db.prepare("DELETE FROM securities WHERE id = 'rv-p1'").run();
  }
});

test('S5: a null workplace-source row is a 400, not a 500', async () => {
  assert.throws(() => R.importWorkplaceSources([null]), is400);
  const r = await call('POST', '/api/workplace-plan/import', { rows: [null] });
  assert.equal(r.status, 400);
});

// ======================================================================
// S6. Holdings and activity columns
// ======================================================================

test('S6: a Symbol header is the symbol in a holdings list, and only a name header is its name', () => {
  const p = I.previewCsv('Symbol,Quantity,Price,Market Value\nXEQT,1,30,30\nVTI,2,300,600\n', { mode: 'holdings' });
  assert.equal(p.mapping.symbol, 0);
  assert.deepEqual(p.mapping.description, []);
  assert.deepEqual(p.holdings.map((h) => [h.symbol, h.name]), [['XEQT', null], ['VTI', null]]);
  const named = I.previewCsv('Symbol,Description,Quantity,Price,Market Value\nXEQT,iShares Core,1,30,30\n', { mode: 'holdings' });
  assert.equal(named.mapping.symbol, 0);
  assert.deepEqual(named.mapping.description, [1]);
});

test('S6: an Action column is what each activity row was, not its description', () => {
  for (const [head, col] of [['Trade Date,Action,Ticker,Qty,Unit Price,Net Amount', 1], ['Date,Activity,Symbol,Quantity,Price,Amount', 1]]) {
    const p = I.previewCsv(`${head}\n2026-10-01,Buy,VTI,10,300,-3000\n2026-10-15,Dividend,VTI,,,25.10\n`, { accountType: 'investment' });
    assert.deepEqual(p.mapping.activity, [col], head);
    assert.deepEqual(p.mapping.description, [], head);
    assert.equal(p.mapping.symbol, 2, head);
    assert.deepEqual(p.sample.map((s) => s.activity?.type), ['buy', 'cash'], head);
  }
});

// ======================================================================
// S7. Holdings import: currencies, dates, undo
// ======================================================================

test('S7: a holdings list converts other currencies, refuses an older list, and can be undone', () => {
  db.prepare('DELETE FROM fx_rates').run();
  const csv = 'Symbol,Description,Quantity,Price,Market Value,Currency\nXEQT,iShares Core Equity,100,30,3000,CAD\nVTI,Vanguard Total,10,300,3000,USD\n';
  const fresh = { name: 'Jane Doe TFSA', type: 'investment', subtype: 'tfsa', currency: 'CAD' };
  assert.throws(() => I.importCsv({ text: csv, mode: 'holdings', newAccount: fresh }), (e) => is400(e) && /USD/.test(e.message));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM accounts WHERE name = ?').get(fresh.name).n, 0, 'refused before anything is written');

  F.storeRates('2026-11-13', { CAD: 1.4 });
  const r = I.importCsv({ text: csv, mode: 'holdings', newAccount: fresh, filename: 'positions.csv' });
  try {
    assert.equal(r.total, 7200, '3,000 CAD + 3,000 USD at 1.40');
    assert.ok(r.importId);
    const balance = () => db.prepare('SELECT balance_current FROM accounts WHERE id = ?').get(r.accountId).balance_current;
    assert.equal(balance(), 7200);

    assert.throws(() => I.importCsv({ text: 'Symbol,Quantity,Price,Market Value\nXEQT,1,30,30\n', mode: 'holdings', accountId: r.accountId, asOf: '2025-01-01' }),
      (e) => is400(e) && /older/.test(e.message));

    const r2 = I.importCsv({ text: 'Symbol,Quantity,Price,Market Value\nXEQT,1,30,30\n', mode: 'holdings', accountId: r.accountId });
    assert.equal(balance(), 30);
    assert.deepEqual(I.listImports().filter((m) => m.account_id === r.accountId).map((m) => [m.format, m.present]), [['holdings', 1], ['holdings', 2]]);
    assert.throws(() => I.undoImport(r.importId), is400, 'only the latest list can be undone');

    I.undoImport(r2.importId);
    assert.deepEqual(db.prepare('SELECT security_id, value, currency FROM holdings WHERE account_id = ? ORDER BY security_id').all(r.accountId),
      [{ security_id: 'csv:VTI', value: 3000, currency: 'USD' }, { security_id: 'csv:XEQT', value: 3000, currency: 'CAD' }]);
    assert.equal(balance(), 7200, 'the previous snapshot is back');

    const u = I.undoImport(r.importId);
    assert.equal(u.accountRemoved, true, 'the account the first list made goes with it');
  } finally {
    db.prepare('DELETE FROM accounts WHERE id = ?').run(r.accountId);
    db.prepare('DELETE FROM fx_rates').run();
  }
});

test('S7: undoing an import that made an account keeps the account when anything else refers to it', () => {
  // A holdings list makes a workplace plan; then a goal and its sources are added.
  const r = I.importCsv({ text: 'Symbol,Description,Quantity,Price,Market Value\nVTI,Vanguard Total,10,300,3000\n', mode: 'holdings',
    newAccount: { name: 'Jane Doe ACME 401k', type: 'investment', subtype: '401k', currency: 'USD' } });
  const id = r.accountId;
  db.prepare(`INSERT INTO goals (name, kind, target, currency, account_id) VALUES ('Max it', 'account', 100000, 'USD', ?)`).run(id);
  R.saveWorkplaceSources({ accountId: id, year: 2026, sources: { pretax: 23000, match: 5000 } });
  try {
    const u = I.undoImport(r.importId);
    assert.equal(u.accountRemoved, false);
    assert.match(u.keptBecause, /a goal/);
    assert.match(u.keptBecause, /workplace plan sources/);
    assert.ok(db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(id), 'the account survives');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM goals WHERE account_id = ?').get(id).n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workplace_sources WHERE account_id = ?').get(id).n, 2);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM holdings WHERE account_id = ?').get(id).n, 0, 'emptied of what the list brought');
  } finally {
    db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
  }

  // A bank file makes a chequing account; then a rule scoped to it is added.
  const bankCsv = 'Date,Description,Amount\n2026-11-02,ACME GROCER,-42.10\n2026-11-03,ACME COFFEE,-4.50\n';
  const b = I.importCsv({ text: bankCsv, dateOrder: 'mdy', flipSign: true, newAccount: { name: 'Jane Doe Chequing 3', type: 'depository', subtype: 'checking', currency: 'CAD' } });
  db.prepare(`INSERT INTO category_rules (match_type, pattern, category, account_id) VALUES ('merchant', 'acme grocer', 'FOOD_AND_DRINK', ?)`).run(b.accountId);
  db.prepare('UPDATE accounts SET alias = ? WHERE id = ?').run('Everyday', b.accountId);
  try {
    const u = I.undoImport(b.importId);
    assert.equal(u.accountRemoved, false);
    assert.match(u.keptBecause, /a category rule/);
    assert.match(u.keptBecause, /a nickname/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM category_rules WHERE account_id = ?').get(b.accountId).n, 1);
    assert.equal(db.prepare('SELECT alias FROM accounts WHERE id = ?').get(b.accountId).alias, 'Everyday');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE account_id = ?').get(b.accountId).n, 0);
  } finally {
    db.prepare('DELETE FROM category_rules WHERE account_id = ?').run(b.accountId);
    db.prepare('DELETE FROM accounts WHERE id = ?').run(b.accountId);
  }

  // With nothing else attached, the account goes with the import, both ways.
  const h = I.importCsv({ text: 'Symbol,Quantity,Price,Market Value\nVTI,1,300,300\n', mode: 'holdings',
    newAccount: { name: 'Jane Doe Spare', type: 'investment', subtype: 'brokerage', currency: 'USD' } });
  assert.deepEqual(I.undoImport(h.importId), { ok: true, removed: 1, accountRemoved: true, keptBecause: null });
  assert.equal(db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(h.accountId), undefined);
  const c = I.importCsv({ text: bankCsv, dateOrder: 'mdy', flipSign: true, newAccount: { name: 'Jane Doe Chequing 4', type: 'depository', subtype: 'checking', currency: 'CAD' } });
  const cu = I.undoImport(c.importId);
  assert.equal(cu.accountRemoved, true);
  assert.equal(db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(c.accountId), undefined);
});

test('S7: a rate from after the list’s date is used only with a note saying so', () => {
  db.prepare('DELETE FROM fx_rates').run();
  F.storeRates('2026-11-13', { CAD: 1.4 });
  const csv = 'Symbol,Quantity,Price,Market Value,Currency\nVTI,10,300,3000,USD\n';
  try {
    const early = I.importCsv({ text: csv, mode: 'holdings', asOf: '2026-01-05', dryRun: true,
      newAccount: { name: 'Jane Doe TFSA 3', type: 'investment', subtype: 'tfsa', currency: 'CAD' } });
    assert.equal(early.total, 4200);
    assert.match(early.rateNote, /no exchange rate from on or before 2026-01-05.*USD \(2026-11-13\)/);
    const late = I.importCsv({ text: csv, mode: 'holdings', dryRun: true,
      newAccount: { name: 'Jane Doe TFSA 3', type: 'investment', subtype: 'tfsa', currency: 'CAD' } });
    assert.equal(late.rateNote, null);
  } finally {
    db.prepare('DELETE FROM fx_rates').run();
  }
});

// ======================================================================
// S8. Profile features, enforced on the server
// ======================================================================

test('S8: US contribution findings need a US filer, Canadian room needs a Canadian one', () => {
  const rk = item('ACME Recordkeeper');
  const wp = account(rk, 'Jane Doe Over 401k', 'investment', '401k', 'USD', 50000);
  const cab = item('ACME Bank of Canada');
  const tfsa = account(cab, 'Jane Doe TFSA 2', 'investment', 'tfsa', 'CAD', 1000);
  // A TFSA withdrawal this year: a Canadian room finding to look for.
  db.prepare(`INSERT INTO investment_transactions (id, account_id, date, type, subtype, quantity, price, amount, fees, name, currency)
    VALUES ('rv-w1', ?, '2026-09-01', 'cash', 'withdrawal', 0, 1, 1500, 0, 'Withdrawal', 'CAD')`).run(tfsa);
  R.saveWorkplaceSources({ accountId: wp, year: 2026, sources: { pretax: 30000 } });
  const ids = () => generateInsights({ asOf: AS_OF }).insights.map((i) => i.id);
  try {
    setProfile({ countries: ['US', 'CA'] });
    const both = ids();
    assert.ok(both.includes('contrib-over-workplace-2026'), both.join(', '));
    assert.ok(both.some((i) => i.startsWith('cra-')), both.join(', '));

    setProfile({ countries: ['CA'] });
    const ca = ids();
    assert.ok(!ca.some((i) => i.startsWith('contrib-')), ca.join(', '));
    assert.ok(ca.some((i) => i.startsWith('cra-')));

    setProfile({ countries: ['US'] });
    const us = ids();
    assert.ok(us.includes('contrib-over-workplace-2026'));
    assert.ok(!us.some((i) => i.startsWith('cra-')), us.join(', '));
  } finally {
    db.prepare("DELETE FROM settings WHERE key = 'profile'").run();
    dropItem(rk);
    dropItem(cab);
  }
});

test('S8: estimated-tax dates only for the self-employed, FBAR and 8938 only when the profile says so', () => {
  const cab = item('ACME Bank of Canada');
  account(cab, 'Jane Doe CAD Savings', 'depository', 'savings', 'CAD', 20000);
  const usb = item('ACME Bank');
  account(usb, 'Jane Doe USD Savings', 'depository', 'savings', 'USD', 1000);
  const summary = () => T.taxSummary({ country: 'US', year: 2026, asOf: AS_OF });
  const quarterly = (s) => s.dates.filter((d) => /^q[1-4]$/.test(d.key)).length;
  const fbarItems = (s) => s.checklist.items.filter((i) => i.id === 'fbar' || i.id === '8938').length;
  try {
    setProfile({ countries: ['US'], employment: 'employee' });
    assert.equal(quarterly(summary()), 0);
    assert.equal(fbarItems(summary()), 2, 'a US filer with Canadian dollars');
    setProfile({ employment: 'self_employed' });
    assert.equal(quarterly(summary()), 4);
    setProfile({ countries: ['CA'] });
    assert.equal(fbarItems(summary()), 0, 'not a US filer');
  } finally {
    db.prepare("DELETE FROM settings WHERE key = 'profile'").run();
    dropItem(cab);
    dropItem(usb);
  }
});

// ======================================================================
// S9, S10 and the nits
// ======================================================================

test('S9: an over-limit workplace plan points at the sources entered, not a match rate', () => {
  const rk = item('ACME Recordkeeper');
  const wp = account(rk, 'Jane Doe Copy 401k', 'investment', '401k', 'USD', 50000);
  R.saveWorkplaceSources({ accountId: wp, year: 2026, sources: { pretax: 30000, match: 5000 } });
  try {
    const over = generateInsights({ asOf: AS_OF }).insights.find((i) => i.id === 'contrib-over-workplace-2026');
    assert.ok(over);
    assert.match(over.detail, /workplace plan card under Plan → Contribution room/);
    assert.doesNotMatch(over.detail, /match rate/);
  } finally {
    dropItem(rk);
  }
});

test('S10: demo and recurring examples use invented names only', () => {
  const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
  assert.match(read('server/recurring.js'), /ACME PAYROLL/);
  assert.match(read('server/demo.js'), /ACME College/);
});

test('nit: the tax page converts at the tax year’s closing rate from the FX table', () => {
  const cab = item('ACME Bank of Canada');
  account(cab, 'Jane Doe CAD Chequing', 'depository', 'checking', 'CAD', 13000);
  F.storeRates('2025-12-31', { CAD: 1.3 });
  F.storeRates('2026-11-13', { CAD: 1.5 });
  try {
    assert.equal(T.taxSummary({ country: 'US', year: 2025, asOf: AS_OF }).foreign.rate, 1.3);
    assert.equal(T.taxSummary({ country: 'US', year: 2026, asOf: AS_OF }).foreign.rate, 1.5);
    assert.equal(T.taxSummary({ country: 'US', year: 2026, asOf: AS_OF }).foreign.rateNote, null);
    // Nothing kept from 2024: the later rate stands in, and the page says so.
    const y24 = T.taxSummary({ country: 'US', year: 2024, asOf: AS_OF });
    assert.equal(y24.foreign.rate, 1.3);
    assert.match(y24.foreign.rateNote, /No USD\/CAD rate from 2024.*2025-12-31/);
    assert.ok(y24.notes.includes(y24.foreign.rateNote));
  } finally {
    db.prepare('DELETE FROM fx_rates').run();
    dropItem(cab);
  }
});

test('nit: retirement settings are all checked before any is written', () => {
  const before = L.limitValue('US', 2026, 'ira');
  assert.throws(() => R.saveConfig({ limits: { ira: 9999 }, adjustments: { 'not-an-account': 5 } }), is400);
  assert.throws(() => R.saveConfig({ limits: { ira: 9999 }, hsaFamily: 'yes' }), is400);
  assert.equal(L.limitValue('US', 2026, 'ira'), before, 'the limit was not saved on the way to the error');
});

test('nit: the dead look-through helper is gone', async () => {
  const portfolio = await import('../server/portfolio.js');
  assert.equal('lookThrough' in portfolio, false);
});

