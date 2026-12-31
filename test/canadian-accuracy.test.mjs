import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-ca-acc-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.FINSTORE_HOSTED = '1';
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const db = (await import('../server/db.js')).default;
const { yahooSymbolsFor, ensurePrices, loadPriceSeries, priceOn } = await import('../server/prices.js');
const { defaultFor, listSecurities, validateSeedsFile, seedSecuritiesMaster } = await import('../server/securities.js');
const { portfolioAnalysis } = await import('../server/portfolio.js');
const { allocation } = await import('../server/performance.js');
const { roleFor } = await import('../server/classify.js');
const { useClientForTests } = await import('../server/plaid.js');
const { syncAll, backfillBalanceHistory } = await import('../server/sync.js');
const { taxSummary } = await import('../server/tax.js');
const { storeRates } = await import('../server/fx.js');
const { registeredStatus, saveConfig: saveRegConfig } = await import('../server/registered.js');
const { cashForecast, trimForecast } = await import('../server/forecast.js');
const { importCsv } = await import('../server/importcsv.js');
const { today } = await import('../server/analytics.js');

const item = (plaidId, name, token = null) => Number(db.prepare(`
  INSERT INTO items (plaid_item_id, access_token, institution_name, institution_id, is_demo)
  VALUES (?, ?, ?, ?, 0)`).run(plaidId, token, name, plaidId).lastInsertRowid);

const acct = (itemId, plaidAcctId, name, { type = 'investment', subtype = 'brokerage', currency = 'CAD', balance = 0, closed = null, include = 1 } = {}) => Number(db.prepare(`
  INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current, closed_at, include_in_net_worth)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(itemId, plaidAcctId, name, type, subtype, currency, balance, closed, include).lastInsertRowid);

test('prices: bare CAD symbols map to Canadian exchanges and CUR:CAD anchors at $1', async () => {
  assert.deepEqual(yahooSymbolsFor('VEQT', 'CAD'), ['VEQT.TO', 'VEQT.NE', 'VEQT.V']);
  assert.deepEqual(yahooSymbolsFor('TD', 'CAD'), ['TD.TO', 'TD.NE', 'TD.V']);
  assert.deepEqual(yahooSymbolsFor('VEQT.TO', 'CAD'), ['VEQT.TO']);
  assert.deepEqual(yahooSymbolsFor('VTI', 'USD'), ['VTI']);

  const it = item('ca_cash_item', 'CA Broker');
  const a = acct(it, 'ca_cash_acct', 'TFSA', { subtype: 'tfsa', currency: 'CAD', balance: 500 });
  db.prepare(`INSERT OR REPLACE INTO securities (id, ticker, name, type, close_price, currency) VALUES ('CUR:CAD', 'CUR:CAD', 'CAD Cash', NULL, 1, 'CAD')`).run();
  db.prepare(`INSERT OR REPLACE INTO holdings (account_id, security_id, quantity, value, currency) VALUES (?, 'CUR:CAD', 500, 500, 'CAD')`).run(a);
  const notes = await ensurePrices('2026-01-01');
  assert.equal(notes.find((n) => n.id === 'CUR:CAD')?.source, 'cash');
  assert.equal(priceOn(loadPriceSeries().get('CUR:CAD'), '2026-06-01'), 1);
  db.prepare('DELETE FROM items WHERE id = ?').run(it);
});

test('securities: ETF metadata loads from securities.json, respects currency scoping, and rejects bad config', () => {
  assert.equal(defaultFor({ ticker: 'VFV.TO', currency: 'CAD', type: 'etf' }).look_through, 'sp500');
  assert.equal(defaultFor({ ticker: 'HXS.TO', currency: 'CAD', type: 'etf' }).look_through, 'sp500');
  assert.equal(defaultFor({ ticker: 'XIC', currency: 'CAD', type: 'etf' }).region, 'ca');
  assert.equal(defaultFor({ ticker: 'VDY.TO', currency: 'CAD', type: 'etf' }).region, 'ca');
  assert.equal(defaultFor({ ticker: 'ZAG.TO', currency: 'CAD', type: 'etf' }).asset_class, 'bond');
  assert.equal(defaultFor({ ticker: 'ZEQT', currency: 'CAD', type: 'etf' }).look_through, 'ca_asset_allocation');
  assert.equal(defaultFor({ ticker: 'VCNS.TO', currency: 'CAD', type: 'etf' }).weights.bonds, 0.6);
  assert.equal(defaultFor({ ticker: 'SGOV', currency: 'USD', type: 'etf' }).asset_class, 'cash');
  assert.equal(defaultFor({ ticker: 'CBIL.TO', currency: 'CAD', type: 'etf' }).asset_class, 'cash');
  assert.equal(defaultFor({ ticker: 'CASH.TO', currency: 'CAD', type: 'etf' }).asset_class, 'cash');
  assert.equal(defaultFor({ ticker: 'CASH', currency: 'CAD', type: 'etf' }).asset_class, 'cash');
  // US CASH (Pathward Financial) and PSA (Public Storage) stay single-company US stocks.
  assert.equal(defaultFor({ ticker: 'CASH', currency: 'USD', type: 'equity' }).asset_class, 'stock');
  assert.equal(defaultFor({ ticker: 'PSA', currency: 'USD', type: 'equity' }).asset_class, 'stock');

  // Currency-scoped seeds are not pre-seeded unconditionally into securities_master.
  seedSecuritiesMaster();
  assert.equal(db.prepare(`SELECT 1 FROM securities_master WHERE key = 'CASH'`).get(), undefined);

  // Strict load-time validation names the file and offending key.
  const base = { lookThrough: { sp500: { label: 'S&P 500', shares: 'track the S&P 500' } }, funds: {} };
  assert.throws(() => validateSeedsFile({ ...base, funds: { BAD: { asset_class: 'nope' } } }, 'test.json'), /test\.json.*funds\.BAD\.asset_class/);
  assert.throws(() => validateSeedsFile({ ...base, funds: { BAD: { asset_class: 'equity_fund', look_through: 'missing' } } }, 'test.json'), /test\.json.*funds\.BAD\.look_through/);
  assert.throws(() => validateSeedsFile({ ...base, funds: { BAD: { asset_class: 'equity_fund', expense_ratio: 10 } } }, 'test.json'), /test\.json.*funds\.BAD\.expense_ratio/);
  assert.throws(() => validateSeedsFile({ ...base, funds: { BAD: { asset_class: 'blended', weights: { bonds: 0.5 } } } }, 'test.json'), /test\.json.*funds\.BAD\.weights/);
  assert.throws(() => validateSeedsFile({ ...base, funds: { BAD: { asset_class: 'cash', currencies: ['us'] } } }, 'test.json'), /test\.json.*funds\.BAD\.currencies/);
});

test('closed investment accounts are excluded from portfolio, allocation, and listSecurities', () => {
  const it = item('closed_inv_item', 'Old Broker');
  const openA = acct(it, 'open_a', 'Open TFSA', { subtype: 'tfsa', currency: 'CAD', balance: 10000 });
  const closedA = acct(it, 'closed_a', 'Closed TFSA', { subtype: 'tfsa', currency: 'CAD', balance: 0, closed: '2026-05-01' });
  db.prepare(`INSERT OR REPLACE INTO securities (id, ticker, name, type, close_price, currency) VALUES ('sec_veqt_c', 'VEQT.TO', 'Vanguard All-Equity', 'etf', 40, 'CAD')`).run();
  db.prepare(`INSERT OR REPLACE INTO securities (id, ticker, name, type, close_price, currency) VALUES ('sec_only_closed', 'ZZZ.TO', 'Closed Only ETF', 'etf', 20, 'CAD')`).run();
  db.prepare(`INSERT INTO holdings (account_id, security_id, quantity, value, currency) VALUES (?, 'sec_veqt_c', 250, 10000, 'CAD')`).run(openA);
  db.prepare(`INSERT INTO holdings (account_id, security_id, quantity, value, currency) VALUES (?, 'sec_veqt_c', 250, 10000, 'CAD')`).run(closedA);
  db.prepare(`INSERT INTO holdings (account_id, security_id, quantity, value, currency) VALUES (?, 'sec_only_closed', 100, 2000, 'CAD')`).run(closedA);

  assert.equal(portfolioAnalysis({ currency: 'CAD' }).total, 10000);
  assert.equal(allocation({ currency: 'CAD' }).total, 10000);
  assert.equal(listSecurities().securities.some((s) => s.key === 'ZZZ'), false);
  db.prepare('DELETE FROM items WHERE id = ?').run(it);
});

test('classify: Canadian GIC and registered depository accounts are savings, not spending', () => {
  assert.equal(roleFor({ type: 'depository', subtype: 'gic' }), 'savings');
  assert.equal(roleFor({ type: 'depository', subtype: 'tfsa' }), 'savings');
  assert.equal(roleFor({ type: 'depository', subtype: 'rrsp' }), 'savings');
  assert.equal(roleFor({ type: 'depository', subtype: 'fhsa' }), 'savings');
  assert.equal(roleFor({ type: 'depository', subtype: 'checking' }), 'spending');
});

test('sync: gates investment calls by itemGet products, inherits CAD currency, and writes pages atomically', async () => {
  const calls = [];
  let failPage2 = false;
  useClientForTests({
    async institutionsGetById() { return { data: { institution: {} } }; },
    async accountsGet({ access_token }) {
      if (access_token === 'tok-ca-bank') {
        return {
          data: {
            accounts: [{
              account_id: 'ca_chk', name: 'RBC Chequing', official_name: null, mask: '4321',
              type: 'depository', subtype: 'checking',
              balances: { current: 2500, available: 2500, limit: null, iso_currency_code: 'CAD' },
            }],
          },
        };
      }
      return {
        data: {
          accounts: [{
            account_id: 'ca_inv_ungranted', name: 'Broker TFSA', official_name: null, mask: '9999',
            type: 'investment', subtype: 'tfsa',
            balances: { current: 5000, available: null, limit: null, iso_currency_code: 'CAD' },
          }],
        },
      };
    },
    async itemGet({ access_token }) {
      calls.push(`itemGet:${access_token}`);
      return { data: { item: { products: ['transactions'], billed_products: ['transactions'] } } };
    },
    async transactionsSync({ access_token, cursor }) {
      if (access_token === 'tok-ca-bank' && failPage2) {
        if (!cursor) {
          return {
            data: {
              added: [{ transaction_id: 'tx_p1', account_id: 'ca_chk', date: '2026-06-01', name: 'Tim Hortons', amount: 5.5, iso_currency_code: null, pending: false }],
              modified: [], removed: [], next_cursor: 'page2', has_more: true,
            },
          };
        }
        throw Object.assign(new Error('mutation'), { isAxiosError: true, response: { status: 400, data: { error_code: 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION' } } });
      }
      if (access_token === 'tok-ca-bank') {
        return {
          data: {
            added: [{ transaction_id: 'tx_ca_null_cur', account_id: 'ca_chk', date: '2026-06-02', name: 'No Frills', amount: 42, iso_currency_code: null, pending: false }],
            modified: [], removed: [], next_cursor: 'c1', has_more: false,
          },
        };
      }
      return { data: { added: [], modified: [], removed: [], next_cursor: 'c2', has_more: false } };
    },
    async investmentsHoldingsGet() { calls.push('holdings'); return { data: { holdings: [], securities: [] } }; },
    async investmentsTransactionsGet() { calls.push('invTx'); return { data: { investment_transactions: [], securities: [], total_investment_transactions: 0 } }; },
  });

  const bankIt = item('pl_ca_bank', 'RBC', 'tok-ca-bank');
  const invIt = item('pl_ca_inv', 'Ungranted Broker', 'tok-ca-inv');

  // 1. Atomic multi-page failure leaves zero partial rows written.
  failPage2 = true;
  await syncAll({ only: [bankIt] });
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM transactions WHERE id = 'tx_p1'`).get().n, 0);

  // 2. Normal sync inherits account currency (CAD) and never calls investment endpoints on checking bank or ungranted item.
  failPage2 = false;
  await syncAll({ only: [bankIt, invIt] });
  assert.equal(db.prepare(`SELECT currency FROM transactions WHERE id = 'tx_ca_null_cur'`).get().currency, 'CAD');
  assert.equal(calls.includes('holdings'), false);
  assert.equal(calls.includes('invTx'), false);
  db.prepare('DELETE FROM items WHERE id IN (?, ?)').run(bankIt, invIt);
});

test('backfillBalanceHistory anchors on observed snapshots and replaces stale reconstructed days', () => {
  const it = item('bf_item', 'TD');
  const a = acct(it, 'bf_acct', 'TD Chequing', { type: 'depository', subtype: 'checking', currency: 'CAD', balance: 1000 });
  db.prepare(`INSERT INTO balance_snapshots (account_id, date, balance, source) VALUES (?, '2026-06-10', 1000, 'observed')`).run(a);
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, pending) VALUES ('bf_t1', ?, '2026-06-10', 'Coffee', 'Coffee', 10, 'CAD', 0)`).run(a);
  backfillBalanceHistory({ accountIds: [a] });
  assert.equal(db.prepare(`SELECT balance FROM balance_snapshots WHERE account_id = ? AND date = '2026-06-09'`).get(a)?.balance, undefined);

  // Later historical transaction arrives on 2026-06-08 and another on 2026-06-10 (e.g. pending→posted)
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, pending) VALUES ('bf_t2', ?, '2026-06-10', 'Groceries', 'Groceries', 90, 'CAD', 0)`).run(a);
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, pending) VALUES ('bf_t3', ?, '2026-06-08', 'Rent', 'Rent', 500, 'CAD', 0)`).run(a);
  backfillBalanceHistory({ accountIds: [a] });
  // Closing on 2026-06-09 should be 1000 + 10 + 90 = 1100 (anchored on observed 2026-06-10)
  assert.equal(db.prepare(`SELECT balance FROM balance_snapshots WHERE account_id = ? AND date = '2026-06-09'`).get(a).balance, 1100);
  db.prepare('DELETE FROM items WHERE id = ?').run(it);
});

test('tax: price=0 falls back to amount, .TO pools merge, interlisted superficial loss fires, T1135 does not double-convert CAD', () => {
  const it = item('tax_ca_item', 'CA Brokers');
  const b1 = acct(it, 'b1', 'Broker 1 Non-Reg', { subtype: 'brokerage', currency: 'CAD', balance: 80000 });
  const b2 = acct(it, 'b2', 'Broker 2 Non-Reg', { subtype: 'brokerage', currency: 'CAD', balance: 5000 });
  const tfsa = acct(it, 'b3', 'Broker 2 TFSA', { subtype: 'tfsa', currency: 'USD', balance: 2000 });
  const excl = acct(it, 'b4', 'Parent Card', { type: 'credit', subtype: 'credit card', currency: 'CAD', balance: 100, include: 0 });

  storeRates('2026-12-31', { CAD: 1.4 });
  db.prepare(`INSERT OR REPLACE INTO securities (id, ticker, name, type, close_price, currency) VALUES
    ('s_veqt_to', 'VEQT.TO', 'Vanguard All-Equity', 'etf', 40, 'CAD'),
    ('s_veqt_bare', 'VEQT', 'Vanguard All-Equity', 'etf', 40, 'CAD'),
    ('s_shop_to', 'SHOP.TO', 'Shopify CAD', 'equity', 100, 'CAD'),
    ('s_shop_us', 'SHOP', 'Shopify USD', 'equity', 70, 'USD'),
    ('s_vti_cad', 'VTI', 'Vanguard Total US', 'etf', 300, 'USD')`).run();

  // VEQT.TO bought at Broker 1 (price=0, amount=1000 for 10 shares -> $100/sh)
  // VEQT (bare) bought at Broker 2 (10 shares at $120 -> $1200; pooled ACB = $110/sh)
  // Sold 10 VEQT.TO at $130 -> proceeds $1300, ACB $1100, gain $200.
  db.prepare(`INSERT INTO investment_transactions (id, account_id, security_id, date, type, subtype, quantity, price, amount, fees, name, currency) VALUES
    ('t_v1', ?, 's_veqt_to', '2026-01-10', 'buy', 'buy', 10, 0, 1000, 0, 'Buy VEQT.TO', 'CAD'),
    ('t_v2', ?, 's_veqt_bare', '2026-02-10', 'buy', 'buy', 10, 120, 1200, 0, 'Buy VEQT', 'CAD'),
    ('t_v3', ?, 's_veqt_to', '2026-05-10', 'sell', 'sell', -10, 130, -1300, 0, 'Sell VEQT.TO', 'CAD'),
    ('t_s1', ?, 's_shop_to', '2026-03-01', 'buy', 'buy', 10, 150, 1500, 0, 'Buy SHOP.TO', 'CAD'),
    ('t_s2', ?, 's_shop_to', '2026-06-01', 'sell', 'sell', -10, 100, -1000, 0, 'Sell SHOP.TO', 'CAD'),
    ('t_s3', ?, 's_shop_us', '2026-06-15', 'buy', 'buy', 10, 70, 700, 0, 'Buy SHOP US in TFSA', 'USD')`).run(b1, b2, b1, b1, b1, tfsa);
  db.prepare(`INSERT INTO holdings (account_id, security_id, quantity, value, currency) VALUES
    (?, 's_veqt_bare', 10, 1300, 'CAD'),
    (?, 's_shop_us', 10, 700, 'USD'),
    (?, 's_vti_cad', 200, 80000, 'CAD')`).run(b2, tfsa, b1);

  // Excluded account has a medical charge — must not appear in tax medical deductions.
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, category_detail, pending, excluded)
    VALUES ('t_excl_med', ?, '2026-04-01', 'Excluded Dentist', 'Excluded Dentist', 999, 'CAD', 'MEDICAL', 'MEDICAL_DENTAL_CARE', 0, 0)`).run(excl);

  const summary = taxSummary({ country: 'CA', year: 2026, asOf: '2026-12-31' });
  const veqt = summary.gains.securities.find((s) => s.key === 'VEQT.TO' && s.currency === 'CAD');
  assert.ok(veqt, 'VEQT.TO and bare VEQT merge into one CAD ACB pool');
  assert.equal(veqt.sells[0].cost, 1100);
  assert.equal(veqt.sells[0].gain, 200);

  const shop = summary.gains.securities.find((s) => s.key === 'SHOP.TO' && s.currency === 'CAD');
  assert.ok(shop, 'SHOP.TO sale recorded');
  assert.equal(shop.sells[0].flag?.kind, 'superficial', 'interlisted SHOP.TO loss + SHOP USD repurchase triggers superficial loss');

  // T1135: 80,000 CAD of VTI reported in CAD must stay 80,000 CAD (NOT 80,000 * 1.4 = 112,000 CAD).
  assert.equal(summary.foreign.cad, 80000);
  assert.equal(summary.foreign.likely, false);

  // Medical deduction excludes include_in_net_worth = 0 account.
  const med = summary.deductions.find((d) => d.key === 'medical');
  assert.equal((med?.items || []).some((i) => i.payee === 'Excluded Dentist'), false);

  // Prior year (2024) must not pull 2026 balance_current into peak balances.
  const prior = taxSummary({ country: 'CA', year: 2024, asOf: '2026-12-31' });
  assert.equal(prior.foreign.usd, 80000 / 1.4 ? Math.round((80000 / 1.4) * 100) / 100 : prior.foreign.usd);
  db.prepare('DELETE FROM items WHERE id = ?').run(it);
});

test('registered: earlier-year RRSP NOA does not falsely mark window-year contributions as prior-year', () => {
  const it = item('reg_rrsp_item', 'Questrade');
  const rrsp = acct(it, 'reg_rrsp', 'Questrade RRSP', { subtype: 'rrsp', currency: 'CAD', balance: 15000 });
  db.prepare(`INSERT INTO investment_transactions (id, account_id, security_id, date, type, subtype, quantity, price, amount, fees, name, currency)
    VALUES ('rrsp_june_25', ?, NULL, '2025-06-15', 'cash', 'contribution', -5000, 1, -5000, 0, 'RRSP contribution', 'CAD')`).run(rrsp);
  saveRegConfig({ year: 2026, startingRoom: { rrsp: { amount: 20000, asOf: '2025-04-01' } } });
  const st = registeredStatus({ asOf: '2026-06-01' });
  const bucket = st.buckets.find((b) => b.key === 'rrsp');
  assert.equal(bucket.contributed, 5000);
  assert.equal(bucket.priorYearTotal, 0);
  assert.equal(bucket.caveats.some((c) => /first 60 days/.test(c)), false);
  db.prepare('DELETE FROM items WHERE id = ?').run(it);
});

test('forecast: a bill landing on asOf stays in series and trimForecast low', () => {
  const it = item('fc_item', 'RBC');
  const chk = acct(it, 'fc_chk', 'RBC Chequing', { type: 'depository', subtype: 'checking', currency: 'CAD', balance: 1000 });
  db.prepare(`INSERT INTO balance_snapshots (account_id, date, balance, source) VALUES (?, '2026-06-15', 1000, 'observed')`).run(chk);
  db.prepare(`INSERT INTO bills (merchant_key, name, scope, direction, currency, amount, cadence, status, anchor_date, account_id)
    VALUES ('rent', 'Rent', 'cash', 'out', 'CAD', 800, 'monthly', 'manual', '2026-06-15', ?)`).run(chk);
  const f = cashForecast({ currency: 'CAD', days: 30, asOf: '2026-06-15' });
  const atToday = f.series.find((p) => p.date === '2026-06-15');
  assert.equal(atToday.projected, 200);
  assert.equal(trimForecast(f, 14).low.balance, 200);
  db.prepare('DELETE FROM bills WHERE merchant_key = \'rent\'').run();
  db.prepare('DELETE FROM items WHERE id = ?').run(it);
});

test('importcsv: preserves outbound share transfer sign and keeps dual-currency tickers separate', () => {
  const it = item('csv_ca_item', 'Wealthsimple');
  const a = acct(it, 'csv_ca_acct', 'WS Non-Reg', { subtype: 'brokerage', currency: 'CAD', balance: 0 });
  const activityCsv = [
    'transaction date,activity type,symbol,quantity,unit price,net cash amount,description',
    '2026-05-01,TRFOUT,VEQT.TO,-50,40,0,Transfer out VEQT',
  ].join('\n');
  const r = importCsv({ text: activityCsv, accountId: a, dryRun: false });
  assert.equal(r.inserted, 1);
  const row = db.prepare(`SELECT quantity, type FROM investment_transactions WHERE account_id = ?`).get(a);
  assert.equal(row.type, 'transfer');
  assert.equal(row.quantity, -50);

  // Holdings CSV on a manual account with interlisted TD in CAD and TD in USD must NOT collide or sum 1:1.
  const manIt = Number(db.prepare(`INSERT INTO items (plaid_item_id, institution_name, institution_id, is_demo, is_manual) VALUES ('man_csv_test', 'Manual', 'manual', 0, 1)`).run().lastInsertRowid);
  const ma = acct(manIt, 'man_csv_acct', 'Manual Brokerage', { subtype: 'brokerage', currency: 'CAD', balance: 0 });
  const holdingsCsv = [
    'Symbol,Description,Quantity,Price,Market Value,Currency',
    'TD,TD Bank CAD,10,80,800,CAD',
    'TD,TD Bank USD,10,60,600,USD',
  ].join('\n');
  const hr = importCsv({ text: holdingsCsv, accountId: ma, mode: 'holdings', date: today(), dryRun: false });
  assert.ok(hr.importId);
  const hs = db.prepare('SELECT security_id, value, currency FROM holdings WHERE account_id = ? ORDER BY currency').all(ma);
  assert.equal(hs.length, 2);
  assert.equal(hs[0].currency, 'CAD');
  assert.equal(hs[0].value, 800);
  assert.equal(hs[1].currency, 'USD');
  assert.equal(hs[1].value, 600);
  db.prepare('DELETE FROM items WHERE id IN (?, ?)').run(it, manIt);
});
