// Phase 3A: the profile and the features it switches on, currency formatting
// for any currency, one FX table by date, and categories from one endpoint.
//
// A fixed clock (Monday 16 November 2026, Toronto) and invented figures for
// an invented person (Jane Doe, who works at ACME).
//
//   npm test

import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';

process.env.TZ = 'America/Toronto';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-p3profile-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-16T17:00:00Z') });

const { default: db, setSetting, getSetting, MIGRATIONS } = await import('../server/db.js');
const A = await import('../server/analytics.js');
const P = await import('../server/profile.js');
const C = await import('../server/categories.js');
const FX = await import('../server/fx.js');
const { cashBuffer } = await import('../server/forecast.js');
const { applyAllRules, categoryOptions } = await import('../server/rules.js');
const { splitTransaction } = await import('../server/ledger.js');
const { spendingMonth } = await import('../server/spending.js');
const web = await import('../web/src/api.js');
const profileRoutes = (await import('../server/routes/profile.js')).default;
const ledgerRoutes = (await import('../server/routes/ledger.js')).default;

const TODAY = '2026-11-16';
assert.equal(A.today(), TODAY);
// The rate feed counts as asked today: nothing here reaches the network.
setSetting('fx_date', TODAY);

// ---------- the routes, on a local port ----------
const app = express();
app.use(express.json());
app.use(profileRoutes);
app.use(ledgerRoutes);
const server = http.createServer(app);
server.keepAliveTimeout = 0;
server.listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const base = `http://127.0.0.1:${server.address().port}`;
const call = async (method, p, body) => {
  const r = await fetch(base + p, {
    method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
};
const get = (p) => call('GET', p);
const put = (p, b) => call('PUT', p, b);
const post = (p, b) => call('POST', p, b);
const patch = (p, b) => call('PATCH', p, b);
const del = (p) => call('DELETE', p);
test.after(() => server.close());

// ---------- fixture helpers ----------
let items = 0;
const item = (name, { manual = 0 } = {}) => db.prepare(`INSERT INTO items (plaid_item_id, access_token, institution_name, is_demo, is_manual, status, last_sync)
  VALUES (?, 'tok', ?, 0, ?, 'ok', '${TODAY} 15:00:00')`).run(`it${++items}`, name, manual).lastInsertRowid;
const BANK = item('Bank');
const acct = (name, type, subtype, currency, current = 0, { itemId = BANK } = {}) => db.prepare(`
  INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current)
  VALUES (?, ?, ?, ?, ?, ?, ?)`).run(itemId, `pa_${name}`, name, type, subtype, currency, current).lastInsertRowid;
let n = 0;
const tx = (account, date, name, amount, category, { detail = null } = {}) => {
  const id = `t${++n}`;
  const cur = db.prepare('SELECT currency FROM accounts WHERE id = ?').get(account).currency;
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, category_detail, pending)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`).run(id, account, date, name, name, amount, cur, category, detail);
  return id;
};
const resetProfile = () => db.prepare(`DELETE FROM settings WHERE key IN ('profile', 'profile_prompt_dismissed', 'home_currency', 'cash_buffer')`).run();

// ======================================================================
// Schema
// ======================================================================
test('the migration adds user categories, a transaction sub-category and the FX table', () => {
  assert.equal(db.pragma('user_version', { simple: true }), MIGRATIONS.length);
  const cols = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
  assert.deepEqual(cols('user_categories'), ['key', 'label', 'parent', 'created_at']);
  assert.ok(cols('transactions').includes('subcategory'));
  assert.deepEqual(cols('fx_rates'), ['date', 'currency', 'per_usd', 'source']);
});

// ======================================================================
// Profile: defaults inferred from the accounts
// ======================================================================
test('with no accounts the profile is unset and its defaults are guesses', async () => {
  const r = await get('/api/profile');
  assert.equal(r.status, 200);
  assert.equal(r.body.isSet, false);
  assert.equal(r.body.promptDismissed, false);
  assert.deepEqual(r.body.profile.countries, ['US'], 'nothing held: the default country');
  assert.equal(r.body.profile.employment, 'employee');
  assert.equal(r.body.profile.filingStatus, null, 'not said, not invented');
  assert.equal(r.body.profile.paysCardsInFull, true, 'no cards, nothing carried');
  assert.deepEqual(r.body.profile.workplacePlan, { afterTax: false, match: null });
  assert.deepEqual(r.body.profile.cashBuffer, { amount: 500, isDefault: true });
  for (const k of ['countries', 'employment', 'paysCardsInFull', 'cashBuffer']) assert.ok(r.body.inferred.includes(k), k);
});

// Created in the test, not at load: tests run after the whole file is read.
let CHQ;

test('defaults follow the accounts: countries from the currencies held, a carried balance from interest charged', () => {
  CHQ = acct('Chequing', 'depository', 'checking', 'CAD', 8000);
  acct('US Checking', 'depository', 'checking', 'USD', 3000);
  const CARD = acct('Card', 'credit', 'credit card', 'CAD', 900);
  tx(CARD, '2026-10-20', 'PURCHASE INTEREST CHARGE', 14.2, 'BANK_FEES', { detail: 'BANK_FEES_INTEREST_CHARGE' });
  const { profile, isSet, inferred } = P.getProfile();
  assert.equal(isSet, false);
  assert.deepEqual(profile.countries, ['CA', 'US'], 'CAD and USD held, the bigger first');
  assert.equal(profile.paysCardsInFull, false, 'interest on the card this autumn');
  assert.equal(profile.homeCurrency, 'CAD', 'the currency holding the most');
  assert.ok(inferred.includes('countries') && inferred.includes('paysCardsInFull') && inferred.includes('homeCurrency'));
  const f = P.features(profile);
  assert.equal(f.debt, true, 'a card balance carried shows the Debt tab');
  assert.equal(f.multiCurrency, true);
  assert.deepEqual(f.taxCountries, ['CA', 'US']);
});

// ======================================================================
// Profile: validation
// ======================================================================
test('the profile refuses unknown keys and wrong types, and writes nothing when it does', async () => {
  resetProfile();
  const bad = [
    [['nope'], 'an array'],
    [{ nickname: 'Jane Doe' }, 'unknown key'],
    [{ countries: 'US' }, 'countries not a list'],
    [{ countries: [] }, 'no country'],
    [{ countries: ['MX'] }, 'unknown country'],
    [{ countries: ['US', 'US'] }, 'twice'],
    [{ filingStatus: 'complicated' }, 'filing status'],
    [{ employment: 'freelance' }, 'employment'],
    [{ employment: null }, 'employment null'],
    [{ paysCardsInFull: 'yes' }, 'boolean as text'],
    [{ paysCardsInFull: 1 }, 'boolean as number'],
    [{ workplacePlan: true }, 'plan not an object'],
    [{ workplacePlan: { roth: true } }, 'unknown plan key'],
    [{ workplacePlan: { afterTax: 'true' } }, 'afterTax as text'],
    [{ workplacePlan: { match: { type: 'formula', percent: '50', upToPercentOfPay: 6 } } }, 'percent as text'],
    [{ workplacePlan: { match: { type: 'formula', percent: 50 } } }, 'formula missing the cap'],
    [{ workplacePlan: { match: { type: 'formula', percent: 50, upToPercentOfPay: 6, employer: 'ACME' } } }, 'unknown match key'],
    [{ workplacePlan: { match: { type: 'dollars', annual: -1 } } }, 'negative dollars'],
    [{ workplacePlan: { match: { type: 'shares', annual: 10 } } }, 'unknown match type'],
    [{ homeCurrency: 'usd' }, 'lower-case code'],
    [{ homeCurrency: 'ZZZ' }, 'not a currency'],
    [{ homeCurrency: 'EUR' }, 'no accounts in it'],
    [{ cashBuffer: '500' }, 'buffer as text'],
    [{ cashBuffer: -5 }, 'negative buffer'],
    [{ employment: 'self_employed', countries: 'CA' }, 'one good field, one bad'],
  ];
  for (const [body, why] of bad) {
    const r = await put('/api/profile', body);
    assert.equal(r.status, 400, `${why}: ${JSON.stringify(body)}`);
    assert.ok(r.body.error, why);
  }
  assert.equal(getSetting('profile'), null, 'nothing was saved');
  assert.equal(P.getProfile().profile.employment, 'employee', 'the good field in a bad request was not saved either');
  assert.equal(cashBuffer().isDefault, true);
});

test('a valid profile saves, marks the profile set, and sets the home currency and buffer through their owners', async () => {
  resetProfile();
  const r = await put('/api/profile', {
    countries: ['CA'], filingStatus: null, employment: 'self_employed', paysCardsInFull: true,
    workplacePlan: { afterTax: true, match: { type: 'formula', percent: 50, upToPercentOfPay: 6 } },
    homeCurrency: 'USD', cashBuffer: 750,
  });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.isSet, true);
  assert.deepEqual(r.body.profile.countries, ['CA']);
  assert.deepEqual(r.body.profile.workplacePlan, { afterTax: true, match: { type: 'formula', percent: 50, upToPercentOfPay: 6 } });
  assert.equal(r.body.profile.homeCurrency, 'USD');
  assert.equal(getSetting('home_currency'), 'USD', 'the one home-currency setting');
  assert.deepEqual(cashBuffer(), { amount: 750, isDefault: false }, 'the one cash-buffer setting');
  assert.deepEqual(r.body.inferred, []);
  assert.equal(r.body.features.estimatedTax, true);
  // Nothing reads these as switches: retirement.js reads the match itself.
  assert.equal('afterTaxContributions' in r.body.features, false);
  assert.equal('employerMatch' in r.body.features, false);
  assert.equal(r.body.features.debt, false, 'cards paid in full and no loan: no Debt tab');

  // A partial update changes only what was sent; the plan merges.
  const r2 = await put('/api/profile', { workplacePlan: { match: { type: 'dollars', annual: 3000 } }, cashBuffer: null });
  assert.equal(r2.status, 200);
  assert.deepEqual(r2.body.profile.workplacePlan, { afterTax: true, match: { type: 'dollars', annual: 3000 } });
  assert.equal(r2.body.profile.employment, 'self_employed');
  assert.deepEqual(cashBuffer(), { amount: 500, isDefault: true }, 'null puts the default back');
});

test('the first-run prompt can be dismissed without setting the profile', async () => {
  resetProfile();
  const r = await post('/api/profile/dismiss', { dismissed: true });
  assert.equal(r.status, 200);
  assert.equal(r.body.promptDismissed, true);
  assert.equal(r.body.isSet, false);
  assert.equal((await post('/api/profile/dismiss', { dismissed: 'yes' })).status, 400);
});

// ======================================================================
// Features: the profile decides, not the currency held
// ======================================================================
test('a US-only profile hides the Canadian modules even with a CAD account', async () => {
  resetProfile();
  assert.ok(A.activeCurrencies().includes('CAD'));
  const r = await put('/api/profile', { countries: ['US'] });
  const f = r.body.features;
  assert.equal(f.caTax, false);
  assert.equal(f.caRegistered, false);
  assert.equal(f.usTax, true);
  assert.equal(f.usRetirement, true);
  assert.deepEqual(f.taxCountries, ['US']);
  assert.equal(f.fbar, true, 'a US filer with money held in CAD');
  assert.deepEqual((await get('/api/features')).body, f, 'the same flags on their own route');
});

test('a Canada-only profile hides the US modules even with a USD account', async () => {
  resetProfile();
  assert.ok(A.activeCurrencies().includes('USD'));
  const r = await put('/api/profile', { countries: ['CA'] });
  const f = r.body.features;
  assert.equal(f.usTax, false);
  assert.equal(f.usRetirement, false);
  assert.equal(f.fbar, false);
  assert.equal(f.caTax, true);
  assert.equal(f.caRegistered, true);
  assert.deepEqual(f.taxCountries, ['CA']);
});

test('the Debt tab shows for a loan even when cards are paid in full', () => {
  resetProfile();
  P.updateProfile({ paysCardsInFull: true });
  assert.equal(P.features().debt, false);
  const loan = acct('Car loan', 'loan', 'auto', 'CAD', 12000);
  assert.equal(P.features().debt, true);
  db.prepare('DELETE FROM accounts WHERE id = ?').run(loan);
  resetProfile();
});

// ======================================================================
// Currency formatting: Intl, for any currency
// ======================================================================
test('money is formatted through Intl for currencies with no table entry', () => {
  assert.equal(web.fmtMoney(1234.5, 'JPY'), '¥1,235', 'yen has no decimals');
  assert.equal(web.fmtMoney(1234.5, 'JPY', 2), '¥1,235', 'asking for cents on a currency without them gives whole yen');
  assert.equal(web.currencyDigits('JPY'), 0);
  // Phase 4 house style: whole units from 1,000 up, cents below;
  // fmtMoneyExact keeps every decimal at any size.
  assert.match(web.fmtMoney(1234.5, 'CHF'), /^CHF\s1,235$/);
  assert.match(web.fmtMoney(-1234.5, 'CHF'), /^−CHF\s1,235$/, 'a real minus, before the code');
  assert.match(web.fmtMoneyExact(-1234.5, 'CHF'), /^−CHF\s1,234\.50$/);
  assert.match(web.fmtMoney(234.5, 'CHF'), /^CHF\s234\.50$/);
  assert.equal(web.fmtMoney(-12.3, 'EUR'), '−€12.30');
  assert.equal(web.fmtMoney(1234.567, 'USD'), '$1,235');
  assert.equal(web.fmtMoneyExact(1234.567, 'USD'), '$1,234.57');
  assert.equal(web.fmtMoney(999.99, 'USD'), '$999.99');
  assert.equal(web.fmtMoney(999.996, 'USD'), '$1,000', 'rounds to a thousand, so whole');
  assert.equal(web.fmtMoney(-2500.4, 'CAD'), '−C$2,500');
  assert.match(web.fmtMoney(123.456, 'KWD', 3), /123\.456$/, 'three decimals below a thousand');
  assert.match(web.fmtMoney(1234.567, 'KWD', 3), /1,235$/);
  assert.equal(web.fmtMoney(1234.5, 'USD', 0), '$1,235');
  assert.equal(web.fmtMoney(99, 'CAD'), 'C$99.00', 'the house style for CAD stays');
  assert.equal(web.fmtMoney(undefined), '—', 'no figure is not "$NaN"');
  assert.equal(web.fmtMoney(-0.001, 'USD'), '$0.00', 'no minus on a figure that rounds to nothing');
  assert.match(web.fmtCompact(12000, 'CHF'), /^CHF\s12k$/);
  assert.equal(web.fmtCompact(1500000, 'JPY'), '¥1.5M');
  assert.equal(web.currencySymbol('GBP'), '£');
});

// ======================================================================
// FX: one table by date
// ======================================================================
test('rates are kept by date and any pair is read through the dollar', async () => {
  FX.storeRates('2026-11-10', { CAD: 1.36, JPY: 150 }, 'test');
  FX.storeRates('2026-11-13', { CAD: 1.40, JPY: 154 }, 'test');
  const r = FX.rateOn('CAD', 'JPY', TODAY);
  assert.ok(Math.abs(r.rate - 154 / 1.40) < 1e-9);
  assert.equal(r.date, '2026-11-13', 'the newest published on or before the day');
  assert.ok(Math.abs(FX.rateOn('USD', 'CAD', '2026-11-11').rate - 1.36) < 1e-9, 'a past day reads the rate of its time');
  assert.ok(Math.abs(FX.rateOn('USD', 'CAD', '2026-01-01').rate - 1.36) < 1e-9, 'before the first rate: the earliest kept');
  assert.equal(FX.rateOn('USD', 'XAU'), null, 'no rate is no rate');
  assert.equal((await FX.getUsdCad()).rate, 1.40, 'the status line reads the same table');

  const res = await get('/api/fx?to=CAD');
  assert.equal(res.status, 200);
  assert.equal(res.body.to, 'CAD');
  assert.ok(Math.abs(res.body.rates.USD - 1.40) < 1e-9);
  assert.deepEqual(Object.keys(res.body.rates), ['USD'], 'only the currencies held');
  assert.equal((await get('/api/fx?to=cad')).status, 400);
});

// ======================================================================
// Categories: one endpoint
// ======================================================================
let COFFEE;
let PETSHOP;
let PETS;
let VET;
let ESPRESSO;

test('the categories endpoint serves the built-in set and the bank sub-categories in use', async () => {
  COFFEE = tx(CHQ, '2026-11-02', 'Corner Cafe', 6.5, 'FOOD_AND_DRINK', { detail: 'FOOD_AND_DRINK_COFFEE' });
  PETSHOP = tx(CHQ, '2026-11-03', 'Pet Supplies Plus', 80, 'GENERAL_MERCHANDISE', { detail: 'GENERAL_MERCHANDISE_PET_SUPPLIES' });
  applyAllRules();
  const r = await get('/api/categories');
  assert.equal(r.status, 200);
  const food = r.body.categories.find((c) => c.key === 'FOOD_AND_DRINK');
  assert.equal(food.label, 'Food & drink');
  assert.equal(food.source, 'builtin');
  assert.deepEqual(food.subcategories.map((s) => [s.key, s.label, s.source]), [['FOOD_AND_DRINK_COFFEE', 'Coffee', 'bank']]);
  assert.ok(r.body.categories.some((c) => c.key === 'TRANSFER_IN' && c.label === 'Transfers in'));
  assert.equal(A.categoryLabel('FOOD_AND_DRINK'), 'Food & drink', 'the server reads the same labels');
  assert.deepEqual(categoryOptions(), C.topLevelKeys(), 'the recategorise list is the same list');
});

test('user categories: create, refuse duplicates and bad parents', async () => {
  const a = await post('/api/categories', { label: 'Pets' });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  PETS = a.body.category.key;
  assert.equal(a.body.category.source, 'user');
  assert.ok(a.body.categories.some((c) => c.key === PETS && c.label === 'Pets' && c.parent === null));

  const b = await post('/api/categories', { label: 'Vet', parent: PETS });
  assert.equal(b.status, 200);
  VET = b.body.category.key;
  const c = await post('/api/categories', { label: 'Espresso', parent: 'FOOD_AND_DRINK' });
  assert.equal(c.status, 200);
  ESPRESSO = c.body.category.key;
  const food = c.body.categories.find((x) => x.key === 'FOOD_AND_DRINK');
  assert.deepEqual(food.subcategories.map((s) => [s.label, s.source]), [['Coffee', 'bank'], ['Espresso', 'user']]);

  for (const [body, why] of [
    [{ label: 'pets' }, 'same name, any case'],
    [{ label: 'Coffee', parent: 'FOOD_AND_DRINK' }, 'same name as a bank sub-category'],
    [{ label: 'Food & drink' }, 'same name as a built-in'],
    [{ label: 'Toys', parent: 'NOPE' }, 'no such parent'],
    [{ label: 'Shots', parent: VET }, 'two levels deep'],
    [{ label: '' }, 'no name'],
    [{ label: 42 }, 'not text'],
    [{ label: 'x'.repeat(41) }, 'too long'],
    [{ label: 'Toys', colour: 'red' }, 'unknown field'],
  ]) assert.equal((await post('/api/categories', body)).status, 400, why);
});

test('user categories rename; built-in ones cannot be renamed or deleted', async () => {
  const r = await patch(`/api/categories/${PETS}`, { label: 'Pet care' });
  assert.equal(r.status, 200);
  assert.equal(r.body.category.key, PETS, 'the key stays');
  assert.equal(C.categoryLabel(PETS), 'Pet care');
  assert.equal((await patch(`/api/categories/${PETS}`, { label: 'Pet care', parent: null })).status, 400, 'unknown field');
  assert.equal((await patch('/api/categories/FOOD_AND_DRINK', { label: 'Eating' })).status, 400);
  assert.equal((await del('/api/categories/FOOD_AND_DRINK')).status, 400);
  assert.equal((await del('/api/categories/FOOD_AND_DRINK_COFFEE')).status, 400, 'a bank sub-category is built in too');
  assert.equal((await del('/api/categories/USER_NOTHING')).status, 404);
});

test('a transaction can use a user sub-category, and still counts toward its parent', async () => {
  const r = await post(`/api/transactions/${COFFEE}/category`, { category: ESPRESSO, scope: 'transaction' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const row = db.prepare('SELECT category, subcategory, category_detail FROM transactions WHERE id = ?').get(COFFEE);
  assert.deepEqual(row, { category: 'FOOD_AND_DRINK', subcategory: ESPRESSO, category_detail: 'FOOD_AND_DRINK_COFFEE' },
    'filed under the parent, the sub alongside, the bank detail untouched');
  applyAllRules();
  assert.equal(db.prepare('SELECT subcategory FROM transactions WHERE id = ?').get(COFFEE).subcategory, ESPRESSO, 'survives a re-run');

  const bySub = await get(`/api/transactions?category=${ESPRESSO}`);
  assert.deepEqual(bySub.body.rows.map((t) => t.id), [COFFEE]);
  const byParent = await get('/api/transactions?category=FOOD_AND_DRINK');
  assert.ok(byParent.body.rows.some((t) => t.id === COFFEE));
  const food = spendingMonth('2026-11').byCategory.find((c) => c.category === 'FOOD_AND_DRINK' && c.currency === 'CAD');
  assert.ok(Math.abs(food.total - 6.5) < 1e-9, 'the spending total for the parent includes it');

  // A user top-level category, by merchant rule; and a split part filed under a user sub-category.
  assert.equal((await post(`/api/transactions/${PETSHOP}/category`, { category: PETS, scope: 'merchant' })).status, 200);
  assert.deepEqual(db.prepare('SELECT category, subcategory FROM transactions WHERE id = ?').get(PETSHOP), { category: PETS, subcategory: null });
  const split = splitTransaction(PETSHOP, { parts: [{ amount: 50, category: VET }, { amount: 30, category: PETS }] });
  assert.deepEqual(split.parts.map((p) => [p.category, p.subcategory]), [[PETS, VET], [PETS, null]]);
});

test('deleting a user category files what was under it one level up', async () => {
  // A sub-category: its rows and rules go to the parent.
  const a = await del(`/api/categories/${ESPRESSO}`);
  assert.equal(a.status, 200);
  assert.deepEqual(a.body.deleted, [ESPRESSO]);
  assert.deepEqual(db.prepare('SELECT category, subcategory FROM transactions WHERE id = ?').get(COFFEE), { category: 'FOOD_AND_DRINK', subcategory: null });
  assert.equal(db.prepare(`SELECT category FROM category_rules WHERE match_type = 'transaction' AND pattern = ?`).get(COFFEE).category, 'FOOD_AND_DRINK');

  // A top-level one takes its sub-categories with it; the merchant rule had
  // nothing else to do and goes, so the bank's category is back; parts filed
  // by hand go to Other.
  db.prepare(`INSERT INTO budgets (category, currency, amount) VALUES (?, 'CAD', 100)`).run(PETS);
  const b = await del(`/api/categories/${PETS}`);
  assert.equal(b.status, 200);
  assert.deepEqual(b.body.deleted.sort(), [PETS, VET].sort());
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM user_categories').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM category_rules WHERE category = ?').get(PETS).n, 0);
  assert.equal(db.prepare('SELECT category FROM transactions WHERE id = ?').get(PETSHOP).category, 'GENERAL_MERCHANDISE');
  const parts = db.prepare('SELECT category, subcategory FROM transactions WHERE split_of = ? ORDER BY id').all(PETSHOP);
  assert.deepEqual(parts, [{ category: 'OTHER', subcategory: null }, { category: 'OTHER', subcategory: null }]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM budgets WHERE category = ?').get(PETS).n, 0);
  assert.ok(!(await get('/api/categories')).body.categories.some((c) => c.key === PETS));
});
