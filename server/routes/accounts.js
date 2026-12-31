import express from 'express';
import db from '../db.js';
import { wrap } from '../http.js';
import { today, isDebtType } from '../analytics.js';
import { badRequest, notFound } from '../errors.js';
import { ROLES } from '../ledger.js';
import { periodGain } from '../performance.js';
import { externalFlows, ensureInvestmentFlows } from '../flows.js';
import { rebuildSeries } from '../manual.js';

// One account's own page (Wealth → Net worth → a row): its balance history,
// what happened in it lately — transactions, or holdings for an investment
// account — and its settings. Alias, role and "counted in net worth" are
// changed through PATCH /api/accounts/:id (routes/ledger.js); closing is here.

const router = express.Router();

const RECENT = 30;

// Ids are positive integers written plainly. "12abc", "1e3", "-4" and "0x10"
// are refused rather than coerced into some other account.
function accountId(raw) {
  const s = String(raw ?? '');
  if (!/^[1-9]\d{0,15}$/.test(s) || !Number.isSafeInteger(Number(s))) throw badRequest('An account id is a positive whole number.');
  return Number(s);
}

const isBankFed = (a) => !a.is_manual && !a.is_demo;

export function accountDetail(id) {
  const a = db.prepare(`
    SELECT a.id, a.name, a.official_name, a.alias, a.mask, a.type, a.subtype, a.currency,
           a.balance_current, a.balance_available, a.credit_limit, a.updated_at,
           a.role, a.role_source, a.include_in_net_worth, a.closed_at, a.manual_kind, a.manual_note,
           a.apr, a.minimum_payment,
           i.id AS item_id, i.institution_name, i.logo, i.primary_color, i.status, i.last_sync, i.is_manual, i.is_demo
    FROM accounts a JOIN items i ON i.id = a.item_id WHERE a.id = ?`).get(id);
  if (!a) throw notFound('No such account.');

  const investment = a.type === 'investment';
  const debt = isDebtType(a.type);
  const history = db.prepare(`SELECT date, balance AS value, source FROM balance_snapshots
    WHERE account_id = ? ORDER BY date`).all(id);

  let holdings = null;
  let activity = null;
  let gain = null;
  let transactions = null;
  let transactionCount = 0;

  if (investment) {
    holdings = db.prepare(`
      SELECT h.security_id, h.quantity, h.value, h.cost_basis, h.currency, h.unvested_quantity, h.unvested_value,
             s.ticker, s.name AS security_name, s.type AS security_type
      FROM holdings h JOIN securities s ON s.id = h.security_id
      WHERE h.account_id = ? ORDER BY h.value DESC`).all(id);
    ensureInvestmentFlows(); // a row a script or an import just wrote
    activity = db.prepare(`
      SELECT it.id, it.date, it.type, it.subtype, it.flow, it.quantity, it.price, it.amount, it.currency,
             it.name, s.ticker
      FROM investment_transactions it LEFT JOIN securities s ON s.id = it.security_id
      WHERE it.account_id = ? ORDER BY it.date DESC, it.id DESC LIMIT ${RECENT}`).all(id);
    // The same one definition of gain as the Investments headline, over this
    // account's whole tracked history.
    gain = periodGain({ currency: a.currency, period: 'all', accountIds: [id] });
    gain.netFlows = externalFlows(id).length;
  } else {
    transactionCount = db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE account_id = ? AND split_of IS NULL').get(id).n;
    transactions = db.prepare(`
      SELECT id, date, COALESCE(display_name, merchant, name) AS label, name, amount, currency,
             category, subcategory, kind, pending, excluded, note
      FROM transactions WHERE account_id = ? AND split_of IS NULL
      ORDER BY date DESC, id DESC LIMIT ${RECENT}`).all(id);
  }

  // Closing by hand is for an account no bank reports on: a sync reopens a
  // linked account the bank still returns, and closes one it stops returning.
  const fed = isBankFed(a);
  const empty = Math.abs(a.balance_current || 0) < 0.005;
  const canClose = !fed && (a.closed_at != null || empty);

  return {
    account: {
      id: a.id,
      name: a.name,
      officialName: a.official_name,
      alias: a.alias,
      label: a.alias || a.name,
      mask: a.mask,
      type: a.type,
      subtype: a.subtype,
      currency: a.currency,
      balance: a.balance_current,
      available: a.balance_available,
      creditLimit: a.credit_limit,
      // Debts are stored as what is owed; the page shows them negative.
      debt,
      institution: a.institution_name,
      logo: a.logo,
      primaryColor: a.primary_color,
      status: a.status,
      lastSync: a.last_sync,
      manual: !!a.is_manual,
      manualKind: a.manual_kind,
      note: a.manual_note,
      apr: a.apr,
      minimumPayment: a.minimum_payment,
      role: a.role,
      roleSource: a.role_source || 'auto',
      includeInNetWorth: a.include_in_net_worth !== 0,
      closedAt: a.closed_at,
    },
    kind: investment ? 'investment' : debt ? 'debt' : a.type === 'depository' ? 'cash' : 'asset',
    history,
    holdings,
    activity,
    gain,
    transactions,
    transactionCount,
    settings: {
      roles: ROLES,
      canClose,
      closeNote: fed
        ? 'Closing follows the bank: an account it stops returning is closed on the next sync.'
        : !canClose ? 'Bring the balance to zero first; a closed account holds nothing.' : null,
    },
  };
}

router.get('/api/accounts/:id/detail', wrap(async (req, res) => {
  res.json(accountDetail(accountId(req.params.id)));
}));

// { closed: true | false }. Closed means the account holds nothing from that
// day: its history stays, and it stops counting everywhere a balance is read.
//
// The closing is recorded as a 0 on the closing day, which the series read as
// the account leaving (analytics.js `departs`: a 0 with source 'closed', or a
// 0 on or after closed_at). A hand-valued account brought to zero today
// already has that 0: your own valuation, which is kept as it is rather than
// replaced, so reopening (or Undo) gives back exactly what you entered. Only
// when today has no valuation does the close write its own 'closed' row, and
// reopening deletes that row and nothing else.
router.patch('/api/accounts/:id/closed', wrap(async (req, res) => {
  const id = accountId(req.params.id);
  const { closed } = req.body || {};
  if (typeof closed !== 'boolean') throw badRequest('closed must be true or false.');
  const a = db.prepare(`SELECT a.id, a.balance_current, a.closed_at, i.is_manual, i.is_demo
    FROM accounts a JOIN items i ON i.id = a.item_id WHERE a.id = ?`).get(id);
  if (!a) throw notFound('No such account.');
  if (isBankFed(a)) throw badRequest('This account is linked to a bank, which decides when it is closed.');
  if (closed && a.closed_at == null) {
    if (Math.abs(a.balance_current || 0) >= 0.005) throw badRequest('This account still has a balance. Bring it to zero first, or leave it out of net worth instead.');
    const day = today();
    db.transaction(() => {
      db.prepare('UPDATE accounts SET closed_at = ?, balance_available = NULL WHERE id = ?').run(day, id);
      db.prepare(`INSERT INTO balance_snapshots (account_id, date, balance, source) VALUES (?, ?, 0, 'closed')
        ON CONFLICT(account_id, date) DO UPDATE SET balance = 0, source = 'closed', is_valuation = 0
        WHERE balance_snapshots.is_valuation = 0`).run(id, day);
    })();
  } else if (!closed && a.closed_at != null) {
    db.transaction(() => {
      db.prepare(`DELETE FROM balance_snapshots WHERE account_id = ? AND date = ? AND source = 'closed'`).run(id, a.closed_at);
      db.prepare('UPDATE accounts SET closed_at = NULL WHERE id = ?').run(id);
      // A day the close took over from the line between valuations is
      // drawn again.
      if (a.is_manual) rebuildSeries(id);
    })();
  }
  res.json(accountDetail(id));
}));

export default router;
