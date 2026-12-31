import db, { getSetting, setSetting } from './db.js';
import { round2, today, daysBetween, iraDeadline } from './analytics.js';
import { badRequest, notFound } from './errors.js';
import { flowRows } from './flows.js';
import { limitValue, limitsStatus, saveLimitFigure, defaultYear } from './limits.js';
import { quirksFor, taxYearPatterns } from './quirks.js';
import { getProfile } from './profile.js';
import { isPlainObject, onlyKeys, hasKey } from './validate.js';

// Contribution room.
//
// Tax-advantaged accounts have a yearly ceiling, and the cost of noticing in
// April that you left room unused is permanent — the year doesn't come back.
// This tracks what went in against what's allowed, from the contribution records
// already synced.
//
// Two honesty problems shape the whole module:
//   1. History windows. A recordkeeper that only reports 90 days of transactions
//      cannot tell you what you contributed in February. The visible total is
//      then a floor, not a fact, and it says so — with a place to enter the rest.
//      An account with no transactions at all — one added by hand, or a provider
//      that sends none — is the same thing with the window closed entirely, and
//      is read the same way rather than as a confident zero.
//   2. Employer money. A 401(k) "Plan Contribution" row rarely distinguishes
//      your deferral from the match or from after-tax money, and only your own
//      deferral counts against the elective limit. So a workplace plan's
//      sources are entered in dollars (pre-tax, Roth, after-tax, match), off the
//      plan's statement. Until they are, the feed's figure is an upper bound on
//      your deferrals and is never called an over-contribution on its own.
//
// The employer match has one source of truth: the match dollars entered for a
// year. With none entered, the year's match is estimated from the profile's
// match (profile.js) and flagged `matchEstimated` — see estimateMatch.

// The limits themselves are data, one file per year (limits.js): the IRS moves
// them every year, and a ceiling that quietly goes stale is worse than none.
// Catch-up amounts are published there but not applied here: they'd overstate
// the room for most people. The keys below are this module's names for them,
// kept because the API and insights.js read them.
const LIMIT_KEYS = {
  workplace: 'electiveDeferral', // 401k / 403b / 457b / TSP: your own deferrals, pre-tax and Roth (402(g))
  // Everything that goes into a workplace plan in a year (your deferrals, the
  // employer's match and after-tax money) shares one bigger ceiling (415(c)).
  // It's the limit a mega backdoor Roth is actually filling.
  workplace_total: 'total415c',
  ira: 'ira', // traditional + Roth combined
  hsa_self: 'hsaSelf',
  hsa_family: 'hsaFamily',
};

/** This module's limits for a year: yours, else published, else null. */
export function limitsFor(year) {
  return Object.fromEntries(Object.entries(LIMIT_KEYS).map(([k, key]) => [k, limitValue('US', year, key)]));
}

const WORKPLACE = new Set(['401k', '401a', '403b', '457b', 'roth 401k', 'thrift savings plan', 'sarsep', 'simple ira', 'sep ira', 'profit sharing plan', 'keogh']);
const IRA = new Set(['ira', 'roth']);

// Exported for performance.js, which needs to know which accounts are tax-sheltered
// when it suggests where to rebalance — the same subtypes, read in one place.
export function limitKeyFor(subtype, cfg = {}) {
  const s = (subtype || '').toLowerCase();
  if (WORKPLACE.has(s)) return 'workplace';
  if (IRA.has(s)) return 'ira';
  if (s === 'hsa') return cfg.hsaFamily ? 'hsa_family' : 'hsa_self';
  // TFSA, RRSP, FHSA and RESP are deliberately NOT handled here. A flat annual
  // ceiling is the wrong shape for all four: room accumulates from 2009, a
  // withdrawal comes back the following January, and the RRSP figure depends on
  // earned income nobody's bank feed carries. registered.js answers those
  // properly, and two modules both claiming a TFSA would print two different
  // numbers on the same page.
  return null;
}

const LABELS = {
  workplace: 'Workplace plan (your deferrals)',
  workplace_457: '457(b) plan (your deferrals)',
  ira: 'IRA — traditional + Roth combined',
  hsa_self: 'HSA — self-only coverage',
  hsa_family: 'HSA — family coverage',
};
// The name to use mid-sentence, where the parenthetical explanation of the long
// label would read as noise.
const SHORT = {
  workplace: '401(k)', workplace_457: '457(b)', ira: 'IRA', hsa_self: 'HSA', hsa_family: 'HSA',
};

// A 457(b) has a deferral limit of its own (IRC 457(e)(15)), not shared with a
// 401(k) or 403(b): someone with both can defer the full amount into each. It
// is still a workplace plan everywhere else (sources, match), so limitKeyFor
// keeps calling it one; only the ceiling it is counted against differs. A SEP
// IRA takes only employer money, so it has no deferrals to count at all.
const bucketOf = (key, subtype) => {
  const s = (subtype || '').toLowerCase();
  if (key === 'workplace' && s === '457b') return 'workplace_457';
  if (key === 'workplace' && s === 'sep ira') return null;
  return key;
};
const isWorkplaceBucket = (k) => k === 'workplace' || k === 'workplace_457';

function savedConfig() {
  try { return JSON.parse(getSetting('retirement_config') || '{}'); } catch { return {}; /* corrupt → defaults */ }
}

// The year follows the calendar (the app's clock) unless someone chose one.
// Adjustments are filed per year: what went in before FinStore could see it in
// one year says nothing about the next.
export function getConfig({ asOf = today() } = {}) {
  const saved = savedConfig();
  const year = Number(saved.year) || defaultYear(asOf);
  return {
    year,
    pinnedYear: saved.year != null,
    limits: limitsFor(year),
    adjustments: saved.adjustments?.[year] || {},   // { [accountId]: amount contributed before FinStore could see it }
    hsaFamily: !!saved.hsaFamily,
    // The year the limits above are for. Always the year above now; kept
    // because tax.js and the page read it.
    limitYear: year,
  };
}

// Every field is checked before anything is written: a bad adjustment must
// not leave a limit half-saved.
export function saveConfig(patch = {}) {
  if (isPlainObject(patch) && patch.matchPct !== undefined) {
    throw badRequest('The employer match is entered in dollars now, with the plan’s other sources, under Workplace plan sources.');
  }
  onlyKeys(patch, ['year', 'limits', 'adjustments', 'hsaFamily'], 'retirement settings', 'Send the settings as an object.');
  if (patch.hsaFamily !== undefined && typeof patch.hsaFamily !== 'boolean') throw badRequest('hsaFamily is true or false.');
  const saved = savedConfig();
  const next = { v: 2, hsaFamily: patch.hsaFamily ?? !!saved.hsaFamily, adjustments: { ...(isPlainObject(saved.adjustments) ? saved.adjustments : {}) } };
  // Stored only when someone actually chose a year; null goes back to the
  // calendar. Writing back the default would pin the card to this year forever.
  const pinned = patch.year !== undefined ? patch.year : saved.year;
  if (pinned != null && pinned !== '') {
    if (!(Number.isInteger(Number(pinned)) && Number(pinned) >= 2000 && Number(pinned) <= 2100)) throw badRequest('Year must be a four-digit year.');
    next.year = Number(pinned);
  }
  const year = next.year || defaultYear();
  // A limit typed here is your figure for that year, kept beside the published
  // one (limits.js), never written over it. Null goes back to the published one.
  if (patch.limits != null && !isPlainObject(patch.limits)) throw badRequest('Limits are a set of figures by limit.');
  const limitWrites = [];
  for (const [k, v] of Object.entries(patch.limits || {})) {
    if (!hasKey(LIMIT_KEYS, k)) throw badRequest(`Unknown limit "${k}".`);
    if (v != null && v !== '' && !(Number.isFinite(Number(v)) && Number(v) >= 0)) throw badRequest(`Limit for ${k} must be a number.`);
    limitWrites.push({ country: 'US', year, key: LIMIT_KEYS[k], value: v });
  }
  if (patch.adjustments != null && !isPlainObject(patch.adjustments)) throw badRequest('Adjustments are amounts by account.');
  const adj = { ...(isPlainObject(next.adjustments[year]) ? next.adjustments[year] : {}) };
  for (const [k, v] of Object.entries(patch.adjustments || {})) {
    if (!/^[1-9]\d{0,9}$/.test(k)) throw badRequest(`"${k}" isn't an account.`);
    if (v == null || v === '') { delete adj[k]; continue; }
    const n = Number(v);
    if (!Number.isFinite(n)) throw badRequest('An adjustment must be a number.');
    adj[k] = n;
  }
  next.adjustments[year] = adj;
  db.transaction(() => {
    for (const w of limitWrites) saveLimitFigure(w);
    setSetting('retirement_config', JSON.stringify(next));
  })();
  return getConfig();
}

/**
 * A year's employer match estimated from the profile's match, for when no
 * match dollars are entered for that year: { amount, upperBound }, or null
 * when there is nothing to go on.
 *   { type: 'dollars', annual }   the annual figure
 *   { type: 'formula', percent, upToPercentOfPay }
 *       percent of the pre-tax and Roth deferrals entered for the year, the
 *       deferrals counted only up to upToPercentOfPay of pay when pay is known.
 *       A formula with no cap (one carried over from the old flat percentage)
 *       is estimated uncapped. A cap with no pay figure can't be applied, so
 *       the uncapped figure is only the most the match could be:
 *       `upperBound`, never counted as money in.
 *       No deferrals entered, nothing to match: null.
 */
export function estimateMatch(match, { deferrals = null, pay = null } = {}) {
  if (!isPlainObject(match)) return null;
  if (match.type === 'dollars') {
    const a = Number(match.annual);
    return Number.isFinite(a) && a >= 0 ? { amount: round2(a), upperBound: false } : null;
  }
  if (match.type === 'formula') {
    const pct = Number(match.percent);
    const d = Number(deferrals);
    if (!(pct > 0) || !(d > 0)) return null;
    const capped = Number(match.upToPercentOfPay) > 0;
    const payKnown = Number(pay) > 0;
    const cap = capped && payKnown ? (Number(pay) * Number(match.upToPercentOfPay)) / 100 : Infinity;
    return { amount: round2((Math.min(d, cap) * pct) / 100), upperBound: capped && !payKnown };
  }
  return null;
}

const profileMatch = () => {
  try { return getProfile().profile.workplacePlan?.match ?? null; } catch { return null; }
};

// ---------- workplace plan sources ----------

// What went into a workplace plan in a year, by source, in dollars — off the
// plan's statement or its year-end summary. Pre-tax and Roth deferrals are
// held to the elective limit; all four together to the plan's total limit.
export const SOURCES = ['pretax', 'roth', 'after_tax', 'match'];

function workplaceAccount(accountId) {
  const a = db.prepare(`SELECT id, name, subtype, type FROM accounts WHERE id = ?`).get(Number(accountId));
  if (!a) throw notFound('No such account.');
  if (a.type !== 'investment' || limitKeyFor(a.subtype) !== 'workplace') throw badRequest(`${a.name} is not a workplace plan.`);
  return a;
}

const checkYear = (year) => {
  const y = Number(year);
  if (!Number.isInteger(y) || y < 2000 || y > 2100) throw badRequest('Year must be a four-digit year.');
  return y;
};

/** One account's sources for a year, or null when none are entered. */
export function workplaceSources(accountId, year) {
  const rows = db.prepare('SELECT source, amount FROM workplace_sources WHERE account_id = ? AND year = ?').all(accountId, Number(year));
  if (!rows.length) return null;
  const out = Object.fromEntries(SOURCES.map((s) => [s, null]));
  for (const r of rows) out[r.source] = r.amount;
  return out;
}

/**
 * Enter or change one account's sources for a year:
 * `{ accountId, year, sources: { pretax, roth, after_tax, match } }`. A source
 * given as null or '' is cleared; a source left out is left alone.
 */
export function saveWorkplaceSources({ accountId, year, sources = {} } = {}) {
  const a = workplaceAccount(accountId);
  const y = checkYear(year);
  if (!isPlainObject(sources)) throw badRequest('Sources are amounts by source.');
  const put = db.prepare(`INSERT INTO workplace_sources (account_id, year, source, amount) VALUES (?, ?, ?, ?)
    ON CONFLICT(account_id, year, source) DO UPDATE SET amount = excluded.amount, updated_at = datetime('now')`);
  const del = db.prepare('DELETE FROM workplace_sources WHERE account_id = ? AND year = ? AND source = ?');
  const writes = [];
  for (const [s, v] of Object.entries(sources)) {
    if (!SOURCES.includes(s)) throw badRequest(`Unknown source "${s}". Use ${SOURCES.join(', ')}.`);
    if (v == null || v === '') { writes.push(() => del.run(a.id, y, s)); continue; }
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) throw badRequest('A source amount must be zero or more.');
    writes.push(() => put.run(a.id, y, s, round2(n)));
  }
  db.transaction(() => writes.forEach((w) => w()))();
  return workplaceSources(a.id, y);
}

/**
 * Many at once, as a statement or a spreadsheet would give them:
 * `[{ accountId, year, source, amount }]`. All or nothing.
 */
export function importWorkplaceSources(rows = []) {
  if (!Array.isArray(rows) || !rows.length) throw badRequest('Nothing to import.');
  if (rows.length > 1000) throw badRequest('At most 1,000 rows at once.');
  const grouped = new Map();
  for (const [i, r] of rows.entries()) {
    if (!isPlainObject(r)) throw badRequest(`Row ${i + 1} is not a { accountId, year, source, amount } row.`);
    if (!SOURCES.includes(r.source)) throw badRequest(`Row ${i + 1}: unknown source "${r.source}". Use ${SOURCES.join(', ')}.`);
    const k = `${r.accountId}|${r.year}`;
    if (!grouped.has(k)) grouped.set(k, { accountId: r.accountId, year: r.year, sources: {} });
    grouped.get(k).sources[r.source] = r.amount;
  }
  db.transaction(() => { for (const g of grouped.values()) saveWorkplaceSources(g); })();
  return { imported: rows.length };
}

/** Every workplace plan and its sources for a year: what the form edits. */
export function workplacePlan({ year } = {}) {
  const y = year == null || year === '' ? getConfig().year : checkYear(year);
  const accounts = db.prepare(`
    SELECT a.id, COALESCE(a.alias, a.name) AS name, a.subtype, a.currency, i.institution_name
    FROM accounts a JOIN items i ON i.id = a.item_id
    WHERE a.type = 'investment' AND a.include_in_net_worth != 0 ORDER BY a.name`).all()
    .filter((a) => limitKeyFor(a.subtype) === 'workplace');
  const limits = limitsFor(y);
  return {
    year: y,
    sources: SOURCES,
    electiveLimit: limits.workplace,
    totalLimit: limits.workplace_total,
    accounts: accounts.map((a) => ({
      accountId: a.id, name: a.name, institution: a.institution_name, currency: a.currency,
      sources: workplaceSources(a.id, y),
    })),
  };
}

// What counts against a limit is a row whose flow (flows.js) is `contribution`:
// new money from outside. A Roth conversion, a rollover and the second leg of a
// backdoor Roth are `rollover_conversion` — the money already counted once, when
// it went into the first account — and a forfeiture credit is the plan's money,
// not yours. Rows keep Plaid's sign below (money in negative), so every sum in
// this file reads the way it always has.

// Which TAX year a contribution belongs to — not the same question as which
// calendar year it landed in. IRA contributions can be made until April 15 for
// the year before, and some brokerages say so in the description, writing
// "PRIOR YEAR" or "CURRENT YEAR" on otherwise identical rows. Which words mean
// that is an institution quirk (quirks.js), not a constant here. Reading it is
// the difference between "you're $7,000 over the limit" and "you're exactly at
// it".
export function taxYearOf(row, patterns = taxYearPatterns()) {
  const landed = Number(row.date.slice(0, 4));
  const name = row.name || '';
  const explicit = name.match(/\bfor\s+(20\d\d)\b/i);
  if (explicit) return Number(explicit[1]);
  if (patterns.prior.test(name)) return landed - 1;
  if (patterns.current.test(name)) return landed;
  return landed;
}

// An unlabelled contribution landing in the Jan 1 – Apr 15 window could belong
// to either year and the data doesn't say. Counted in the year it landed, but
// flagged, because being silently wrong about it is how someone over-contributes.
const ambiguousWindow = (date, name, patterns) =>
  !patterns.prior.test(name || '') && !patterns.current.test(name || '')
  && date <= iraDeadline(Number(date.slice(0, 4)) - 1);

// After-tax money converted to Roth inside the plan — a mega backdoor Roth.
//
// Recordkeepers report the conversion as a pair of rows on the fund: "Source to
// Source/Fund to Fund Transfer In" and "... Out", equal amounts, opposite signs,
// moving the money from the after-tax source to the Roth one. flows.js files
// both legs as `rollover_conversion`. Those dollars came in as after-tax
// contributions, which count toward the plan's total limit but NOT toward your
// own deferral limit — so left alone, every dollar of a mega backdoor reads as
// an over-contribution. Each pair is credited to the nearest contribution within
// a few days (some recordkeepers book the conversion the day after the deposit;
// how many days is the institution's `conversionLagDays` quirk), never for more
// than that contribution. A lone leg — money rolled in from another account — is
// not after-tax money and is not credited.
//
// Recordkeepers true up in pennies ($0.01 and $0.02 "Plan Contribution" rows),
// and a match worked back out of a total rounds by a cent. Calling someone over
// a $24,500 limit by $0.01 would be a false alarm about money that isn't there.
const OVER_TOLERANCE = 1;

export function convertedByDate(legs, contributions, lagDays = quirksFor().conversionLagDays) {
  // Pair In/Out legs: same date, equal size, opposite sign.
  const used = new Set();
  const pairs = [];
  legs.forEach((t, i) => {
    if (used.has(i) || !(t.amount > 0)) return;
    const j = legs.findIndex((o, k) => !used.has(k) && k !== i && o.date === t.date
      && Math.abs(o.amount + t.amount) < 0.005);
    if (j < 0) return;
    used.add(i); used.add(j);
    pairs.push({ date: t.date, amount: t.amount });
  });
  const room = new Map(contributions.map((c) => [c.date, c.amount]));
  const out = new Map();
  for (const p of pairs) {
    let best = null;
    for (const d of room.keys()) {
      const gap = Math.abs(daysBetween(d, p.date));
      if (gap <= lagDays && (best == null || gap < best.gap)) best = { d, gap };
    }
    if (!best) continue;
    const take = Math.min(p.amount, room.get(best.d));
    if (take <= 0) continue;
    room.set(best.d, round2(room.get(best.d) - take));
    out.set(best.d, round2((out.get(best.d) || 0) + take));
  }
  return out;
}

export function contributionStatus({ asOf = today() } = {}) {
  const cfg = getConfig({ asOf });
  const year = String(cfg.year);
  const limitsInfo = limitsStatus(cfg.year);
  // Room is the person's: an account they left out of net worth (someone
  // else's plan they can see) does not use it up.
  const accounts = db.prepare(`
    SELECT a.id, a.name, a.subtype, a.currency, a.balance_current, i.institution_name, i.institution_id
    FROM accounts a JOIN items i ON i.id = a.item_id
    WHERE a.type = 'investment' AND a.include_in_net_worth != 0 ORDER BY a.balance_current DESC`).all();

  // The window runs to April 15 of the FOLLOWING year, because that's the last
  // day a contribution can still be designated for this tax year. A paycheck the
  // workplace feed reports only as the fund purchase is a contribution too, and
  // one reported both ways is counted once — flows.js settles both.
  const contributionRows = (id) => flowRows(id, { flows: ['contribution'], from: `${year}-01-01`, to: iraDeadline(year) })
    .map((r) => ({ date: r.date, name: r.name, amount: -r.moneyIn }));
  const conversionRows = (id) => flowRows(id, { flows: ['rollover_conversion'], from: `${year}-01-01`, to: `${year}-12-31` })
    .map((r) => ({ date: r.date, name: r.name, amount: -r.moneyIn }));
  const windowStmt = db.prepare('SELECT MIN(date) AS first FROM investment_transactions WHERE account_id = ?');

  // "The feed starts in May" and "the account was opened in May" look identical
  // in the transaction list and mean opposite things. The history reconstruction
  // already answers it: it records how much value each account must have held
  // before its first known transaction, so a residual near zero means the account
  // genuinely started there and nothing is missing.
  let recon = {};
  try { recon = JSON.parse(getSetting('recon_meta') || '{}'); } catch { /* none yet */ }
  const startedWithNothing = (id) => {
    const m = recon[id];
    return m ? Math.abs(m.residual) < 100 : false;
  };

  const rows = [];
  for (const a of accounts) {
    const key = limitKeyFor(a.subtype, cfg);
    if (!key) continue; // a taxable brokerage has no ceiling to track
    const quirks = quirksFor(a.institution_id);
    const patterns = taxYearPatterns(quirks);
    const all = contributionRows(a.id);
    const mine = all.filter((r) => String(taxYearOf(r, patterns)) === year);
    let afterTaxConverted = 0;
    if (key === 'workplace') {
      const perDay = new Map();
      for (const r of mine) perDay.set(r.date, round2((perDay.get(r.date) || 0) - r.amount));
      const conv = convertedByDate(conversionRows(a.id), [...perDay].map(([date, amount]) => ({ date, amount })), quirks.conversionLagDays);
      afterTaxConverted = round2([...conv.values()].reduce((x, y) => x + y, 0));
    }
    // Money that landed this year but counts against LAST year's limit — worth
    // showing, because otherwise the total looks smaller than the bank statement.
    const priorYear = all.filter((r) => taxYearOf(r, patterns) < Number(year));
    const ambiguous = mine.filter((r) => ambiguousWindow(r.date, r.name, patterns));
    const seen = {
      total: mine.reduce((s2, r) => s2 - r.amount, 0),
      n: mine.length,
      dates: new Set(mine.map((r) => r.date)).size,
      last: mine.map((r) => r.date).sort().pop() || null,
    };
    const adjustment = Number(cfg.adjustments[a.id] || 0);
    const limit = cfg.limits[key];

    // A workplace plan's sources, when entered, are the answer: pre-tax and
    // Roth are your deferrals, and all four are everything in. Without them the
    // feed's figure, less the after-tax money it saw converted, is only an upper
    // bound on your deferrals — it may hold the match and after-tax money too —
    // so it is never called over the deferral limit on its own (`mayBeOver`).
    const sources = key === 'workplace' ? workplaceSources(a.id, year) : null;
    let inAll; let total; let afterTax; let employerMatch = null;
    if (sources) {
      const s = (k) => Number(sources[k] || 0);
      total = round2(s('pretax') + s('roth'));
      afterTax = round2(s('after_tax'));
      employerMatch = sources.match == null ? null : round2(s('match'));
      inAll = round2(total + afterTax + (employerMatch || 0));
    } else {
      inAll = round2((seen.total || 0) + adjustment);
      afterTax = afterTaxConverted;
      total = round2(inAll - afterTaxConverted);
    }
    const overLimit = limit != null && total > limit + OVER_TOLERANCE;
    const boundOnly = key === 'workplace' && !sources;

    // The transaction feed's own start date. If it begins after January, every
    // contribution before it is invisible — which is a caveat, not a zero.
    const dataFrom = windowStmt.get(a.id)?.first || null;
    const blindStart = dataFrom && dataFrom > `${year}-01-01` && !startedWithNothing(a.id)
      ? dataFrom : null;
    // No rows at all — an account added by hand, or a linked one whose provider
    // sends no transactions. That is the same blindness as a short history taken
    // to its limit, and it must be read the same way: the whole year is invisible,
    // so the total is a floor of zero and not a contributed zero. `blindStart`
    // cannot carry it, because it comes from a MIN(date) that is null here, and
    // inventing a date for a feed that has none would be a fact this file cannot
    // support. Hence a flag of its own — the room shown is a ceiling either way.
    // Entered sources answer it: they come from the plan, not the feed.
    const noHistory = !dataFrom && !sources;

    // Pace: what the observed contributions imply for the rest of the year.
    // Measured over the window actually observed, not since January, or a
    // recordkeeper's short feed would read as "you stopped contributing".
    //
    // Only a stream of contributions can be extrapolated. One lump sum in
    // January is a decision, not a rate: projecting it forward would invent a
    // year of deposits nobody plans to make (and quote an IRA at triple its
    // limit). Fewer than three separate contribution dates → the projection is
    // simply what's already in.
    const from = blindStart || `${year}-01-01`;
    const observedDays = Math.max(1, daysBetween(from, asOf));
    // Paced on what counts against this limit — a mega backdoor's after-tax
    // stream would otherwise project a deferral "overrun" that isn't one.
    const share = inAll > 0 ? total / inAll : 1;
    const perDay = ((seen.total || 0) * share) / observedDays;
    const daysLeft = Math.max(0, daysBetween(asOf, `${year}-12-31`));
    const periodic = (seen.dates || 0) >= 3;
    const projected = periodic ? round2(total + perDay * daysLeft) : total;

    rows.push({
      accountId: a.id,
      name: a.name,
      institution: a.institution_name,
      subtype: a.subtype,
      currency: a.currency,
      balance: round2(a.balance_current),
      limitKey: bucketOf(key, a.subtype),
      limitLabel: LABELS[bucketOf(key, a.subtype)],
      shortLabel: SHORT[bucketOf(key, a.subtype)],
      limit,
      contributed: round2(seen.total || 0),
      adjustment: round2(adjustment),
      total,
      contributions: seen.n,
      lastContribution: seen.last || null,
      // Reported separately rather than hidden: "$7,000 of what you paid in
      // January was for last year" is exactly the sentence that resolves an
      // apparent over-contribution.
      priorYearTotal: round2(priorYear.reduce((s2, r) => s2 - r.amount, 0)),
      ambiguousTotal: round2(ambiguous.reduce((s2, r) => s2 - r.amount, 0)),
      remaining: limit == null ? null : round2(Math.max(0, limit - total)),
      pct: limit ? round2(Math.min(100, (total / limit) * 100)) : null,
      over: overLimit && !boundOnly,
      // The feed's upper bound passes the limit, but it may hold employer and
      // after-tax money: a question to answer with the plan's sources, not an
      // over-contribution.
      mayBeOver: overLimit && boundOnly,
      projected,
      periodic,
      onPaceToMax: limit == null || !periodic ? null : projected >= limit * 0.98,
      blindStart,
      noHistory,
      // Only workplace plans mix employer money into the same rows — and once
      // the sources are entered, the caveat has been answered.
      employerCaveat: boundOnly,
      sources,
      afterTax,
      afterTaxConverted,
      employerMatch,
      // Everything that went in, against the plan's total (415(c)) ceiling.
      allIn: inAll,
      // Entered sources that the feed has since overtaken: worth updating.
      feedAhead: sources && seen.total > inAll + OVER_TOLERANCE ? round2(seen.total - inAll) : null,
    });
  }

  // Accounts sharing one ceiling (two IRAs, say) are really one bucket — the
  // limit applies across them, so showing each at 40% would look like room that
  // isn't there.
  const buckets = new Map();
  for (const r of rows) {
    if (!r.limitKey) continue; // a SEP IRA: employer money only
    if (!buckets.has(r.limitKey)) {
      buckets.set(r.limitKey, {
        key: r.limitKey, label: r.limitLabel, shortLabel: r.shortLabel, limit: r.limit, currency: r.currency,
        total: 0, accounts: [], anyBlind: false, anyNoHistory: false,
      });
    }
    const b = buckets.get(r.limitKey);
    b.total = round2(b.total + r.total);
    b.accounts.push(r);
    // Either kind of blindness demotes the whole bucket: accounts sharing one
    // ceiling share the total, so one unreadable account makes that total a floor.
    b.anyBlind = b.anyBlind || !!r.blindStart || r.noHistory;
    b.anyNoHistory = b.anyNoHistory || r.noHistory;
    b.priorYearTotal = round2((b.priorYearTotal || 0) + r.priorYearTotal);
    b.afterTaxConverted = round2((b.afterTaxConverted || 0) + (r.afterTaxConverted || 0));
    b.afterTax = round2((b.afterTax || 0) + (r.afterTax || 0));
    b.employerMatch = r.employerMatch == null && b.employerMatch == null ? null : round2((b.employerMatch || 0) + (r.employerMatch || 0));
    b.allIn = round2((b.allIn || 0) + (r.allIn || 0));
    b.ambiguousTotal = round2((b.ambiguousTotal || 0) + r.ambiguousTotal);
  }
  const matchSetting = buckets.has('workplace') ? profileMatch() : null;
  for (const b of buckets.values()) {
    b.remaining = b.limit == null ? null : round2(Math.max(0, b.limit - b.total));
    b.pct = b.limit ? round2(Math.min(100, (b.total / b.limit) * 100)) : null;
    if (isWorkplaceBucket(b.key)) {
      // Only deferrals someone has stated can make an over-contribution: if the
      // plans with entered sources pass the limit on their own, the rest can
      // only add to it. A total that passes only with feed bounds in it is a
      // question, not a finding.
      const stated = b.accounts.filter((a) => a.sources);
      const statedTotal = round2(stated.reduce((s, a) => s + a.total, 0));
      b.sourcesKnown = stated.length === b.accounts.length;
      b.over = b.limit != null && statedTotal > b.limit + OVER_TOLERANCE;
      b.mayBeOver = !b.over && b.limit != null && b.total > b.limit + OVER_TOLERANCE;
      // The match: the dollars entered for this year are the truth. With none
      // entered, an estimate from the profile, said to be one. It joins
      // everything-in only when every plan's sources are entered (a feed
      // figure may already hold the match) and it is a figure rather than an
      // upper bound (a capped formula with no pay to cap it by: that would
      // shrink the room left under the total limit by money that may never
      // come). An estimate alone never makes the total over its limit: that is
      // a finding about entered money.
      b.matchEstimated = false;
      b.matchUpperBound = false;
      let estimatedIn = 0;
      if (!b.accounts.some((a) => a.sources?.match != null)) {
        const deferrals = round2(stated.reduce((s, a) => s + a.total, 0));
        // FinStore has no pay figure, so a cap can't be applied yet.
        const est = estimateMatch(matchSetting, { deferrals, pay: null });
        if (est != null) {
          b.employerMatch = est.amount;
          b.matchEstimated = true;
          b.matchUpperBound = est.upperBound;
          if (b.sourcesKnown && !est.upperBound) { b.allIn = round2(b.allIn + est.amount); estimatedIn = est.amount; }
        }
      }
      // 415(c) doesn't cover a 457(b): its own deferral limit is its only one.
      b.totalLimit = b.key === 'workplace' ? cfg.limits.workplace_total : null;
      b.totalOver = b.totalLimit != null && b.allIn - estimatedIn > b.totalLimit + OVER_TOLERANCE;
      // The match as a share of deferrals, for display. Only from a match that
      // is known: an upper bound (a capped formula with no pay figure) has none.
      b.matchPct = b.sourcesKnown && b.employerMatch != null && !b.matchUpperBound && b.total > 0
        ? round2((b.employerMatch / b.total) * 100) : null;
    } else {
      b.over = b.limit != null && b.total > b.limit + OVER_TOLERANCE;
      b.mayBeOver = false;
    }
    b.projected = round2(b.accounts.reduce((s, a) => s + a.projected, 0));
  }

  return {
    year: cfg.year,
    limitYear: cfg.limitYear,
    limits: cfg.limits,
    // Whether this year's limits are published, and which are missing. An
    // unpublished year shows no limit it does not have; the person can enter
    // their own figures (limits.js, /api/limits).
    limitsPublished: limitsInfo.published,
    limitsMissing: limitsInfo.missing.filter((k) => k.startsWith('US.')),
    limitsUnfilled: limitsInfo.unfilled.filter((k) => k.startsWith('US.')),
    limitFigures: limitsInfo.figures.US,
    hsaFamily: cfg.hsaFamily,
    asOf,
    daysLeftInYear: Math.max(0, daysBetween(asOf, `${cfg.year}-12-31`)),
    buckets: [...buckets.values()],
    accounts: rows,
    // Nothing tax-advantaged linked yet is a legitimate state, and the UI should
    // say that rather than render an empty grid.
    tracked: rows.length,
  };
}
