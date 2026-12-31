import express from 'express';
import db, { anyRealDataOnDisk, getSetting, setSetting, activeDbMode } from '../db.js';
import { deploymentInfo, isHosted } from '../config.js';
import { freshness } from '../freshness.js';
import { backupStatus } from '../backup.js';
import { isDemo, plaidMode } from '../plaid.js';
import { wrap } from '../http.js';
import { getUsdCad } from '../fx.js';
import { manualBucket } from '../manual.js';
import { typicalMonthlySpend } from '../spending.js';
import { goalsWithStatus } from '../goals.js';
import {
  primaryCurrency, activeCurrencies, trendPerDay, addDays, round2, isDebtType as isDebt, today,
} from '../analytics.js';
import { valueSeries } from '../series.js';
import { badRequest } from '../errors.js';
import { parseCurrency } from '../validate.js';
import { checklist, skipChecklistItem, hideChecklistFromHome } from '../checklist.js';
import { netWorthChange, monthPace } from '../home.js';

// The Overview and Trends pages: what you have now, per currency, and how it
// got here — plus the status line the app shell polls.

const router = express.Router();

// High-level buckets for the Overview composition view, ordered by liquidity
const RETIREMENT_SUBTYPES = new Set([
  '401k', '401a', '403b', '457b', 'ira', 'roth', 'roth 401k', 'sep ira', 'simple ira', 'sarsep',
  'pension', 'profit sharing plan', 'retirement', 'keogh', 'thrift savings plan',
  'rrsp', 'lira', 'rrif', 'lif', 'prif', 'sipp',
]);
// The tail — property, vehicles, valuables — is ordered last because those are
// the assets you can't turn into money this week.
const BUCKET_ORDER = ['cash', 'crypto', 'investments', 'hsa', 'retirement', 'property', 'vehicles', 'valuables', 'other'];
const BUCKET_LABELS = {
  cash: 'Cash', crypto: 'Crypto', investments: 'Investments',
  hsa: 'HSA', retirement: 'Retirement', property: 'Property', vehicles: 'Vehicles',
  valuables: 'Valuables', other: 'Other',
};
function bucketOf(a) {
  // Something you entered by hand says what it is directly, which beats guessing
  // from a Plaid account type it never had.
  if (a.manual_kind) {
    const b = manualBucket(a.manual_kind);
    if (b === 'investments' || b === 'cash') {
      const s = (a.subtype || '').toLowerCase();
      if (s === 'hsa') return 'hsa';
      if (RETIREMENT_SUBTYPES.has(s)) return 'retirement';
    }
    return b;
  }
  if (a.type === 'depository') return 'cash';
  if (a.type === 'investment') {
    const s = (a.subtype || '').toLowerCase();
    if (s === 'hsa') return 'hsa';
    if (RETIREMENT_SUBTYPES.has(s)) return 'retirement';
    return 'investments';
  }
  return null; // credit / loan → debt, not part of the asset mix
}

// ---------- status / fx ----------
router.get('/api/status', wrap(async (req, res) => {
  const lastSync = db.prepare('SELECT MAX(last_sync) AS t FROM items').get().t;
  const itemCount = db.prepare('SELECT COUNT(*) AS n FROM items').get().n;
  const realItemCount = db.prepare('SELECT COUNT(*) AS n FROM items WHERE is_demo = 0 AND is_manual = 0').get().n;
  const fx = await getUsdCad();
  const id = process.env.PLAID_CLIENT_ID;
  const clientId = id ? `${id.slice(0, 4)}…${id.slice(-4)}` : null;
  // loggedOut = no keys, but SOME environment's file still holds real data worth
  // logging back in for (the keyless server itself sits on the demo file).
  res.json({
    mode: plaidMode(), demo: isDemo(), loggedOut: isDemo() && anyRealDataOnDisk(),
    lastSync, itemCount, realItemCount, clientId, fx, ...currencyPrefs(),
    // The name, language and theme the app uses (Settings → Preferences).
    label: appLabel(),
    language: appLanguage(),
    theme: appTheme(),
    // The server's calendar, not the browser's: the Pi decides what "today" and
    // "this month" are, so a laptop in another time zone sees the same month.
    today: today(),
    freshness: freshness(),
    deployment: deploymentInfo(),
    // A real ledger with no nightly copy in a day and a half: the job has
    // stopped (disk full, permissions) and nothing else would say so. Hosted,
    // also whether the copies have left the Pi lately.
    ...backupStatus(activeDbMode(), { hosted: isHosted(), realData: !isDemo() && realItemCount > 0 }),
  });
}));

// The currency every page opens on. Chosen once, in one place: a page that
// defaults to USD on its own hands a Canadian four empty screens. Until someone
// picks, it's whichever currency holds the most money.
//
// `currencies` is what the shell's one currency switch offers: the currencies
// of accounts still open and counted in net worth. A closed account or one
// left out of net worth doesn't put a second currency on every page.
export const heldCurrencies = () => db.prepare(`
  SELECT currency FROM accounts WHERE closed_at IS NULL AND include_in_net_worth != 0
  GROUP BY currency ORDER BY SUM(ABS(balance_current)) DESC`).all().map((r) => r.currency);

function currencyPrefs() {
  const active = activeCurrencies();
  const held = heldCurrencies();
  const homeCurrency = primaryCurrency(); // analytics.js: one answer everywhere
  const currencies = held.length ? held : active;
  if (!currencies.includes(homeCurrency)) currencies.unshift(homeCurrency);
  return { currencies, homeCurrency };
}

// The person's own name for this FinStore, in place of "Production mode".
export const DEFAULT_LABEL = 'FinStore';
export const LABEL_MAX = 24;
export const LANGUAGES = ['en', 'zh'];
export const THEMES = ['system', 'light', 'dark'];
export const appLabel = () => getSetting('app_label') || DEFAULT_LABEL;
export const appLanguage = () => {
  const v = getSetting('language');
  return LANGUAGES.includes(v) ? v : 'en';
};
export const appTheme = () => {
  const v = getSetting('theme');
  return THEMES.includes(v) ? v : 'system';
};

router.put('/api/prefs', wrap(async (req, res) => {
  const { homeCurrency, label, language, theme } = req.body || {};
  if (homeCurrency != null) {
    if (!activeCurrencies().includes(homeCurrency)) throw badRequest(`No accounts in ${homeCurrency}.`);
    setSetting('home_currency', homeCurrency);
  }
  if (label !== undefined) {
    if (label !== null && typeof label !== 'string') throw badRequest('The name is text.');
    const clean = (label || '').replace(/\s+/g, ' ').trim();
    if (clean.length > LABEL_MAX) throw badRequest(`Keep the name to ${LABEL_MAX} characters.`);
    // Shown in the sidebar and the tab title: no control characters, and no
    // bidi controls that would turn the rest of the line around.
    if (/[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u.test(clean)) throw badRequest('The name can only hold ordinary letters, numbers and punctuation.');
    // Empty, or the default itself, goes back to the default.
    if (clean && clean !== DEFAULT_LABEL) setSetting('app_label', clean);
    else db.prepare(`DELETE FROM settings WHERE key = 'app_label'`).run();
  }
  if (language !== undefined) {
    if (typeof language !== 'string' || !LANGUAGES.includes(language)) {
      throw badRequest(`Language must be one of ${LANGUAGES.join(', ')}.`);
    }
    setSetting('language', language);
  }
  if (theme !== undefined) {
    if (typeof theme !== 'string' || !THEMES.includes(theme)) {
      throw badRequest(`Theme must be one of ${THEMES.join(', ')}.`);
    }
    setSetting('theme', theme);
  }
  res.json({ ...currencyPrefs(), label: appLabel(), language: appLanguage(), theme: appTheme() });
}));

// ---------- finish setting up ----------
router.get('/api/checklist', wrap(async (req, res) => res.json(checklist())));

router.post('/api/checklist/skip', wrap(async (req, res) => {
  const { key, skip = true } = req.body || {};
  if (!key) throw badRequest('key is required');
  skipChecklistItem(key, !!skip);
  res.json(checklist());
}));

// "Finish later": the list leaves Home and stays in Settings → Your data.
router.post('/api/checklist/home', wrap(async (req, res) => {
  const hidden = req.body?.hidden;
  if (typeof hidden !== 'boolean') throw badRequest('hidden must be true or false.');
  hideChecklistFromHome(hidden);
  res.json(checklist());
}));

// ---------- Home ----------
// Net worth over 1 day, 7 days, 30 days, 90 days or a year, split into saved, market and
// accounts that joined (home.js).
// No `days` means 30; anything other than 1, 7, 30, 90 or 365 is refused.
const PERIODS = ['1', '7', '30', '90', '365'];
router.get('/api/networth/change', wrap(async (req, res) => {
  const currency = parseCurrency(req.query.currency, primaryCurrency);
  const raw = req.query.days ?? '30';
  if (!PERIODS.includes(raw)) throw badRequest('days is 1, 7, 30, 90 or 365.');
  res.json(netWorthChange({ currency, days: Number(raw) }));
}));

// The month so far against the same days of a usual month.
router.get('/api/month/pace', wrap(async (req, res) => {
  res.json(monthPace({ currency: parseCurrency(req.query.currency, primaryCurrency) }));
}));

// ---------- overview ----------
router.get('/api/overview', wrap(async (req, res) => {
  const accounts = db.prepare(`
    SELECT a.*, i.institution_name, i.status AS item_status, i.logo, i.primary_color
    FROM accounts a JOIN items i ON i.id = a.item_id
    ORDER BY i.institution_name, a.type, a.name`).all();

  const currencies = {};
  for (const a of accounts) {
    if (a.closed_at) continue;
    const c = (currencies[a.currency] ||= { currency: a.currency, assets: 0, debts: 0, net: 0, cash: 0, investments: 0, illiquid: 0, bucketTotals: {}, left_out: 0 });
    // Taken out of net worth by the person: still listed (so it can be put
    // back), counted in no total.
    if (a.include_in_net_worth === 0) { c.left_out += 1; continue; }
    if (isDebt(a.type)) c.debts += a.balance_current;
    else {
      c.assets += a.balance_current;
      const b = bucketOf(a);
      if (b) c.bucketTotals[b] = (c.bucketTotals[b] || 0) + a.balance_current;
      // Cash means money you could spend this week. Splitting on "is it an
      // investment account" was fine while every asset came from a bank; a condo
      // arrives as type 'other' and would land in cash, putting a house into the
      // runway figure and telling someone they have forty years of expenses in
      // the bank. Read the bucket instead, which already knows what the thing is.
      if (b === 'cash') c.cash += a.balance_current;
      else if (b === 'investments' || b === 'crypto' || b === 'hsa' || b === 'retirement') c.investments += a.balance_current;
      else c.illiquid += a.balance_current;
    }
  }

  for (const c of Object.values(currencies)) {
    c.net = round2(c.assets - c.debts);
    c.assets = round2(c.assets);
    c.debts = round2(c.debts);
    c.cash = round2(c.cash);
    c.investments = round2(c.investments);
    c.illiquid = round2(c.illiquid);
    c.buckets = BUCKET_ORDER
      .filter((k) => c.bucketTotals[k] > 0)
      .map((k) => ({ key: k, label: BUCKET_LABELS[k], total: round2(c.bucketTotals[k]) }));
    delete c.bucketTotals;
  }

  const institutions = [];
  for (const a of accounts) {
    let inst = institutions.find((i) => i.name === a.institution_name);
    if (!inst) institutions.push(inst = { name: a.institution_name, status: a.item_status, accounts: [] });
    inst.accounts.push(a);
  }
  const monthlySpend = typicalMonthlySpend();

  const fx = await getUsdCad();
  res.json({ currencies: Object.values(currencies), institutions, fx, monthlySpend });
}));

// ---------- net worth history ----------
router.get('/api/networth/history', wrap(async (req, res) => {
  // Accounts taken out of net worth leave the whole history, not just today's
  // figure, so toggling one never draws a step.
  const accounts = db.prepare(`
    SELECT a.id, a.type, a.currency, i.is_manual FROM accounts a JOIN items i ON i.id = a.item_id
    WHERE a.include_in_net_worth != 0`).all();
  const meta = new Map(accounts.map((a) => [a.id, a]));
  const rows = db.prepare('SELECT account_id, date, balance FROM balance_snapshots ORDER BY date').all();

  // Carry-forward aggregation over a subset of accounts → per-currency series
  const build = (include) => {
    const byDate = new Map();
    for (const r of rows) {
      const a = meta.get(r.account_id);
      if (!a || !include(a)) continue;
      if (!byDate.has(r.date)) byDate.set(r.date, []);
      byDate.get(r.date).push(r);
    }
    const last = new Map();
    const series = {};
    for (const date of [...byDate.keys()].sort()) {
      for (const r of byDate.get(date)) last.set(r.account_id, r.balance);
      const agg = {};
      for (const [accId, bal] of last) {
        const a = meta.get(accId);
        const c = (agg[a.currency] ||= { assets: 0, debts: 0 });
        if (isDebt(a.type)) c.debts += bal;
        else c.assets += bal;
      }
      for (const [cur, v] of Object.entries(agg)) {
        (series[cur] ||= []).push({ date, assets: round2(v.assets), debts: round2(v.debts), net: round2(v.assets - v.debts) });
      }
    }
    return series;
  };

  const net = build(() => true);
  const exInvest = build((a) => a.type !== 'investment');

  // Summing accounts with different history depths fabricates a cliff the day the
  // shallow ones appear. coverageDate = first date every investment account is
  // tracked; the complete-net-worth chart only makes sense from there onward.
  const minDateStmt = db.prepare('SELECT MIN(date) AS d FROM balance_snapshots WHERE account_id = ?');
  // Something you added by hand joins the series the day you first valued it, so
  // the step it creates on day one is an artifact of when tracking started, not a
  // real gain. Handing the date over lets the chart mark the step instead of
  // letting it read as a windfall.
  const manFrom = {};
  for (const r of rows) {
    const a = meta.get(r.account_id);
    if (!a?.is_manual) continue;
    if (!manFrom[a.currency] || r.date < manFrom[a.currency]) manFrom[a.currency] = r.date;
  }

  const out = {};
  for (const cur of new Set(accounts.map((a) => a.currency))) {
    // Manual accounts are excluded from the coverage calculation: a crypto wallet
    // added this morning would otherwise shorten the complete-net-worth chart to
    // one day, which is the opposite of what adding it was for.
    const invAccts = accounts.filter((a) => a.currency === cur && a.type === 'investment' && !a.is_manual);
    let coverageDate = null;
    if (invAccts.length) {
      const mins = invAccts.map((a) => minDateStmt.get(a.id)?.d).filter(Boolean);
      coverageDate = mins.length ? mins.reduce((m, d) => (d > m ? d : m)) : null;
    }
    out[cur] = {
      net: net[cur] || [],
      exInvest: invAccts.length ? (exInvest[cur] || []) : null,
      coverageDate,
      manualFrom: manFrom[cur] || null,
    };
  }
  res.json(out);
}));

// ---------- net worth, projected ----------
// A straight line fitted to the last 90 days, and nothing more clever than
// that. Markets don't extrapolate and neither does this claim to — what it
// answers is the question people actually ask a net-worth chart ("if I carry on
// like this, when do I get there?"), with the assumption stated in the response
// so the UI can't quietly present it as a forecast.
//
// The pace is fitted on the whole history with each account counted from its
// first snapshot (analytics.js trendPerDay), so a bank linked last week or a
// condo added this morning moves where the line starts, not how steep it is.
router.get('/api/networth/projection', wrap(async (req, res) => {
  const currency = req.query.currency || primaryCurrency();
  const months = Math.min(Math.max(1, Number(req.query.months) || 12), 60);
  const trend = trendPerDay(valueSeries('net_worth', currency, null, { complete: false }), 90);
  // What the chart draws as actuals: the total from the day every linked
  // account is present, as before.
  const series = valueSeries('net_worth', currency);
  if (!series.length || !trend) {
    return res.json({ available: false, currency, reason: 'not enough history yet', points: series.length });
  }

  const last = series[series.length - 1];
  const horizon = Math.round(months * 30.4375);
  // A year of daily points is a lot of payload for a smooth line; weekly is
  // indistinguishable on screen and a seventh of the size.
  const out = series.slice(-400).map((p) => ({ date: p.date, actual: p.value }));
  out[out.length - 1].projected = last.value;
  for (let d = 7; d <= horizon; d += 7) {
    out.push({ date: addDays(last.date, d), projected: round2(last.value + trend.perDay * d) });
  }

  // Milestones worth naming: the round numbers ahead, plus any net-worth goal
  // the user has actually set — a date on their own target beats a date on a
  // number FinStore picked.
  const step = Math.max(10000, Math.pow(10, Math.floor(Math.log10(Math.max(Math.abs(last.value), 1)))) / 2);
  const milestones = [];
  if (trend.perDay > 0) {
    for (let i = 1; i <= 3; i++) {
      const target = Math.ceil((last.value + step * 0.05) / step) * step + step * (i - 1);
      const days = Math.ceil((target - last.value) / trend.perDay);
      if (days > 0 && days <= horizon) milestones.push({ value: target, date: addDays(last.date, days), kind: 'round' });
    }
  }
  for (const g of goalsWithStatus()) {
    if (g.kind !== 'net_worth' || g.currency !== currency || g.reached) continue;
    milestones.push({ value: g.target, date: g.projectedDate, kind: 'goal', name: g.name, targetDate: g.target_date });
  }

  res.json({
    available: true,
    currency,
    series: out,
    current: last.value,
    asOf: last.date,
    perDay: round2(trend.perDay),
    perMonth: round2(trend.perDay * 30.4375),
    trendDays: trend.spanDays,
    method: trend.method, // least-squares fit, new accounts counted from their first snapshot
    from: trend.from,
    milestones: milestones.sort((a, b) => a.value - b.value),
    horizonMonths: months,
  });
}));

export default router;
