// Minimal SQLite ledger fixture builders for unit & integration tests.

let seq = 0;
const nextId = (prefix) => `${prefix}-${++seq}`;

export function createItem(db, {
  plaidItemId = nextId('item'),
  accessToken = 'test-token',
  institutionName = 'Test Bank',
  isDemo = 0,
  status = 'ok',
  isManual = 0,
  lastSync = "datetime('now')",
} = {}) {
  const syncExpr = lastSync === "datetime('now')" ? "datetime('now')" : '?';
  const params = lastSync === "datetime('now')"
    ? [plaidItemId, accessToken, institutionName, isDemo, status, isManual]
    : [plaidItemId, accessToken, institutionName, isDemo, status, isManual, lastSync];
  return Number(db.prepare(`
    INSERT INTO items (plaid_item_id, access_token, institution_name, is_demo, status, is_manual, last_sync)
    VALUES (?, ?, ?, ?, ?, ?, ${syncExpr})
  `).run(...params).lastInsertRowid);
}

export function createAccount(db, {
  itemId,
  plaidAccountId = nextId('acct'),
  name = 'Chequing',
  officialName = null,
  mask = '1234',
  type = 'depository',
  subtype = 'checking',
  currency = 'USD',
  balance = 1000,
  available = null,
  limit = null,
  includeInNetWorth = 1,
  closedAt = null,
  apr = null,
  minimumPayment = null,
} = {}) {
  const iid = itemId ?? createItem(db);
  return Number(db.prepare(`
    INSERT INTO accounts (
      item_id, plaid_account_id, name, official_name, mask, type, subtype, currency,
      balance_current, balance_available, credit_limit, include_in_net_worth, closed_at,
      apr, minimum_payment, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
  `).run(
    iid, plaidAccountId, name, officialName ?? name, mask, type, subtype, currency,
    balance, available, limit, includeInNetWorth, closedAt, apr, minimumPayment,
  ).lastInsertRowid);
}

export function addTx(db, {
  id = nextId('tx'),
  accountId,
  date,
  name = 'Store',
  merchant = null,
  merchantKey = null,
  amount,
  currency = 'USD',
  category = 'FOOD_AND_DRINK',
  subcategory = null,
  kind = null,
  kindSource = null,
  categorySource = null,
  pending = 0,
  excluded = 0,
  displayName = null,
} = {}) {
  const m = merchant ?? name;
  const mk = merchantKey ?? m.toLowerCase();
  db.prepare(`
    INSERT INTO transactions (
      id, account_id, date, name, merchant, merchant_key, amount, currency,
      category, category_original, subcategory, kind, kind_source, category_source,
      pending, excluded, display_name
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, accountId, date, name, m, mk, amount, currency,
    category, category, subcategory, kind, kindSource, categorySource,
    pending, excluded, displayName,
  );
  return id;
}

export function addSnap(db, { accountId, date, balance, source = 'sync', isValuation = 0 } = {}) {
  db.prepare(`
    INSERT OR REPLACE INTO balance_snapshots (account_id, date, balance, source, is_valuation)
    VALUES (?, ?, ?, ?, ?)
  `).run(accountId, date, balance, source, isValuation);
}

export function addSecurity(db, {
  securityId = nextId('sec'),
  ticker = 'VTI',
  name = 'Vanguard Total Stock Market ETF',
  type = 'etf',
  currency = 'USD',
  closePrice = 250,
} = {}) {
  db.prepare(`
    INSERT OR REPLACE INTO securities (id, ticker, name, type, currency, close_price)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(securityId, ticker, name, type, currency, closePrice);
  return securityId;
}

export function addHolding(db, {
  accountId,
  securityId,
  quantity,
  price = 100,
  value = quantity * price,
  costBasis = null,
  currency = 'USD',
} = {}) {
  db.prepare(`
    INSERT OR REPLACE INTO holdings (account_id, security_id, quantity, value, cost_basis, currency)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(accountId, securityId, quantity, value, costBasis, currency);
}

export function addInvTx(db, {
  id = nextId('inv'),
  accountId,
  securityId = null,
  date,
  type = 'buy',
  subtype = type,
  quantity = 0,
  price = 0,
  amount = 0,
  fees = 0,
  currency = 'USD',
  name = 'Trade',
} = {}) {
  db.prepare(`
    INSERT INTO investment_transactions (
      id, account_id, security_id, date, type, subtype, quantity, price, amount, fees, currency, name
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, accountId, securityId, date, type, subtype, quantity, price, amount, fees, currency, name);
  return id;
}
