// Phase 3B: year-keyed limits, workplace plan sources in dollars, and
// institution quirks as data.
//
// A fixed clock (Wednesday 10 February 2027, Toronto): a year whose limits are
// not all published yet, which is the case the old code got wrong by reporting
// 2026 room forever. Invented figures and names only (Jane Doe, ACME).
//
//   npm test

import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import Database from 'better-sqlite3';

process.env.TZ = 'America/Toronto';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-p3limits-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

mock.timers.enable({ apis: ['Date'], now: new Date('2027-02-10T17:00:00Z') });

const { default: db, MIGRATIONS } = await import('../server/db.js');
const A = await import('../server/analytics.js');
const L = await import('../server/limits.js');
const R = await import('../server/retirement.js');
const Reg = await import('../server/registered.js');
const Q = await import('../server/quirks.js');
const M = await import('../server/manual.js');
const { generateInsights } = await import('../server/insights.js');
const { taxSummary } = await import('../server/tax.js');
const limitsRoutes = (await import('../server/routes/limits.js')).default;
const plan = (await import('../server/routes/plan.js')).default;

assert.equal(A.today(), '2027-02-10');

// ---------- the routes, on a local port ----------
const app = express();
app.use(express.json());
app.use(limitsRoutes);
app.use(plan);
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
const item = (name, institutionId = null) => db.prepare(`INSERT INTO items (plaid_item_id, access_token, institution_name, institution_id, is_demo, status)
  VALUES (?, 'tok', ?, ?, 0, 'ok')`).run(`it${++items}`, name, institutionId).lastInsertRowid;
const account = (itemId, name, subtype, currency = 'USD', balance = 50000) => Number(db.prepare(`
  INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current)
  VALUES (?, ?, ?, 'investment', ?, ?, ?)`).run(itemId, `pa_${name}`, name, subtype, currency, balance).lastInsertRowid);
let n = 0;
const row = (acct, date, type, subtype, amount, name) => db.prepare(`
  INSERT INTO investment_transactions (id, account_id, date, type, subtype, quantity, price, amount, fees, name, currency)
  VALUES (?, ?, ?, ?, ?, 0, 1, ?, 0, ?, 'USD')`).run(`p3-${n++}`, acct, date, type, subtype, amount, name);
const contribution = (acct, date, amt) => row(acct, date, 'cash', 'contribution', -amt, 'Plan Contribution');
const conversion = (acct, date, amt) => {
  row(acct, date, 'transfer', 'transfer', -amt, 'Source to Source/Fund to Fund Transfer In');
  row(acct, date, 'transfer', 'transfer', amt, 'Source to Source/Fund to Fund Transfer Out');
};

// ======================================================================
// Year-keyed reference data
// ======================================================================

test('every year file loads, names its own year, and carries every limit', () => {
  const years = L.knownYears().filter((y) => L.yearFile(y));
  for (const y of [2025, 2026, 2027]) assert.ok(years.includes(y), `${y} has a file`);
  for (const y of years) {
    const f = L.yearFile(y);
    assert.equal(f.year, y);
    assert.equal(typeof f.published, 'boolean');
    for (const c of L.COUNTRIES) {
      for (const [key, meta] of Object.entries(L.LIMIT_META[c])) {
        if (meta.from && y < meta.from) continue;
        assert.ok(key in f[c].limits, `${y} ${c}.${key} is present, as a figure or as null`);
      }
    }
  }
});

test('2025 and 2026 are published, with the IRS and CRA figures', () => {
  for (const y of [2025, 2026]) {
    const st = L.limitsStatus(y);
    assert.equal(st.published, true, `${y} is published`);
    assert.deepEqual(st.missing, [], `${y} has every contribution figure`);
  }
  const us = (y, k) => L.limitValue('US', y, k);
  const ca = (y, k) => L.limitValue('CA', y, k);
  assert.deepEqual([us(2025, 'electiveDeferral'), us(2025, 'total415c'), us(2025, 'ira'), us(2025, 'hsaSelf')], [23500, 70000, 7000, 4300]);
  assert.deepEqual([us(2026, 'electiveDeferral'), us(2026, 'total415c'), us(2026, 'ira'), us(2026, 'hsaSelf')], [24500, 72000, 7500, 4400]);
  assert.deepEqual([ca(2025, 'tfsaAnnual'), ca(2025, 'rrspDollarLimit'), ca(2025, 'fhsaAnnual')], [7000, 32490, 8000]);
  assert.deepEqual([ca(2026, 'tfsaAnnual'), ca(2026, 'rrspDollarLimit'), ca(2026, 'fhsaAnnual')], [7000, 33810, 8000]);
  // Years before the files begin still answer where a running total needs them.
  assert.equal(ca(2015, 'tfsaAnnual'), 10000);
});

test('the tax figures moved to the year files without changing a value', () => {
  const s = taxSummary({ country: 'US', year: 2026, asOf: '2026-11-16' });
  const fig = (k) => s.figures.find((f) => f.key === k);
  assert.equal(fig('standardSingle').published, 16100);
  assert.equal(fig('saltCap').published, 40400);
  assert.equal(s.verified, true);
  const ca = taxSummary({ country: 'CA', year: 2025, asOf: '2026-11-16' });
  assert.equal(ca.figures.find((f) => f.key === 'medicalFixed').published, 2834);
  assert.equal(ca.figures.find((f) => f.key === 'donationLowRate').published, null, 'unsure stays null');
});

test('a fixed clock in 2027: the year follows the calendar, says it is unpublished, and takes your figure', async () => {
  assert.equal(R.getConfig().year, 2027);
  assert.equal(Reg.getConfig().year, 2027);

  const got = await call('GET', '/api/limits');
  assert.equal(got.status, 200);
  assert.equal(got.body.year, 2027);
  assert.equal(got.body.published, false);
  for (const k of ['US.electiveDeferral', 'US.total415c', 'US.ira', 'CA.tfsaAnnual']) assert.ok(got.body.missing.includes(k), `${k} is missing`);
  assert.ok(!got.body.missing.includes('CA.rrspDollarLimit'), 'the RRSP dollar limit is published a year ahead');
  assert.ok(got.body.taxMissing.includes('US.standardSingle'));

  const hsa = item('ACME Benefits');
  const acct = account(hsa, 'Jane Doe HSA', 'hsa');
  contribution(acct, '2027-01-15', 300);
  try {
    let st = R.contributionStatus();
    assert.equal(st.year, 2027);
    assert.equal(st.limitsPublished, false);
    assert.ok(st.limitsMissing.includes('US.hsaSelf'));
    let b = st.buckets.find((x) => x.key === 'hsa_self');
    assert.equal(b.limit, null, 'no 2026 figure carried into 2027');
    assert.equal(b.over, false);

    const put = await call('PUT', '/api/limits', { country: 'US', year: 2027, key: 'hsaSelf', value: 4500 });
    assert.equal(put.status, 200);
    const f = put.body.figures.US.find((x) => x.key === 'hsaSelf');
    assert.deepEqual([f.published, f.yours, f.value, f.basis], [null, 4500, 4500, 'yours']);
    assert.equal(put.body.published, false, 'your figure does not make the year published');
    assert.ok(put.body.missing.includes('US.hsaSelf') && !put.body.unfilled.includes('US.hsaSelf'));

    st = R.contributionStatus();
    b = st.buckets.find((x) => x.key === 'hsa_self');
    assert.equal(b.limit, 4500);
    assert.equal(b.remaining, 4200);

    // A tax figure goes through the same endpoint, kept where tax.js reads it.
    const tax = await call('PUT', '/api/limits', { country: 'US', year: 2027, key: 'standardSingle', value: 16500 });
    assert.equal(tax.body.tax.US.find((x) => x.key === 'standardSingle').value, 16500);

    const bad = await call('PUT', '/api/limits', { country: 'US', year: 2027, key: 'hsaSelf', value: -1 });
    assert.equal(bad.status, 400);
  } finally {
    L.saveLimitFigure({ country: 'US', year: 2027, key: 'hsaSelf', value: null });
    db.prepare('DELETE FROM accounts WHERE id = ?').run(acct);
  }
  assert.equal(R.contributionStatus().limits.hsa_self, null, 'clearing goes back to unpublished');
});

test('registered: 2027 is not silently 2026 — a missing TFSA year is named, and filled once entered', () => {
  const tfsa = M.createManual({ name: 'ACME TFSA', kind: 'investment', subtype: 'tfsa', currency: 'CAD', value: 1000 });
  try {
    let st = Reg.registeredStatus();
    assert.equal(st.year, 2027);
    assert.equal(st.limitsPublished, false);
    assert.equal(st.limitsVerified, false);
    assert.equal(st.limitsVerifiedThrough, 2026);
    assert.ok(st.limitsMissing.includes('CA.tfsaAnnual'));
    assert.equal(st.tfsaAnnualLimit, null);
    assert.equal(st.rrspDollarMax, 35390);
    let b = st.buckets.find((x) => x.key === 'tfsa');
    assert.deepEqual(b.missingYears, [2027]);
    assert.equal(b.limit, 109000, '2009 to 2026 added up; 2027 is not invented');
    assert.equal(b.annualLimit, null);
    assert.ok(b.caveats.some((c) => /2027/.test(c) && /isn't in FinStore yet/.test(c)), 'the missing year is said out loud');
    assert.ok(b.caveats.some((c) => /last checked for 2026/.test(c)));

    L.saveLimitFigure({ country: 'CA', year: 2027, key: 'tfsaAnnual', value: 7000 });
    st = Reg.registeredStatus();
    b = st.buckets.find((x) => x.key === 'tfsa');
    assert.deepEqual(b.missingYears, []);
    assert.equal(b.limit, 116000);
    assert.equal(b.annualLimit, 7000);
    assert.equal(st.tfsaAnnualLimit, 7000);

    // A room figure from an earlier year carries forward with the entered amount.
    Reg.saveConfig({ startingRoom: { tfsa: { amount: 10000, asOf: '2026-01-01' } } });
    b = Reg.registeredStatus().buckets.find((x) => x.key === 'tfsa');
    assert.deepEqual(b.accruedYears, [2027]);
    assert.equal(b.accrued, 7000);
    L.saveLimitFigure({ country: 'CA', year: 2027, key: 'tfsaAnnual', value: null });
    b = Reg.registeredStatus().buckets.find((x) => x.key === 'tfsa');
    assert.equal(b.accrued, 0);
    assert.deepEqual(b.missingYears, [2027]);
  } finally {
    Reg.saveConfig({ startingRoom: { tfsa: null } });
    L.saveLimitFigure({ country: 'CA', year: 2027, key: 'tfsaAnnual', value: null });
    db.prepare('DELETE FROM accounts WHERE id = ?').run(tfsa.id);
  }
});

// ======================================================================
// Workplace plan sources, in dollars
// ======================================================================

// 2026, by the as-of date, so the published 2026 limits apply: $24,500 elective, $72,000 total.
const AS_OF = '2026-11-16';
const WP_ITEM = item('ACME Retirement Services', 'ins_test_acme');
const WP = account(WP_ITEM, 'Jane Doe 401(k)', '401k');
// The feed: deferral and match together in each row, plus after-tax money
// converted to Roth. 24,000 + 12,000 = 36,000 in "Plan Contribution" rows.
for (const m of ['01', '03', '05', '07', '09', '11']) contribution(WP, `2026-${m}-05`, 6000);
contribution(WP, '2026-06-20', 2000); conversion(WP, '2026-06-20', 2000);

const workplace = () => R.contributionStatus({ asOf: AS_OF }).buckets.find((b) => b.key === 'workplace');
const insightIds = () => generateInsights({ asOf: AS_OF }).insights.map((i) => i.id);
const clearSources = () => R.saveWorkplaceSources({ accountId: WP, year: 2026, sources: { pretax: null, roth: null, after_tax: null, match: null } });

test.after(clearSources);

test('no false over-limit finding: without sources the feed figure is a question, not an over-contribution', () => {
  const b = workplace();
  assert.equal(b.total, 36000, 'deferral and match together, after-tax set aside');
  assert.ok(b.total > b.limit);
  assert.equal(b.over, false);
  assert.equal(b.mayBeOver, true);
  assert.equal(b.totalOver, false);
  const ids = insightIds();
  assert.ok(!ids.includes('contrib-over-workplace-2026'), 'no over-the-limit insight from mixed rows');
  assert.ok(!ids.includes('contrib-total-over-2026'));
});

test('no false over-limit finding: after-tax and match push the total past the elective limit but under 415(c)', async () => {
  const put = await call('PUT', '/api/workplace-plan', { accountId: WP, year: 2026, sources: { pretax: 20000, roth: 4500, after_tax: 30000, match: 12000 } });
  assert.equal(put.status, 200);
  assert.deepEqual(put.body.accounts.find((a) => a.accountId === WP).sources, { pretax: 20000, roth: 4500, after_tax: 30000, match: 12000 });
  try {
    const b = workplace();
    assert.equal(b.total, 24500, 'pre-tax and Roth only');
    assert.equal(b.allIn, 66500);
    assert.ok(b.allIn > b.limit, 'everything in is past the elective limit');
    assert.equal(b.over, false);
    assert.equal(b.mayBeOver, false);
    assert.equal(b.totalOver, false, 'and under the 415(c) total');
    assert.equal(b.sourcesKnown, true);
    assert.equal(b.employerMatch, 12000);
    const ids = insightIds();
    assert.ok(!ids.includes('contrib-over-workplace-2026'));
    assert.ok(!ids.includes('contrib-total-over-2026'));
  } finally {
    clearSources();
  }
});

test('a real over-limit is still found: deferrals past 402(g), and everything past 415(c)', async () => {
  R.saveWorkplaceSources({ accountId: WP, year: 2026, sources: { pretax: 26000, match: 10000 } });
  try {
    const b = workplace();
    assert.equal(b.over, true);
    assert.ok(insightIds().includes('contrib-over-workplace-2026'));
  } finally {
    clearSources();
  }
  const imp = await call('POST', '/api/workplace-plan/import', { rows: [
    { accountId: WP, year: 2026, source: 'pretax', amount: 24500 },
    { accountId: WP, year: 2026, source: 'after_tax', amount: 40000 },
    { accountId: WP, year: 2026, source: 'match', amount: 10000 },
  ] });
  assert.equal(imp.status, 200);
  assert.equal(imp.body.imported, 3);
  try {
    const b = workplace();
    assert.equal(b.over, false, 'deferrals exactly at the limit');
    assert.equal(b.allIn, 74500);
    assert.equal(b.totalOver, true);
    assert.ok(insightIds().includes('contrib-total-over-2026'));
  } finally {
    clearSources();
  }
});

test('sources refuse what is not a workplace plan, and an import is all or nothing', async () => {
  const ira = account(item('ACME Brokerage'), 'Jane Doe IRA', 'ira');
  const r = await call('PUT', '/api/workplace-plan', { accountId: ira, year: 2026, sources: { pretax: 100 } });
  assert.equal(r.status, 400);
  const bad = await call('POST', '/api/workplace-plan/import', { rows: [
    { accountId: WP, year: 2026, source: 'pretax', amount: 1000 },
    { accountId: WP, year: 2026, source: 'bonus', amount: 5 },
  ] });
  assert.equal(bad.status, 400);
  assert.equal(R.workplaceSources(WP, 2026), null, 'nothing from the failed import was kept');
  db.prepare('DELETE FROM accounts WHERE id = ?').run(ira);
});

// ======================================================================
// Institution quirks, as data
// ======================================================================

test('institution quirks: the defaults behave exactly as the old constants did', () => {
  const d = Q.quirksFor(null);
  assert.equal(d.conversionLagDays, 3);
  assert.deepEqual(Q.quirksFor('ins_nobody_listed'), d, 'an institution with no entry gets the defaults');
  // Tax-year labels, as before.
  assert.equal(R.taxYearOf({ date: '2026-01-21', name: 'CASH CONTRIBUTION PRIOR YEAR (Cash)' }), 2025);
  assert.equal(R.taxYearOf({ date: '2026-01-21', name: 'CASH CONTRIBUTION CURRENT YEAR (Cash)' }), 2026);
  assert.equal(R.taxYearOf({ date: '2026-03-01', name: 'IRA contribution for 2025' }), 2025);
  assert.equal(R.taxYearOf({ date: '2026-06-02', name: 'Plan Contribution' }), 2026);
  assert.equal(R.taxYearOf({ date: '2026-02-02', name: 'Prior-tax-year deposit' }), 2025);
  // A conversion booked up to three days after its contribution is credited; four is not.
  const legs = (date, amt) => [
    { date, name: 'Transfer In', amount: -amt },
    { date, name: 'Transfer Out', amount: amt },
  ];
  const contrib = [{ date: '2026-05-01', amount: 500 }];
  assert.deepEqual([...R.convertedByDate(legs('2026-05-04', 500), contrib)], [['2026-05-01', 500]]);
  assert.deepEqual([...R.convertedByDate(legs('2026-05-05', 500), contrib)], []);
});

test('institution quirks: keyed by institution id, read by the code, and only for that institution', () => {
  // ACME's recordkeeper books the conversion five days after the paycheck.
  const late = account(WP_ITEM, 'Jane Doe 401(k) B', '401k');
  const other = account(item('ACME Other Plans', 'ins_test_other'), 'Jane Doe 401(k) C', '401k');
  for (const a of [late, other]) { contribution(a, '2026-08-03', 1000); conversion(a, '2026-08-08', 1000); }
  const conv = (id) => R.contributionStatus({ asOf: AS_OF }).accounts.find((a) => a.accountId === id).afterTaxConverted;
  try {
    assert.equal(conv(late), 0, 'five days is past the default');
    Q.saveQuirks({ institutionId: 'ins_test_acme', quirks: { conversionLagDays: 5 } });
    assert.equal(Q.quirksFor('ins_test_acme').conversionLagDays, 5);
    assert.equal(conv(late), 1000, 'the quirk is read for that institution');
    assert.equal(conv(other), 0, 'and not for another');
    assert.throws(() => Q.saveQuirks({ institutionId: 'ins_test_acme', quirks: { conversionLagDays: -1 } }), (e) => e.status === 400);
  } finally {
    Q.saveQuirks({ institutionId: 'ins_test_acme', quirks: { conversionLagDays: null } });
    db.prepare('DELETE FROM accounts WHERE id IN (?, ?)').run(late, other);
  }
  assert.deepEqual(Q.quirksFor('ins_test_acme'), Q.quirksFor(null));
});

test('payee words: a lender named only in the payee counts once the person names it', () => {
  const bank = Number(db.prepare(`INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current)
    VALUES (?, 'pa_chq', 'Jane Doe Chequing', 'depository', 'checking', 'CAD', 1000)`).run(item('ACME Bank')).lastInsertRowid);
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, pending, kind)
    VALUES ('p3-loan', ?, '2026-04-01', 'ACME LOANS PAYMENT', 'ACME LOANS', 200, 'CAD', 'LOAN_PAYMENTS', 0, 'spend')`).run(bank);
  const loan = () => taxSummary({ country: 'CA', year: 2026, asOf: AS_OF }).deductions.find((d) => d.key === 'studentLoan');
  try {
    assert.equal(loan(), undefined, 'no servicer names ship with the code');
    Q.saveQuirks({ payees: { studentLoan: ['acme loans'] } });
    assert.ok(loan(), 'named by the person, it is found');
    assert.deepEqual(Q.payeeHints('studentLoan'), ['acme loans']);
  } finally {
    Q.saveQuirks({ payees: { studentLoan: [] } });
    db.prepare("DELETE FROM transactions WHERE id = 'p3-loan'").run();
    db.prepare('DELETE FROM accounts WHERE id = ?').run(bank);
  }
});

// ======================================================================
// The migration
// ======================================================================

test('the workplace-sources migration moves old retirement settings onto per-year figures, and the match percentage onto the profile, once', () => {
  const migration = MIGRATIONS.find((m) => m.toString().includes('workplace_sources'));
  assert.ok(migration, 'the migration is registered');
  const conn = new Database(':memory:');
  conn.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
  conn.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('retirement_config', JSON.stringify({
    year: 2026, hsaFamily: true, matchPct: 50,
    limits: { workplace: 24500, workplace_total: 72000, ira: 8000, hsa_self: 4400, hsa_family: 8750 },
    adjustments: { 7: 1000 },
  }));
  migration(conn);
  migration(conn);
  const read = (k) => JSON.parse(conn.prepare('SELECT value FROM settings WHERE key = ?').get(k).value);
  assert.deepEqual(read('limit_figures'), { US: { 2026: { ira: 8000 } } }, 'only the limit someone changed is kept, as their figure');
  assert.deepEqual(read('retirement_config'), { v: 2, hsaFamily: true, adjustments: { 2026: { 7: 1000 } } }, 'the year follows the calendar again');
  // The flat match percentage is not lost: it is the profile's match formula
  // now, uncapped because the old setting never said how much pay it matched,
  // and the profile still counts as not set (the person hasn't been asked).
  assert.deepEqual(read('profile'), {
    fromMigration: true,
    workplacePlan: { afterTax: false, match: { type: 'formula', percent: 50, upToPercentOfPay: null } },
  });
  assert.ok(conn.prepare("SELECT name FROM sqlite_master WHERE name = 'workplace_sources'").get());
  conn.close();

  // A profile that already has a match keeps it: it is newer than the setting.
  const c2 = new Database(':memory:');
  c2.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
  const mine = { countries: ['US'], workplacePlan: { afterTax: true, match: { type: 'dollars', annual: 3000 } } };
  c2.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('profile', JSON.stringify(mine));
  c2.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('retirement_config', JSON.stringify({ year: 2026, matchPct: 50 }));
  migration(c2);
  assert.deepEqual(JSON.parse(c2.prepare("SELECT value FROM settings WHERE key = 'profile'").get().value), mine);
  c2.close();
});
