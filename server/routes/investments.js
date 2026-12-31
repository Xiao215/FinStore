import express from 'express';
import db from '../db.js';
import { wrap } from '../http.js';
import { addDays, daysBetween, primaryCurrency } from '../analytics.js';
import { portfolioAnalysis } from '../portfolio.js';
import { externalFlows } from '../flows.js';
import { bornInWindow as bornIn } from '../accountseries.js';
import { loadMaster, resolveSecurity, ASSET_CLASSES } from '../securities.js';
import { rateOn } from '../fx.js';

const router = express.Router();

// ---------- investments ----------
// Change since N days ago, from snapshot history [{date, value}] ascending.
// Balance changes include contributions — labeled as "change", never "return".
// Net money moved IN from outside the account: contributions, withdrawals,
// shares delivered in kind and money converted or rolled over from another
// account, as flows.js classifies them. Buys, sells, dividends and moves between
// funds inside the account are not money in. Inflow positive.
function netExternalFlow(accountIds, fromDate, toDate) {
  let sum = 0;
  for (const id of accountIds) {
    for (const f of externalFlows(id)) if (f.date > fromDate && f.date <= toDate) sum += f.amount;
  }
  return sum;
}

// Attach a "money in" baseline to each history point: what the account would be
// worth if the market had done nothing. The gap between value and invested IS
// the market gain.
//
// Two regimes, decided by the reconstruction's start-residual: an account born
// inside the transaction window (residual ≈ 0) gets pure cumulative flows from
// zero — INCLUDING the first day, since brokerages post a first buy a day before
// its funding contribution (trade vs posting date), and first-value-plus-flows
// would double-count that money. An account predating its window (401k) starts
// at its first known value: that capital is real, just older than the feed.
const bornInWindow = (accountIds) => accountIds.length > 0 && accountIds.every(bornIn);

function withInvestedBaseline(history, accountIds) {
  if (!history.length || !accountIds.length) return history;
  const fromZero = bornInWindow(accountIds);
  const byDate = new Map();
  for (const id of accountIds) {
    for (const f of externalFlows(id)) {
      if (fromZero ? f.date < history[0].date : f.date <= history[0].date) continue;
      byDate.set(f.date, (byDate.get(f.date) || 0) + f.amount);
    }
  }
  let cum = fromZero ? 0 : history[0].value;
  const flowDates = [...byDate.keys()].sort();
  let fi = 0;
  return history.map((h) => {
    while (fi < flowDates.length && flowDates[fi] <= h.date) cum += byDate.get(flowDates[fi++]);
    return { ...h, invested: Math.round(cum * 100) / 100 };
  });
}

function periodChanges(history, accountIds = []) {
  if (history.length < 2) return { trackedDays: history.length ? 0 : null };
  const last = history[history.length - 1];
  const first = history[0];
  const atOrBefore = (target) => {
    let best = null;
    for (const h of history) { if (h.date <= target) best = h; else break; }
    return best;
  };

  const mk = (base) => {
    if (!base || base.date === last.date) return null;
    const amount = last.value - base.value;
    const contributions = netExternalFlow(accountIds, base.date, last.date);
    const gain = amount - contributions;
    // Modified Dietz: weight contributions as if made mid-period. Only meaningful
    // when there's actual capital at risk to divide by.
    const denom = base.value + contributions / 2;
    return {
      amount,
      pct: base.value ? (amount / base.value) * 100 : null,
      contributions,
      gain,
      returnPct: denom > 0 ? (gain / denom) * 100 : null,
      since: base.date,
    };
  };
  const ago = (days) => atOrBefore(addDays(last.date, -days));
  const trackedDays = daysBetween(first.date, last.date);

  const allChange = mk(first);
  // Annualize only with a full year of history. Extrapolating a good 6 months into
  // "104%/yr" is arithmetically valid and financially meaningless.
  const allBase = allChange?.returnPct != null ? 1 + allChange.returnPct / 100 : null;
  const annualized = trackedDays >= 365 && allBase != null
    ? (allBase > 0 ? (Math.pow(allBase, 365 / trackedDays) - 1) * 100 : allBase === 0 ? -100 : null)
    : null;

  return {
    d1: mk(ago(1)), w1: mk(ago(7)), m1: mk(ago(30)), m3: mk(ago(90)),
    ytd: mk(atOrBefore(`${Number(last.date.slice(0, 4)) - 1}-12-31`)),
    all: allChange,
    annualized, trackedDays,
  };
}

router.get('/api/investments', wrap(async (req, res) => {
  const rows = db.prepare(`
    SELECT h.*, s.ticker, s.name AS security_name, s.type AS security_type, s.close_price,
           a.name AS account_name, a.id AS account_id, i.institution_name
    FROM holdings h
    JOIN securities s ON s.id = h.security_id
    JOIN accounts a ON a.id = h.account_id
    JOIN items i ON i.id = a.item_id
    WHERE a.include_in_net_worth != 0 AND a.closed_at IS NULL
    ORDER BY h.value DESC`).all();
  // What each holding is, from the securities master, so the holdings table
  // can group by class: the same answer the look-through view reads.
  const master = loadMaster();
  for (const r of rows) {
    const e = resolveSecurity(r, master);
    r.asset_class = e.cash ? 'cash' : e.asset_class || null;
    r.asset_class_label = r.asset_class ? ASSET_CLASSES[r.asset_class] || r.asset_class : 'Not classified';
    r.employer_stock = !!e.employer_stock;
  }

  const totals = {};
  for (const r of rows) {
    const t = (totals[r.currency] ||= { currency: r.currency, value: 0, cost: 0, costKnown: 0 });
    t.value += r.value;
    if (r.cost_basis != null) { t.cost += r.cost_basis; t.costKnown += r.value; }
  }

  // Per-account detail: value history from balance snapshots + period changes
  const invAccounts = db.prepare(`
    SELECT a.id, a.name, a.subtype, a.currency, a.balance_current AS value,
           i.institution_name, i.logo, i.primary_color
    FROM accounts a JOIN items i ON i.id = a.item_id
    WHERE a.type = 'investment' AND a.include_in_net_worth != 0 AND a.closed_at IS NULL
    ORDER BY a.balance_current DESC`).all();
  const histStmt = db.prepare('SELECT date, balance AS value FROM balance_snapshots WHERE account_id = ? ORDER BY date');
  const accounts = invAccounts.map((a) => {
    const history = histStmt.all(a.id);
    const mine = rows.filter((r) => r.account_id === a.id);
    // Partial cost basis is the norm (cash rows rarely carry one) — report gain
    // over the slice of the account whose cost IS known, converted into the
    // account's currency so CAD and USD holdings are never summed 1:1.
    const known = mine.filter((r) => r.cost_basis != null);
    let cost = 0, knownValue = 0, knownCount = 0;
    for (const r of known) {
      let fx = 1;
      if (r.currency && a.currency && r.currency !== a.currency) {
        const found = rateOn(r.currency, a.currency)?.rate;
        if (!found) continue;
        fx = found;
      }
      cost += r.cost_basis * fx;
      knownValue += r.value * fx;
      knownCount++;
    }
    // Born-in-window accounts get an explicit zero starting point: the day before
    // their first transaction they genuinely held nothing. Without it, the first
    // day's value (often funded by contributions that POST a day later) reads as
    // pre-existing capital and gets double-counted against those contributions.
    let hist = history;
    if (hist.length && bornInWindow([a.id])) {
      hist = [{ date: addDays(hist[0].date, -1), value: 0 }, ...hist];
    }
    const histB = withInvestedBaseline(hist, [a.id]);
    const changes = periodChanges(hist, [a.id]);
    return {
      ...a, history: histB,
      changes, holdingsCount: mine.length,
      cost: knownCount ? cost : null,
      costKnownValue: knownCount ? knownValue : null,
    };
  });

  // Combined portfolio history per currency (carry-forward across accounts).
  // Only valid once EVERY account has data: an account first appearing mid-series
  // adds its whole balance in one day, which reads as a giant fake gain.
  const overall = {};
  for (const cur of [...new Set(invAccounts.map((a) => a.currency))]) {
    const accts = accounts.filter((a) => a.currency === cur);
    const withHistory = accts.filter((a) => a.history.length);
    const coverageDate = withHistory.length
      ? withHistory.map((a) => a.history[0].date).reduce((m, d) => (d > m ? d : m))
      : null;

    const byDate = new Map();
    for (const a of accts) for (const h of a.history) {
      if (!byDate.has(h.date)) byDate.set(h.date, new Map());
      byDate.get(h.date).set(a.id, h);
    }
    const lastSeen = new Map();
    const full = [];
    for (const date of [...byDate.keys()].sort()) {
      for (const [id, h] of byDate.get(date)) lastSeen.set(id, h);
      const pts = [...lastSeen.values()];
      // Money-in baseline = Σ each account's own FULL-history baseline, so
      // value − invested on any day is the all-time market gain as of that day
      // (matches the header card on the latest day). A baseline rebased at the
      // window start would erase every gain made before it.
      const invested = pts.every((p) => p.invested != null)
        ? Math.round(pts.reduce((s, p) => s + p.invested, 0) * 100) / 100
        : undefined;
      full.push({ date, value: pts.reduce((s, p) => s + p.value, 0), invested });
    }
    const series = coverageDate ? full.filter((p) => p.date >= coverageDate) : full;
    const acctIds = accts.map((a) => a.id);
    overall[cur] = {
      history: series,
      changes: periodChanges(series, acctIds),
      coverageDate,
      partialBefore: coverageDate && full.length > series.length ? full[0].date : null,
    };
  }

  // True all-time market gain = Σ per-account (value − money-in), each account over
  // its OWN full history. Equals value − invested on the overall series' last point;
  // kept as its own field because the card needs it even when the series is short.
  const allTime = {};
  for (const cur of [...new Set(accounts.map((a) => a.currency))]) {
    let gain = 0, moneyIn = 0, since = null;
    for (const a of accounts.filter((x) => x.currency === cur && x.history.length)) {
      const last = a.history[a.history.length - 1];
      const first = a.history[0];
      if (last.invested == null) continue;
      gain += last.value - last.invested;
      moneyIn += last.invested - (bornInWindow([a.id]) ? 0 : first.value);
      if (!since || first.date < since) since = first.date;
    }
    allTime[cur] = { gain, moneyIn, since };
  }

  res.json({ rows, totals: Object.values(totals), accounts, overall, allTime });
}));

// Per-holding value history for one investment account (lazy — heavier payload)
router.get('/api/investments/:id/holdings-series', wrap(async (req, res) => {
  const acct = db.prepare(`SELECT id FROM accounts WHERE id = ? AND type = 'investment'`).get(req.params.id);
  if (!acct) return res.status(404).json({ error: 'not an investment account' });
  const { perSecuritySeries } = await import('../reconstruct.js');
  res.json({ series: perSecuritySeries(acct.id) });
}));

// ---------- what the holdings actually add up to ----------
router.get('/api/portfolio', wrap(async (req, res) => {
  res.json(portfolioAnalysis({ currency: req.query.currency || primaryCurrency() }));
}));

export default router;
