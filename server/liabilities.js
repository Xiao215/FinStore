import db from './db.js';
import { round2, today, daysBetween } from './analytics.js';
import { getProfile } from './profile.js';

// Rates, minimums and due dates from the bank (Plaid's Liabilities product).
//
// Link asks for `liabilities` as an optional product, so a bank that supports
// it sends, per card or loan, the APRs, the minimum, the next due date, the
// last statement and whether a payment is overdue. Until Phase 5 none of it was
// read, and every rate on the Debt tab had to be typed in.
//
// What is kept, and where:
//   liabilities        the bank's figures, one row per account, as sent (kind
//                      credit | student | mortgage). Rewritten every sync.
//   liability_status   per item: ok, unavailable (the bank or the person's
//                      consent doesn't cover it), pending (not ready yet) or
//                      error. "Unavailable" is an answer, not a failure: it
//                      never touches the item's sync status.
//   accounts.apr, minimum_payment, next_due_date
//                      the figures everything else reads, each with a source
//                      column: 'user' when typed (it wins, and survives every
//                      sync) or 'plaid' when filled from the row above. A
//                      value with no source predates this and is the person's.
//
// Clearing a typed value hands the field back to the bank, or leaves it empty
// when the bank has nothing.

const NOT_AVAILABLE = 'Not available for this bank: it doesn’t share rates and due dates through Plaid.';
const UNAVAILABLE_CODES = new Set([
  'PRODUCTS_NOT_SUPPORTED', 'ADDITIONAL_CONSENT_REQUIRED', 'NO_LIABILITY_ACCOUNTS', 'INVALID_PRODUCT',
  'PRODUCT_NOT_ENABLED', 'PRODUCTS_NOT_ENABLED',
]);

// The three account figures the bank can fill, and the source column of each.
export const TERM_FIELDS = {
  apr: { col: 'apr', src: 'apr_source', from: 'apr' },
  minimum_payment: { col: 'minimum_payment', src: 'minimum_source', from: 'minimum' },
  next_due_date: { col: 'next_due_date', src: 'next_due_source', from: 'dueDate' },
};

// ---------- reading what Plaid sent ----------
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const rate = (v) => { const n = num(v); return n != null && n >= 0 && n <= 100 ? n : null; };
const date = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
const text = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : null);
const flag = (v) => (v === true ? 1 : v === false ? 0 : null);

const APR_COLUMN = {
  purchase_apr: 'apr_purchase', cash_apr: 'apr_cash', balance_transfer_apr: 'apr_balance_transfer', special: 'apr_special',
};

/**
 * Plaid's `liabilities` object as rows for the table: `credit`, `student` and
 * `mortgage` arrays, each entry naming its Plaid account. Unknown or malformed
 * fields become null rather than a wrong number. An account number, a
 * reference number and a property address are never kept: nothing here needs
 * them.
 */
export function parseLiabilities(liabilities) {
  const out = [];
  for (const c of liabilities?.credit || []) {
    if (!c?.account_id) continue;
    const aprs = (Array.isArray(c.aprs) ? c.aprs : [])
      .map((r) => ({
        type: text(r?.apr_type), percentage: rate(r?.apr_percentage),
        balance: num(r?.balance_subject_to_apr), interest: num(r?.interest_charge_amount),
      }))
      .filter((r) => r.percentage != null);
    const row = {
      plaid_account_id: c.account_id, kind: 'credit', aprs: aprs.length ? JSON.stringify(aprs) : null,
      apr_purchase: null, apr_cash: null, apr_balance_transfer: null, apr_special: null,
      interest_rate: null, interest_rate_type: null,
      minimum_payment: num(c.minimum_payment_amount),
      next_payment_due_date: date(c.next_payment_due_date),
      last_statement_balance: num(c.last_statement_balance),
      last_statement_issue_date: date(c.last_statement_issue_date),
      last_payment_amount: num(c.last_payment_amount),
      last_payment_date: date(c.last_payment_date),
      is_overdue: flag(c.is_overdue),
      past_due_amount: null, payoff_date: null, maturity_date: null,
      loan_name: null, guarantor: null, loan_term: null, loan_type: null,
    };
    // One column per APR type; a second APR of a type (two promotional
    // rates) stays in the JSON, the first fills the column.
    for (const r of aprs) {
      const col = APR_COLUMN[r.type];
      if (col && row[col] == null) row[col] = r.percentage;
    }
    out.push(row);
  }
  for (const s of liabilities?.student || []) {
    if (!s?.account_id) continue;
    out.push({
      plaid_account_id: s.account_id, kind: 'student', aprs: null,
      apr_purchase: null, apr_cash: null, apr_balance_transfer: null, apr_special: null,
      interest_rate: rate(s.interest_rate_percentage), interest_rate_type: null,
      minimum_payment: num(s.minimum_payment_amount),
      next_payment_due_date: date(s.next_payment_due_date),
      last_statement_balance: num(s.last_statement_balance),
      last_statement_issue_date: date(s.last_statement_issue_date),
      last_payment_amount: num(s.last_payment_amount),
      last_payment_date: date(s.last_payment_date),
      is_overdue: flag(s.is_overdue),
      past_due_amount: null,
      payoff_date: date(s.expected_payoff_date),
      maturity_date: null,
      loan_name: text(s.loan_name),
      guarantor: text(s.guarantor),
      loan_term: null, loan_type: null,
    });
  }
  for (const m of liabilities?.mortgage || []) {
    if (!m?.account_id) continue;
    const pastDue = num(m.past_due_amount);
    out.push({
      plaid_account_id: m.account_id, kind: 'mortgage', aprs: null,
      apr_purchase: null, apr_cash: null, apr_balance_transfer: null, apr_special: null,
      interest_rate: rate(m.interest_rate?.percentage), interest_rate_type: text(m.interest_rate?.type),
      minimum_payment: num(m.next_monthly_payment),
      next_payment_due_date: date(m.next_payment_due_date),
      last_statement_balance: null, last_statement_issue_date: null,
      last_payment_amount: num(m.last_payment_amount),
      last_payment_date: date(m.last_payment_date),
      // A mortgage has no overdue flag; an amount past due is the same news.
      is_overdue: pastDue != null ? (pastDue > 0 ? 1 : 0) : null,
      past_due_amount: pastDue,
      payoff_date: null,
      maturity_date: date(m.maturity_date),
      loan_name: null, guarantor: null,
      loan_term: text(m.loan_term),
      loan_type: text(m.loan_type_description),
    });
  }
  return out;
}

// A card's single rate for the payoff plan. Where the bank says how much of
// the balance sits at each rate, the balance-weighted rate is what the card
// actually costs; otherwise the purchase APR, which is what new spending and
// most carried balances pay.
export function cardRate(aprs) {
  const list = (aprs || []).filter((r) => r.percentage != null);
  if (!list.length) return null;
  const weighted = list.filter((r) => (r.balance || 0) > 0);
  const subject = weighted.reduce((s, r) => s + r.balance, 0);
  if (subject > 0) return round2(weighted.reduce((s, r) => s + r.percentage * r.balance, 0) / subject);
  return (list.find((r) => r.type === 'purchase_apr') || list[0]).percentage;
}

/**
 * What a liabilities row says the account's three figures are. A minimum of
 * zero (a card whose last statement was paid in full) is no minimum for the
 * payoff plan: it would leave the balance on the card forever, so the plan's
 * own estimate stands in.
 */
export function bankTerms(row) {
  if (!row) return { apr: null, minimum: null, dueDate: null };
  const aprs = row.aprs ? JSON.parse(row.aprs) : [];
  const apr = row.kind === 'credit' ? cardRate(aprs) : row.interest_rate;
  return {
    apr: apr ?? null,
    minimum: row.minimum_payment > 0 ? round2(row.minimum_payment) : null,
    dueDate: row.next_payment_due_date || null,
  };
}

const rowFor = (accountId) => db.prepare('SELECT * FROM liabilities WHERE account_id = ?').get(accountId);

// Fill the account's figures from the bank, field by field, wherever the
// person hasn't typed their own. A field the bank stopped sending goes back
// to empty, if the bank had filled it.
function applyBank(accountId, only = null) {
  const t = bankTerms(rowFor(accountId));
  for (const [name, f] of Object.entries(TERM_FIELDS)) {
    if (only && only !== name) continue;
    const v = t[f.from];
    db.prepare(`UPDATE accounts SET ${f.col} = ?, ${f.src} = ? WHERE id = ? AND (${f.col} IS NULL OR ${f.src} = 'plaid')`)
      .run(v, v == null ? null : 'plaid', accountId);
  }
}

function recordStatus(itemId, status, detail = null) {
  db.prepare(`INSERT INTO liability_status (item_id, status, detail, checked_at) VALUES (?, ?, ?, datetime('now'))
    ON CONFLICT(item_id) DO UPDATE SET status = excluded.status, detail = excluded.detail, checked_at = excluded.checked_at`)
    .run(itemId, status, detail);
  return { status, detail };
}

const debtIdsOf = (idMap) => [...idMap.values()].filter((a) => a.type === 'credit' || a.type === 'loan').map((a) => a.id);

// Forget what the bank said about these accounts (it can no longer say it),
// and hand back any figure it had filled.
function dropBankData(accountIds) {
  for (const id of accountIds) {
    db.prepare('DELETE FROM liabilities WHERE account_id = ?').run(id);
    applyBank(id);
  }
}

/** Write one /liabilities/get answer for an item. `idMap`: Plaid account id → { id, type }. */
export function storeLiabilities(itemId, idMap, liabilities) {
  const rows = parseLiabilities(liabilities);
  db.transaction(() => {
    const seen = new Set();
    const upsert = db.prepare(`
      INSERT INTO liabilities (account_id, kind, apr_purchase, apr_cash, apr_balance_transfer, apr_special, aprs,
        interest_rate, interest_rate_type, minimum_payment, next_payment_due_date, last_statement_balance,
        last_statement_issue_date, last_payment_amount, last_payment_date, is_overdue, past_due_amount,
        payoff_date, maturity_date, loan_name, guarantor, loan_term, loan_type, fetched_at)
      VALUES (@account_id, @kind, @apr_purchase, @apr_cash, @apr_balance_transfer, @apr_special, @aprs,
        @interest_rate, @interest_rate_type, @minimum_payment, @next_payment_due_date, @last_statement_balance,
        @last_statement_issue_date, @last_payment_amount, @last_payment_date, @is_overdue, @past_due_amount,
        @payoff_date, @maturity_date, @loan_name, @guarantor, @loan_term, @loan_type, datetime('now'))
      ON CONFLICT(account_id) DO UPDATE SET
        kind = excluded.kind, apr_purchase = excluded.apr_purchase, apr_cash = excluded.apr_cash,
        apr_balance_transfer = excluded.apr_balance_transfer, apr_special = excluded.apr_special, aprs = excluded.aprs,
        interest_rate = excluded.interest_rate, interest_rate_type = excluded.interest_rate_type,
        minimum_payment = excluded.minimum_payment, next_payment_due_date = excluded.next_payment_due_date,
        last_statement_balance = excluded.last_statement_balance, last_statement_issue_date = excluded.last_statement_issue_date,
        last_payment_amount = excluded.last_payment_amount, last_payment_date = excluded.last_payment_date,
        is_overdue = excluded.is_overdue, past_due_amount = excluded.past_due_amount, payoff_date = excluded.payoff_date,
        maturity_date = excluded.maturity_date, loan_name = excluded.loan_name, guarantor = excluded.guarantor,
        loan_term = excluded.loan_term, loan_type = excluded.loan_type, fetched_at = excluded.fetched_at`);
    for (const r of rows) {
      const acct = idMap.get(r.plaid_account_id);
      if (!acct) continue;
      const { plaid_account_id: _ignored, ...fields } = r;
      upsert.run({ ...fields, account_id: acct.id });
      seen.add(acct.id);
      applyBank(acct.id);
    }
    // A card or loan the bank no longer reports on.
    dropBankData(debtIdsOf(idMap).filter((id) => !seen.has(id)));
  })();
  return rows.length;
}

/**
 * The sync step (sync.js): ask for liabilities when the item has cards or
 * loans and was granted the product. Never fails the sync. A bank that
 * doesn't offer it, a person who didn't consent, an item linked without it:
 * "not available for this bank", recorded quietly. A product still being
 * prepared, or a passing outage, keeps what was fetched last time.
 */
export async function syncLiabilities(plaid, item, idMap, prefetchedItem = null) {
  if (!debtIdsOf(idMap).length) return null;
  try {
    // /item/get is free; /liabilities/get on an item linked without the
    // product would add it (and bill it), so it is only asked of items that
    // already have it.
    const itemData = prefetchedItem || (await plaid.itemGet({ access_token: item.access_token })).data;
    const it = itemData?.item || {};
    const granted = [...(it.products || []), ...(it.billed_products || [])].includes('liabilities');
    if (!granted) {
      dropBankData(debtIdsOf(idMap));
      return recordStatus(item.id, 'unavailable', NOT_AVAILABLE);
    }
    const { data } = await plaid.liabilitiesGet({ access_token: item.access_token });
    storeLiabilities(item.id, idMap, data?.liabilities);
    return recordStatus(item.id, 'ok');
  } catch (e) {
    const code = e?.response?.data?.error_code || null;
    if (UNAVAILABLE_CODES.has(code)) {
      dropBankData(debtIdsOf(idMap));
      return recordStatus(item.id, 'unavailable', NOT_AVAILABLE);
    }
    if (code === 'PRODUCT_NOT_READY') return recordStatus(item.id, 'pending', 'The bank is still preparing rates and due dates.');
    // Anything else keeps the last good figures. The transactions this sync
    // brought are already written, and a missing rate is no reason to mark the
    // whole connection broken.
    console.error(`[FinStore] liabilities for ${item.institution_name || `item ${item.id}`}:`, e?.response?.data?.error_code || e?.message);
    return recordStatus(item.id, 'error', 'Rates and due dates couldn’t be fetched this time; the last ones are kept.');
  }
}

// ---------- the person's own figures ----------

// A typed due date is a day of the month as much as a date: once it passes,
// the next one is a month on.
export function rollMonthly(d, asOf) {
  if (!d || d >= asOf) return d;
  let [y, m] = d.split('-').map(Number);
  const day = Number(d.slice(8, 10));
  let out = d;
  for (let i = 0; i < 1200 && out < asOf; i++) {
    m += 1;
    if (m > 12) { m = 1; y += 1; }
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
    out = `${y}-${String(m).padStart(2, '0')}-${String(Math.min(day, last)).padStart(2, '0')}`;
  }
  return out;
}

/**
 * Set one figure by hand (`value` already checked), or clear it with null:
 * a cleared figure goes back to the bank's, or to empty.
 */
export function setTerm(accountId, field, value) {
  const f = TERM_FIELDS[field];
  if (value == null) {
    db.prepare(`UPDATE accounts SET ${f.col} = NULL, ${f.src} = NULL WHERE id = ?`).run(accountId);
    applyBank(accountId, field);
  } else {
    db.prepare(`UPDATE accounts SET ${f.col} = ?, ${f.src} = 'user' WHERE id = ?`).run(value, accountId);
  }
}

// Who set a figure: 'plaid', 'user', or null when there is none.
export const sourceOf = (value, source) => (value == null ? null : source === 'plaid' ? 'plaid' : 'user');

/**
 * What the bank says about each of these accounts, for the Debt tab: its
 * figures (whatever the person typed over them), the APRs by type, the last
 * statement and payment, overdue, and payoff or maturity. Accounts of a linked
 * item the bank can't report on carry `available: false` and why.
 */
export function bankDetail(accounts) {
  const out = new Map();
  if (!accounts.length) return out;
  const ids = accounts.map((a) => a.id);
  const rows = new Map(db.prepare(`SELECT * FROM liabilities WHERE account_id IN (${ids.map(() => '?').join(',')})`)
    .all(...ids).map((r) => [r.account_id, r]));
  const statusOf = new Map(db.prepare('SELECT item_id, status, detail, checked_at FROM liability_status').all().map((s) => [s.item_id, s]));
  for (const a of accounts) {
    const r = rows.get(a.id);
    const st = a.item_id != null ? statusOf.get(a.item_id) : null;
    if (!r) {
      // Not reported: the bank can't (false), or it can but sent nothing for
      // this account or hasn't yet (null).
      out.set(a.id, st ? { available: st.status === 'unavailable' ? false : null, status: st.status, detail: st.detail } : null);
      continue;
    }
    const t = bankTerms(r);
    out.set(a.id, {
      available: true,
      status: st?.status || 'ok',
      detail: st && st.status !== 'ok' ? st.detail : null,
      kind: r.kind,
      apr: t.apr,
      minimum: t.minimum,
      dueDate: t.dueDate,
      aprs: r.kind === 'credit'
        ? { purchase: r.apr_purchase, cash: r.apr_cash, balanceTransfer: r.apr_balance_transfer, special: r.apr_special }
        : null,
      lastStatement: r.last_statement_balance != null ? { balance: r.last_statement_balance, date: r.last_statement_issue_date } : null,
      lastPayment: r.last_payment_amount != null ? { amount: r.last_payment_amount, date: r.last_payment_date } : null,
      overdue: r.is_overdue == null ? null : r.is_overdue === 1,
      pastDue: r.past_due_amount,
      payoffDate: r.payoff_date,
      maturityDate: r.maturity_date,
      loanName: r.loan_name,
      fetchedAt: r.fetched_at,
    });
  }
  return out;
}

// ---------- safe to spend (forecast.js) ----------

/**
 * What a credit card needs paid, and by when, from its due date and the
 * bank's statement, instead of a guess from the payment history. Null when
 * there is no due date to go on.
 *
 *   amount   the last statement balance, less any payment made since that
 *            statement; the minimum instead for someone who doesn't pay cards
 *            in full (profile); the card's balance when the bank sent no
 *            statement. Never more than the card's balance.
 *   dueDate  the bank's next due date, or the person's (a month on once it
 *            passes). A bank date already gone with money still owing is due
 *            now; one gone and paid moves on a month and holds the balance.
 */
export function cardDue(card, asOf = today()) {
  const a = db.prepare('SELECT next_due_date, next_due_source, minimum_payment FROM accounts WHERE id = ?').get(card.id);
  if (!a?.next_due_date) return null;
  const r = rowFor(card.id);
  const l = r?.kind === 'credit' ? r : null;
  const balance = Math.max(0, card.balance_current || 0);
  const fromBank = a.next_due_source === 'plaid';
  const paysInFull = getProfile().profile.paysCardsInFull !== false;
  const paidSince = l?.last_payment_date && l.last_statement_issue_date && l.last_payment_date >= l.last_statement_issue_date
    ? (l.last_payment_amount || 0) : 0;

  let owed;
  let basis;
  if (!paysInFull && a.minimum_payment != null) { owed = a.minimum_payment - paidSince; basis = 'minimum'; }
  else if (l?.last_statement_balance != null) { owed = l.last_statement_balance - paidSince; basis = 'statement'; }
  else { owed = balance; basis = 'balance'; }
  owed = round2(Math.max(0, Math.min(owed, balance)));

  let dueDate = fromBank ? a.next_due_date : rollMonthly(a.next_due_date, asOf);
  if (dueDate < asOf) {
    if (owed > 0) dueDate = asOf;
    else {
      dueDate = rollMonthly(dueDate, asOf);
      owed = round2(!paysInFull && a.minimum_payment != null ? Math.min(a.minimum_payment, balance) : balance);
      basis = !paysInFull && a.minimum_payment != null ? 'minimum' : 'balance';
    }
  }
  return { dueDate, amount: owed, basis, source: fromBank ? 'plaid' : 'user' };
}

// ---------- the overdue finding (insights.js) ----------
const fmt = (n, currency) => {
  const sym = currency === 'CAD' ? 'C$' : currency === 'USD' ? '$' : `${currency} `;
  const abs = Math.abs(n);
  const dec = abs < 100 && abs % 1 !== 0 ? 2 : 0;
  return `${sym}${abs.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec })}`;
};
const dfmt = (d) => (d ? new Date(`${d}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '');

// A flag older than this is about a payment that may well have been made
// since; the sync that would say so hasn't run.
const OVERDUE_FRESH_DAYS = 7;

/**
 * A card or loan the bank marks overdue: a "Needs you" finding. The id names
 * the due date it was late for, so dismissing it holds for that payment and a
 * later one is news again.
 */
export function overdueDebts(ctx) {
  const { currency, asOf = today() } = ctx;
  const rows = db.prepare(`
    SELECT a.id, a.name, a.minimum_payment, l.kind, l.past_due_amount, l.next_payment_due_date,
           l.last_statement_issue_date, l.fetched_at
    FROM liabilities l JOIN accounts a ON a.id = l.account_id
    WHERE a.currency = ? AND a.closed_at IS NULL AND a.include_in_net_worth != 0 AND l.is_overdue = 1
    ORDER BY a.id`).all(currency);
  return rows
    .filter((r) => daysBetween(String(r.fetched_at).slice(0, 10), asOf) <= OVERDUE_FRESH_DAYS)
    .map((r) => {
      const due = r.next_payment_due_date;
      const amount = r.past_due_amount > 0 ? round2(r.past_due_amount) : r.minimum_payment != null ? round2(r.minimum_payment) : null;
      const owed = r.past_due_amount > 0
        ? `${fmt(r.past_due_amount, currency)} is past due. `
        : r.minimum_payment != null ? `The minimum is ${fmt(r.minimum_payment, currency)}. ` : '';
      return {
        id: `debt-overdue-${r.id}-${due || r.last_statement_issue_date || 'open'}`,
        kind: 'debt_overdue',
        severity: 'alert',
        title: `${r.name} has a payment overdue`,
        detail: `Your bank marks this ${r.kind === 'credit' ? 'card' : 'loan'} as overdue${due && due <= asOf ? ` (due ${dfmt(due)})` : ''}. ${owed}Paying now stops more late fees from building up.`,
        amount,
        currency,
        link: { page: 'Wealth', params: { tab: 'debt' } },
      };
    });
}
