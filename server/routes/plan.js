import express from 'express';
import db from '../db.js';
import { wrap } from '../http.js';
import { primaryCurrency } from '../analytics.js';
import { detectStreams } from '../recurring.js';
import { cashForecast, safeToSpend, trimForecast, cashBuffer, setCashBuffer } from '../forecast.js';
import { listBills, createManualBill, updateManualBill, deleteBill, decideStream, parseId, billCadences } from '../bills.js';
import { badRequest } from '../errors.js';
import { budgetStatus, setBudget, suggestions as budgetSuggestions } from '../budgets.js';
import { goalsWithStatus, createGoal, updateGoal, deleteGoal, goalSuggestions, KINDS as GOAL_KINDS } from '../goals.js';
import { contributionStatus, saveConfig as saveRetirementConfig } from '../retirement.js';
import { registeredStatus, saveConfig as saveRegisteredConfig } from '../registered.js';
import { debtPlan, setTerms, suggestedExtra } from '../debt.js';
import { moneyFlow } from '../flow.js';

// The forward-looking half: repeating charges, the cash forecast, budgets,
// goals, contribution room, the payoff plan and the month as a flow.

const router = express.Router();

// ---------- recurring / subscriptions ----------
// Backed by the cadence detector in recurring.js: charges are grouped by
// merchant and accepted only when the GAPS between them look like a schedule,
// which finds quarterly and annual charges a fixed 6-month window never could.
// scope=cash asks the other question — what leaves the chequing account —
// where a card autopay is the event rather than the purchases behind it.
// all=1 also returns streams the person said don't repeat (flagged rejected),
// so the page can offer to undo that.
router.get('/api/recurring', wrap(async (req, res) => {
  const scope = req.query.scope === 'cash' ? 'cash' : 'spend';
  res.json(detectStreams({ scope, includeRejected: req.query.all === '1' }));
}));

// ---------- bills the person has ruled on (bills.js) ----------
router.get('/api/bills', wrap(async (req, res) => {
  res.json({ bills: listBills(), cadences: billCadences() });
}));

// "This repeats" / "this doesn't": { key, scope: 'spend' | 'cash', repeats: boolean }.
router.post('/api/recurring/decision', wrap(async (req, res) => {
  res.json({ bill: decideStream(req.body) });
}));

// A bill added by hand: { name, amount, cadence, nextDate, direction?, currency?,
// endDate?, accountId?, category?, note? }. Unknown fields are refused.
// `warning` is set when the bill doubles a stream FinStore already detects
// (bills.js duplicateOf): saved, counted once, and said.
router.post('/api/bills', wrap(async (req, res) => {
  const bill = createManualBill(req.body);
  res.json({ bill, warning: bill.warning });
}));

router.patch('/api/bills/:id', wrap(async (req, res) => {
  const bill = updateManualBill(parseId(req.params.id), req.body);
  res.json({ bill, warning: bill.warning });
}));

// Undo a ruling (the detector decides again) or delete a bill added by hand.
router.delete('/api/bills/:id', wrap(async (req, res) => {
  res.json(deleteBill(parseId(req.params.id)));
}));

// ---------- cash-flow forecast ----------
// safeToSpend is null whenever there is no figure to show — no spending account,
// or no pay stream to count to — and safeToSpendHidden then says why (Home
// renders null as a dash).
router.get('/api/forecast', wrap(async (req, res) => {
  const currency = req.query.currency || primaryCurrency();
  // 1 to 180 days; anything else (negative, zero, not a number) is the default.
  const asked = Math.floor(Number(req.query.days));
  const days = Number.isFinite(asked) && asked >= 1 ? Math.min(asked, 180) : 60;
  // Safe to spend looks 45 days ahead; one forecast long enough for both,
  // cut to each one's horizon, so the figure is the one safeToSpend gives
  // anywhere else.
  const f = cashForecast({ currency, days: Math.max(days, 45) });
  const s = f.available ? safeToSpend({ currency, asOf: f.asOf, forecast: trimForecast(f, 45) }) : null;
  const shownF = trimForecast(f, days);
  const shown = s && s.available && s.amount != null;
  res.json({
    ...shownF,
    safeToSpend: shown ? s : null,
    safeToSpendHidden: s && s.available && !shown ? { reason: s.reason, cash: s.cash, buffer: s.buffer } : null,
    cashBuffer: cashBuffer(),
  });
}));

// The cash buffer safe-to-spend keeps back: { amount: number from 0 to
// 10,000,000, or null for the default }.
router.put('/api/forecast/buffer', wrap(async (req, res) => {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('Expected a JSON object.');
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== 'amount') throw badRequest('Send { amount } and nothing else.');
  res.json({ cashBuffer: setCashBuffer(body.amount) });
}));

// ---------- budgets ----------
router.get('/api/budgets', wrap(async (req, res) => {
  const currency = req.query.currency || primaryCurrency();
  const month = req.query.month || undefined;
  res.json({ ...budgetStatus({ currency, month }), suggestions: budgetSuggestions(currency) });
}));

router.put('/api/budgets', wrap(async (req, res) => {
  const { category, currency = primaryCurrency(), amount } = req.body || {};
  if (!category) return res.status(400).json({ error: 'category is required' });
  setBudget(category, currency, amount == null || amount === '' ? null : Number(amount));
  res.json(budgetStatus({ currency, month: req.query.month || undefined }));
}));

// One click to go from nothing to a full set of budgets built from the user's
// own history — the alternative is an empty page asking for 8 numbers nobody
// knows off-hand. Existing budgets are left alone.
router.post('/api/budgets/apply-suggestions', wrap(async (req, res) => {
  const currency = req.body?.currency || primaryCurrency();
  const only = Array.isArray(req.body?.categories) ? new Set(req.body.categories) : null;
  const existing = new Set(budgetStatus({ currency }).categories.filter((c) => c.budget != null).map((c) => c.category));
  let applied = 0;
  for (const s of budgetSuggestions(currency)) {
    if (existing.has(s.category)) continue;
    if (only && !only.has(s.category)) continue;
    setBudget(s.category, currency, s.suggested);
    applied++;
  }
  res.json({ applied, ...budgetStatus({ currency }) });
}));

// ---------- goals ----------
router.get('/api/goals', wrap(async (req, res) => {
  const currency = req.query.currency || primaryCurrency();
  res.json({
    goals: goalsWithStatus(),
    suggestions: goalSuggestions(currency),
    kinds: Object.entries(GOAL_KINDS).map(([key, v]) => ({ key, ...v })),
    accounts: db.prepare(`
      SELECT a.id, a.name, a.type, a.subtype, a.currency, a.balance_current, i.institution_name
      FROM accounts a JOIN items i ON i.id = a.item_id ORDER BY i.institution_name, a.name`).all(),
  });
}));

router.post('/api/goals', wrap(async (req, res) => res.json(createGoal(req.body || {}))));

router.patch('/api/goals/:id', wrap(async (req, res) => res.json(updateGoal(Number(req.params.id), req.body || {}))));

router.delete('/api/goals/:id', wrap(async (req, res) => {
  deleteGoal(Number(req.params.id));
  res.json({ ok: true });
}));

// ---------- contribution room ----------
router.get('/api/retirement', wrap(async (req, res) => res.json(contributionStatus())));

router.post('/api/retirement', wrap(async (req, res) => {
  saveRetirementConfig(req.body || {});
  res.json(contributionStatus());
}));

// ---------- debt ----------
router.get('/api/debt', wrap(async (req, res) => {
  const currency = req.query.currency || primaryCurrency();
  const extra = Math.max(0, Math.min(Number(req.query.extra) || 0, 1e7));
  const plan = debtPlan({ currency, extra });
  res.json({ ...plan, suggestedExtra: suggestedExtra(currency) });
}));

// A rate lives on the account, not on the plan — it's a fact about the debt that
// the forecast, the insights and anything later can all read.
router.patch('/api/debt/:id/terms', wrap(async (req, res) => {
  res.json({ accounts: setTerms(Number(req.params.id), req.body ?? {}) });
}));

// ---------- where the month went ----------
router.get('/api/flow', wrap(async (req, res) => {
  res.json(moneyFlow({
    currency: req.query.currency || primaryCurrency(),
    ...(req.query.month ? { month: req.query.month } : {}),
  }));
}));

// ---------- Canadian registered accounts ----------
router.get('/api/registered', wrap(async (req, res) => res.json(registeredStatus())));

router.post('/api/registered', wrap(async (req, res) => {
  saveRegisteredConfig(req.body || {});
  res.json(registeredStatus());
}));

export default router;
