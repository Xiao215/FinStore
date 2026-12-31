import db, { getSetting, setSetting } from './db.js';
import { round2, today, daysBetween, isIsoDate } from './analytics.js';
import { badRequest } from './errors.js';
import { flowRows } from './flows.js';
import { limitValue, limitsStatus, latestPublishedYear, defaultYear } from './limits.js';

// Canadian registered accounts: TFSA, RRSP, FHSA, RESP.
//
// The US side of this question (retirement.js) can largely answer itself, because
// an IRA's ceiling is the same number for everyone. None of these four are. Room
// here is a running balance the CRA keeps per person: it accrues while you are
// eligible, it is spent by everything you have ever contributed, and for the RRSP
// it turns on an earned-income figure that appears in no bank feed. There is no
// arithmetic on transactions that recovers it.
//
// So the module has exactly two modes, and the difference between them is stated
// on every figure it returns:
//   1. You have copied the figure off your Notice of Assessment or CRA My
//      Account. Room is then that number, plus the annual amounts that have
//      accrued since, less everything contributed over the window that figure
//      speaks for — which starts on January 1 of its year, not on the day it
//      happens to be dated. See `windowFrom` below.
//   2. You have not. The TFSA gets the accumulated-since-2009 total, labelled as
//      the upper bound it is, and the RRSP, FHSA and RESP say they do not know
//      and name the line to copy. Over-contributing costs 1% a month, so a
//      plausible-looking invented number is the most expensive thing this file
//      could produce.

// ---------- published limits ----------

// The yearly figures (TFSA annual limit, RRSP dollar limit, FHSA limits) are
// data, one file per year, read through limits.js. A year whose figures are not
// published yet says so rather than silently inheriting the previous year's
// number, which is how someone over-contributes on a figure this file made up;
// the person can enter the figure themselves once the CRA announces it, and
// theirs is used from then on.

const TFSA_FIRST_YEAR = 2009;
const tfsaAnnual = (y) => limitValue('CA', y, 'tfsaAnnual');

// New RRSP room is 18% of the PRIOR year's earned income, capped at the dollar
// maximum for the year. The percentage (fixed in the Income Tax Act) and the cap
// are the parts FinStore can state; the earned income is the part it cannot.
// The CRA publishes the cap a year in advance, so it is often known before the
// rest of a year's figures.
const RRSP_RATE = 0.18;

// FHSA room is flat, which makes it the one bucket whose accrual FinStore could
// compute — except that it only accrues once the first account is opened, and the
// opening date is not in the account record either. Only one year of unused room
// carries forward, and the law caps that at $8,000.
const FHSA_CARRY_FORWARD_MAX = 8000;
const fhsaFigures = (y) => ({ annual: limitValue('CA', y, 'fhsaAnnual'), lifetime: limitValue('CA', y, 'fhsaLifetime') });

const CA_LABEL = { tfsaAnnual: 'TFSA annual limit', rrspDollarLimit: 'RRSP dollar limit', fhsaAnnual: 'FHSA annual limit', fhsaLifetime: 'FHSA lifetime limit' };
// Which yearly figures each bucket reads, so a card names only what it lacks.
const BUCKET_FIGURES = { tfsa: ['tfsaAnnual'], rrsp: ['rrspDollarLimit'], fhsa: ['fhsaAnnual', 'fhsaLifetime'], resp: [] };

// RESP has no annual contribution limit at all; the cap is per beneficiary for
// their lifetime, across every RESP anyone has opened for them.
const RESP = { lifetime: 50000, grantOnFirst: 2500, grantPerYear: 500, grantLifetime: 7200 };

// ---------- which accounts these are ----------

const BUCKETS = {
  tfsa: { label: 'TFSA', long: 'TFSA — tax-free savings account' },
  rrsp: { label: 'RRSP', long: 'RRSP — registered retirement savings plan' },
  fhsa: { label: 'FHSA', long: 'FHSA — first home savings account' },
  resp: { label: 'RESP', long: 'RESP — registered education savings plan' },
};
const BUCKET_ORDER = ['tfsa', 'rrsp', 'fhsa', 'resp'];

// Manually added accounts carry these subtypes exactly (see MANUAL_KINDS), so an
// account someone typed in is detected the same way a linked one is.
const SUBTYPE_BUCKET = { tfsa: 'tfsa', rrsp: 'rrsp', fhsa: 'fhsa', resp: 'resp' };

// Plaid has no subtype for a Canadian registration: most brokers come back as
// `brokerage`, and the only place the registration appears is the account name —
// "ACME Direct Investing TFSA", "ACME Individual RRSP". Matching on names is
// a bad habit in general, but these four acronyms mean one thing each in Canadian
// banking, and the alternative is telling someone their TFSA does not exist while
// it sits on the Accounts page.
const NAME_HINTS = [[/\btfsa\b/i, 'tfsa'], [/\brrsp\b/i, 'rrsp'], [/\bfhsa\b/i, 'fhsa'], [/\bresp\b/i, 'resp']];

export function bucketFor(subtype, name) {
  const s = (subtype || '').toLowerCase().trim();
  if (SUBTYPE_BUCKET[s]) return SUBTYPE_BUCKET[s];
  for (const [re, key] of NAME_HINTS) if (re.test(name || '')) return key;
  return null;
}

// ---------- the figure only the CRA has ----------

function savedConfig() {
  try { return JSON.parse(getSetting('registered_config') || '{}'); } catch { return {}; /* corrupt → defaults */ }
}

export function getConfig({ asOf = today() } = {}) {
  const saved = savedConfig();
  const startingRoom = {};
  for (const key of BUCKET_ORDER) {
    const r = saved.startingRoom?.[key];
    if (r && Number.isFinite(Number(r.amount))) startingRoom[key] = { amount: round2(Number(r.amount)), asOf: r.asOf };
  }
  // A year saved before it was range-checked (300000) would break every read.
  const y = Number(saved.year);
  return {
    year: Number.isInteger(y) && y >= TFSA_FIRST_YEAR && y <= 2100 ? y : defaultYear(asOf),
    startingRoom,
    limitsVerifiedThrough: latestPublishedYear(),
  };
}

export function saveConfig(patch = {}) {
  if (patch == null || typeof patch !== 'object' || Array.isArray(patch)) throw badRequest('Send an object.');
  if (patch.startingRoom != null && (typeof patch.startingRoom !== 'object' || Array.isArray(patch.startingRoom))) {
    throw badRequest('startingRoom must be an object.');
  }
  const cur = getConfig();
  // The year is stored only when someone actually chose one. Writing back the
  // calendar year getConfig defaults to would pin the card to the year the first
  // room figure was saved, and next January it would still be reporting this one.
  // Sending null unpins it (back to the calendar year); leaving it out keeps it.
  const pinned = 'year' in patch ? patch.year : savedConfig().year;
  const next = { startingRoom: { ...cur.startingRoom } };
  for (const [key, v] of Object.entries(patch.startingRoom || {})) {
    if (!Object.hasOwn(BUCKETS, key)) throw badRequest(`Unknown account type "${key}".`);
    // Clearing the box has to lead back to "not known". A number typed by mistake
    // that can only be replaced by another number is worse than no number, because
    // everything below it then reads as fact.
    if (v == null) { delete next.startingRoom[key]; continue; }
    if (typeof v !== 'object' || Array.isArray(v)) throw badRequest(`Room for ${BUCKETS[key].label} must be { amount, asOf }.`);
    if (v.amount == null || v.amount === '') { delete next.startingRoom[key]; continue; }
    const amount = typeof v.amount === 'boolean' ? NaN : Number(v.amount);
    if (!Number.isFinite(amount) || amount < 0) throw badRequest(`Room for ${BUCKETS[key].label} must be zero or more.`);
    if (v.asOf != null && v.asOf !== '' && !isIsoDate(v.asOf)) throw badRequest('The date is a real day, written YYYY-MM-DD.');
    const date = v.asOf || today();
    if (date < `${TFSA_FIRST_YEAR}-01-01`) throw badRequest(`The date must be in ${TFSA_FIRST_YEAR} or later.`);
    if (date > today()) throw badRequest('A notice of assessment can’t be dated in the future.');
    next.startingRoom[key] = { amount: round2(amount), asOf: date };
  }
  if (pinned != null && pinned !== '') {
    const y = Number(pinned);
    if (!Number.isInteger(y) || y < TFSA_FIRST_YEAR || y > 2100) throw badRequest(`Year must be a year from ${TFSA_FIRST_YEAR} to 2100.`);
    next.year = Number(pinned);
  }
  setSetting('registered_config', JSON.stringify(next));
  return getConfig();
}

// ---------- contributions, and which year they belong to ----------

// Read from each row's flow (flows.js), with Plaid's sign kept: money in is
// negative, money out positive. Only a `contribution` spends room; a direct
// transfer from another registered account is `rollover_conversion` and does
// not. Withdrawals are read as well as contributions, which retirement.js has no
// need to do — a TFSA withdrawal changes next year's room and is the rule people
// get wrong most often.

/**
 * The 60th day of a year — the last day an RRSP contribution can be applied to
 * the previous tax year. March 1 in most years, February 29 in a leap year, and
 * the CRA moves it to the next business day when it lands on a weekend. Weekends
 * are honoured here; statutory holidays are not, because the ones that could
 * collide are provincial, and a deadline that differed by province would be
 * a worse answer than one that is occasionally a day early.
 */
export function rrspDeadline(year) {
  const d = new Date(Date.UTC(year, 0, 60));
  const day = d.getUTCDay();
  if (day === 6) d.setUTCDate(d.getUTCDate() + 2);
  if (day === 0) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

const EXPLICIT_YEAR = /\bfor\s+(20\d\d)\b/i;

/**
 * Which tax year a contribution counts against.
 *
 * TFSA, FHSA and RESP room is spent in the calendar year the money moves, full
 * stop. The RRSP is the exception every Canadian knows about and no bank feed
 * labels: a contribution in the first 60 days of a year can be deducted against
 * the year before, and the February RRSP rush means a large share of them are.
 * Counted against the prior year by default, and reported separately, because
 * "C$8,000 of what you paid in February was for last year" is exactly the
 * sentence that resolves an apparent over-contribution.
 */
export function taxYearOf(row, bucket) {
  const landed = Number(row.date.slice(0, 4));
  // Only the RRSP has a choice to make, so only there does "for 2025" in the
  // description decide it — and only between the two years it could be: this
  // one, or last year for money that landed inside the 60-day window.
  if (bucket !== 'rrsp') return landed;
  const inWindow = row.date <= rrspDeadline(landed);
  const explicit = (row.name || '').match(EXPLICIT_YEAR);
  if (explicit) {
    const y = Number(explicit[1]);
    if (y === landed || (y === landed - 1 && inWindow)) return y;
  }
  return inWindow ? landed - 1 : landed;
}

// ---------- status ----------

const yearsFrom = (from, to) => Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);

// Cumulative TFSA room for someone eligible every year since 2009 who has never
// contributed. This is the ONLY number in the file that gets shown without the
// user having told FinStore anything, and it is shown as a ceiling with the
// assumptions attached — it is wrong for anyone who arrived in Canada later,
// turned 18 later, or has ever put a dollar in.
//
// A year whose annual amount is not known (not published yet, and not entered)
// is left out and named in `missing`, never filled from the year before: the
// total is then lower than the real ceiling, which is the safe direction to be
// wrong in, and the card says which year is missing.
function tfsaAccumulated(year) {
  const all = yearsFrom(TFSA_FIRST_YEAR, year);
  const years = all.filter((y) => tfsaAnnual(y) != null);
  return {
    total: round2(years.reduce((s, y) => s + tfsaAnnual(y), 0)),
    through: years[years.length - 1] ?? null,
    missing: all.filter((y) => tfsaAnnual(y) == null),
  };
}

const listYears = (ys) => (ys.length > 1 ? `${ys.slice(0, -1).join(', ')} and ${ys[ys.length - 1]}` : String(ys[0]));

/**
 * The first day of the window contributions are counted over.
 *
 * A CRA room figure is a statement about the START of a year, never about the day
 * it was printed: My Account states TFSA and FHSA room as of January 1, and the
 * Notice of Assessment states "available contribution room for <year>". So the
 * count runs from January 1 of the year on the figure, whatever day of that year
 * the figure carries — a notice of assessment is dated when it is issued, and
 * counting from the printed date would silently drop everything paid in between
 * January and that day. That is room already spent, reported as room still there,
 * which is the one mistake in this file that costs 1% a month.
 *
 * The RESP is the exception, because nobody publishes RESP room: that figure comes
 * off a promoter's statement, which is a running total true on the day it was
 * produced. There the printed date really is the start of the window.
 *
 * With no figure entered the TFSA reaches back to 2009, because its room does, and
 * the rest reach back to January, which is as far as their annual amounts go.
 */
export function windowFrom(key, start, year) {
  if (!start) return key === 'tfsa' ? `${TFSA_FIRST_YEAR}-01-01` : `${year}-01-01`;
  if (key === 'resp') return start.asOf;
  return `${start.asOf.slice(0, 4)}-01-01`;
}

const money = (n) => `C$${Math.round(n).toLocaleString('en-US')}`;
const longDate = (d) => new Date(`${d}T12:00:00`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });

// Exactly where to look, per bucket, when FinStore has nothing to go on. Naming
// the document and the line is the difference between a dead end and a two-minute
// errand.
const WHERE_TO_LOOK = {
  tfsa: 'Sign in to CRA My Account and open the TFSA tab — it states your contribution room as of January 1. Your Notice of Assessment does not carry it.',
  rrsp: 'Your Notice of Assessment has an RRSP Deduction Limit Statement; the line you want is “Available contribution room for {year}”, at the bottom of it. CRA My Account shows the same figure under RRSP.',
  fhsa: 'CRA My Account shows your FHSA participation room for {year} under the FHSA tab. Recent Notices of Assessment carry it too, once you have opened an FHSA.',
  resp: 'The CRA does not report RESP room anywhere. What has been contributed for a beneficiary is on the statement from your RESP promoter, and it counts across every RESP anyone has opened for that child.',
};

/**
 * Where the Canadian registered accounts stand.
 *
 * `asOf` exists so tests can stand anywhere in the year, the same reason
 * budgetStatus and contributionStatus take one.
 */
export function registeredStatus({ asOf = today() } = {}) {
  const cfg = getConfig({ asOf });
  const year = Number(cfg.year);
  const figures = limitsStatus(year);
  const verified = figures.published;
  const verifiedThrough = figures.latestPublished;
  // CA figures with no value at all, published or entered: "CA.tfsaAnnual".
  const unfilled = new Set(figures.unfilled.filter((k) => k.startsWith('CA.')).map((k) => k.slice(3)));
  const fhsa = fhsaFigures(year);

  // Contribution room belongs to the person, so an account they marked as not
  // theirs (left out of net worth: a parent's or a partner's plan they can
  // see) is not counted against it.
  //
  // Every currency, not only CAD: a brokerage's USD side of a TFSA or RRSP is a
  // separate account in the feed, and money put in there spends the same room.
  // Its contributions are kept in its own currency and named on the card rather
  // than converted, because room is spent at the exchange rate on the day and
  // FinStore has no historical rates — see `foreign` below.
  const accountRows = db.prepare(`
    SELECT a.id, a.name, a.subtype, a.currency, a.balance_current, i.institution_name, i.is_manual
    FROM accounts a JOIN items i ON i.id = a.item_id
    WHERE a.type = 'investment' AND a.include_in_net_worth != 0
    ORDER BY a.balance_current DESC`).all();

  // The RRSP window runs to the 60th day of NEXT year, because a contribution
  // made then can still be designated for this one.
  const rowsIn = (id, flows, from, to) => flowRows(id, { flows, from, to })
    .map((r) => ({ date: r.date, name: r.name, amount: -r.moneyIn, flow: r.flow }));
  const historyStmt = db.prepare('SELECT COUNT(*) AS n, MIN(date) AS first FROM investment_transactions WHERE account_id = ?');
  // Everything the feed has ever shown going IN, at any date. A first transaction
  // dated inside the counting window means one of two very different things, and
  // this is what tells them apart: an account holding far more than it was ever
  // seen to receive has a feed that starts late, while an account holding about
  // what it received is simply one that was opened this year. Without the
  // distinction every account opened this year is accused of hiding history, and
  // every finding that needs a complete total goes quiet for no reason.
  const everIn = (id) => flowRows(id, { flows: ['contribution', 'in_kind', 'rollover_conversion', 'internal_transfer', 'income'] })
    .reduce((s, r) => s + Math.max(0, r.moneyIn), 0);

  // Money moved from an RRSP into an FHSA is a tax-free transfer, but unlike
  // every other one here it DOES use FHSA room (and the $40,000 lifetime
  // limit): the CRA counts it as a contribution that just isn't deductible.
  // flows.js pairs both legs as rollover_conversion; the RRSP's leg out is
  // what tells this one apart from an FHSA moved between institutions.
  const rrspOuts = accountRows.filter((a) => bucketFor(a.subtype, a.name) === 'rrsp')
    .flatMap((a) => flowRows(a.id, { flows: ['rollover_conversion'] }).map((r) => ({ ...r, acctCurrency: a.currency })))
    .filter((r) => r.moneyIn < 0)
    .map((r) => ({ date: r.date, amount: -r.moneyIn, currency: r.currency || r.acctCurrency, used: false }));
  const fromRrsp = (r, acctCurrency) => {
    if (!(r.amount < 0)) return false;
    const cur = r.currency || acctCurrency;
    const hit = rrspOuts.find((o) => !o.used && o.currency === cur
      && Math.abs(o.amount + r.amount) < 0.01 && Math.abs(daysBetween(o.date, r.date)) <= 5);
    if (!hit) return false;
    hit.used = true;
    return true;
  };

  const accounts = [];
  for (const a of accountRows) {
    const key = bucketFor(a.subtype, a.name);
    if (!key) continue; // a CAD non-registered brokerage has no room to track

    const rawStart = cfg.startingRoom[key];
    // A CRA room notice dated in a later year cannot speak for an earlier year.
    const start = rawStart && Number(rawStart.asOf.slice(0, 4)) <= year ? rawStart : null;
    const from = windowFrom(key, start, year);
    const to = key === 'rrsp' ? rrspDeadline(year + 1) : `${year}-12-31`;

    const history = historyStmt.get(a.id);
    // No transaction rows at all — a hand-added account, or a linked one whose
    // provider sends none. Reporting zero contributed would tell someone they
    // have room they may already have spent, which is the one error in this file
    // that costs money. It reports "not known" instead.
    const blind = !history.n;
    // A feed that starts after the window does is the same problem, one degree
    // weaker: plenty of providers report only 90 days, so everything paid in
    // before the feed begins is invisible and the visible total is a floor rather
    // than the total. retirement.js reads its US accounts the same way. The
    // contributions that ARE visible still count — hiding them would understate
    // what has been spent — but nothing here may be read as the whole of it.
    // Half again plus a thousand is slack for market growth on money that did
    // arrive inside the window — deliberately generous, because calling a
    // complete feed incomplete costs a finding while the reverse costs a wrong
    // number, and only one of those is worth being wrong about.
    const unexplained = a.balance_current > everIn(a.id) * 1.5 + 1000;
    const shortHistory = !blind && history.first > from && unexplained;

    const rows = blind ? [] : rowsIn(a.id, ['contribution', 'withdrawal', 'in_kind'], from, to);
    if (key === 'fhsa' && !blind) {
      rows.push(...rowsIn(a.id, ['rollover_conversion'], from, to).filter((r) => fromRrsp(r, a.currency)).map((r) => ({ ...r, flow: 'contribution' })));
      rows.sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));
    }
    const inflow = rows.filter((r) => r.flow === 'contribution');
    // A contribution designated for a year still to come would not have spent
    // this year's room yet, so it is left out rather than counted early.
    const counted = inflow.filter((r) => taxYearOf(r, key) <= year);
    const thisYear = counted.filter((r) => taxYearOf(r, key) === year);
    const windowYear = Number(from.slice(0, 4));
    const priorYear = inflow.filter((r) => taxYearOf(r, key) < windowYear);
    // What comes off the room: contributions for the tax years the room figure
    // speaks for, which start with the year the window opens in. An RRSP
    // contribution in the first 60 days of that year was for the year before:
    // it spent the earlier year's room, and the CRA's figure for this year
    // already reflects it. Subtracting it again took it off the wrong year.
    const spent = counted.filter((r) => taxYearOf(r, key) >= windowYear);
    const withdrawals = rows.filter((r) => r.flow === 'withdrawal');
    // Shares moved in rather than cash. From another registered account that is
    // a transfer and spends nothing; from a taxable one it is a contribution at
    // market value. The feed can't say which, so it is named, not counted.
    const inKind = rows.filter((r) => r.flow === 'in_kind' && r.amount < 0 && r.date.slice(0, 4) === String(year));
    // Contributions between January 1 and the day an RRSP notice was issued. The
    // notice states room FOR the year, so they are subtracted with everything
    // else — but the CRA may already have taken them off when it produced the
    // figure, and no bank feed says which. Kept as a total of its own so the card
    // can name the amount that hangs on it rather than pick a side in silence.
    const beforeNotice = key === 'rrsp' && start && start.asOf > from
      ? spent.filter((r) => r.date <= start.asOf) : [];

    accounts.push({
      accountId: a.id,
      name: a.name,
      institution: a.institution_name,
      subtype: a.subtype,
      currency: a.currency,
      balance: round2(a.balance_current),
      bucket: key,
      manual: !!a.is_manual,
      // Detected off the name rather than the subtype: worth surfacing, because a
      // "TFSA" in a nickname on a taxable account would land the account here.
      byName: !SUBTYPE_BUCKET[(a.subtype || '').toLowerCase().trim()],
      unknownContributions: blind,
      // The feed starts after the window does, so this account's total is a floor.
      partialHistory: shortHistory,
      contributed: blind ? null : round2(spent.reduce((s, r) => s - r.amount, 0)),
      thisYear: blind ? null : round2(thisYear.reduce((s, r) => s - r.amount, 0)),
      priorYearTotal: blind ? null : round2(priorYear.reduce((s, r) => s - r.amount, 0)),
      contributions: counted.length,
      lastContribution: counted.map((r) => r.date).sort().pop() || null,
      withdrawnThisYear: blind ? null : round2(withdrawals.filter((r) => r.date.slice(0, 4) === String(year)).reduce((s, r) => s + r.amount, 0)),
      // Taken out in an earlier year of the window, so already back as room by
      // January 1 of this one. Only the TFSA works this way.
      withdrawnBefore: blind ? null : round2(withdrawals.filter((r) => r.date.slice(0, 4) < String(year)).reduce((s, r) => s + r.amount, 0)),
      beforeNotice: blind ? null : round2(beforeNotice.reduce((s, r) => s - r.amount, 0)),
      inKindThisYear: blind ? null : round2(inKind.reduce((s, r) => s - r.amount, 0)),
      historyFrom: history.first || null,
      countedFrom: from,
    });
  }

  const buckets = [];
  for (const key of BUCKET_ORDER) {
    const mine = accounts.filter((a) => a.bucket === key);
    if (!mine.length) continue;

    const rawStart = cfg.startingRoom[key] || null;
    const start = rawStart && Number(rawStart.asOf.slice(0, 4)) <= year ? rawStart : null;
    const startYear = start ? Number(start.asOf.slice(0, 4)) : null;
    const countedFrom = windowFrom(key, start, year);
    // Two ways of being unable to see contributions, and they need separating:
    // an account with no feed at all contributes nothing to the totals below,
    // while one whose feed starts late contributes what it can see. Either way
    // every figure on the card stops being a fact and becomes a bound.
    const blindAccounts = mine.filter((a) => a.unknownContributions);
    const shortAccounts = mine.filter((a) => a.partialHistory);
    const partial = blindAccounts.length > 0;
    // Accounts held in another currency: their contributions spent C$ room at
    // the rate on the day, which FinStore does not have. They are listed in their
    // own currency and kept out of the C$ totals, which become a floor.
    const foreign = mine.filter((a) => a.currency !== 'CAD' && !a.unknownContributions);
    const foreignSpent = foreign.filter((a) => a.contributed > 0);
    const floorOnly = partial || shortAccounts.length > 0 || foreignSpent.length > 0;
    const known = mine.filter((a) => !a.unknownContributions && a.currency === 'CAD');
    const contributed = round2(known.reduce((s, a) => s + a.contributed, 0));
    const thisYearTotal = round2(known.reduce((s, a) => s + a.thisYear, 0));
    const priorYearTotal = round2(known.reduce((s, a) => s + a.priorYearTotal, 0));
    const withdrawnThisYear = round2(known.reduce((s, a) => s + a.withdrawnThisYear, 0));
    const returned = key === 'tfsa' ? round2(known.reduce((s, a) => s + a.withdrawnBefore, 0)) : 0;
    const beforeNoticeTotal = round2(known.reduce((s, a) => s + a.beforeNotice, 0));

    const caveats = [];
    // The person's own figures in the caveats, as written there, so the page
    // blurs those and not the published ones beside them (web/src/ui.jsx Mine).
    const yours = [];
    const own = (n) => { const shown = money(n); yours.push(shown); return shown; };
    let limit = null;
    let basis = null;        // where `limit` came from: noa | accumulated | null
    let unknown = false;     // FinStore cannot state room at all
    let upperBound = false;  // the figure shown is a ceiling, not your room
    let accrued = 0;
    let accruedYears = [];
    let stale = false;
    let missingYears = [];      // TFSA years whose annual amount nobody has given FinStore

    if (start) {
      basis = 'noa';
      accruedYears = yearsFrom(startYear + 1, year);
      // Only the TFSA's room stacks year on year without condition, which makes it
      // the only one a figure from an earlier year can be carried forward safely.
      //
      // The FHSA looks like it should qualify and does not: only ONE year of
      // unused room carries forward, so room in a later year depends on what was
      // contributed in each year since — three years of $8,000 added to an old
      // figure would invent room the CRA never granted. The RRSP needs an earned
      // income FinStore cannot see. The RESP needs nothing, because its cap is a
      // lifetime one and an old figure is still the right figure.
      if (key === 'tfsa') {
        accrued = round2(accruedYears.reduce((s, y) => s + (tfsaAnnual(y) || 0), 0));
        missingYears = accruedYears.filter((y) => tfsaAnnual(y) == null);
      } else if (key !== 'resp' && accruedYears.length) {
        stale = true;
      }
      limit = round2(start.amount + accrued);
    } else if (key === 'tfsa') {
      const acc = tfsaAccumulated(year);
      basis = 'accumulated';
      upperBound = true;
      limit = acc.total;
      missingYears = acc.missing;
    } else {
      unknown = true;
    }

    // Every contribution in the window is subtracted below, including any that
    // went back in after a withdrawal — so the room that withdrawal freed has to
    // be added, or re-contributing it reads as an over-contribution.
    if (limit != null && returned > 0) limit = round2(limit + returned);

    if (floorOnly) upperBound = true;

    const remaining = limit == null ? null : round2(Math.max(0, limit - contributed));
    const annual = key === 'tfsa' ? tfsaAnnual(year)
      : key === 'fhsa' ? fhsa.annual
        : null;

    // ---- the plain-English small print, rendered verbatim by the UI ----

    const lacking = BUCKET_FIGURES[key].filter((f) => unfilled.has(f));
    if (!verified) {
      caveats.push(`FinStore's published figures were last checked for ${verifiedThrough}. The CRA's figures for ${year} are not all in FinStore yet${
        lacking.length ? `: the ${lacking.map((f) => CA_LABEL[f]).join(' and ')} for ${year} ${lacking.length > 1 ? 'are' : 'is'} missing. Enter ${lacking.length > 1 ? 'them' : 'it'} under the yearly limits once the CRA publishes ${lacking.length > 1 ? 'them' : 'it'}` : ''}. Check every limit on this card against the CRA until then.`);
    } else if (lacking.length) {
      caveats.push(`FinStore doesn't have the ${lacking.map((f) => CA_LABEL[f]).join(' and ')} for ${year}. Enter ${lacking.length > 1 ? 'them' : 'it'} under the yearly limits.`);
    }
    if (missingYears.length) {
      caveats.push(`The TFSA annual limit for ${listYears(missingYears)} isn't in FinStore yet, so ${missingYears.length > 1 ? 'those years add' : 'that year adds'} nothing to the room above: your real room is likely higher. Enter it under the yearly limits once the CRA publishes it.`);
    }

    if (key === 'tfsa') {
      caveats.push('Money taken out of a TFSA does not free up room until January 1 of the following year. Putting it back in the same year is an over-contribution, and the CRA charges 1% a month on the excess.');
      if (returned > 0) {
        caveats.push(`${own(returned)} taken out before ${year} has come back as room and is included in the figure above.`);
      }
      if (withdrawnThisYear > 0) {
        caveats.push(`${own(withdrawnThisYear)} came out this year. That room returns on January 1, ${year + 1} — it is not part of the figure above.`);
      }
      if (basis === 'accumulated') {
        const span = missingYears.length ? `every known annual amount from ${TFSA_FIRST_YEAR} to ${year} added up` : `every annual amount from ${TFSA_FIRST_YEAR} to ${year} added up`;
        caveats.push(`${money(limit - returned)} is the most anyone could have: ${span}. It assumes you were a Canadian resident and 18 or older in every one of those years and have never contributed to a TFSA. If any of that is not true, your room is lower.`);
      }
    }

    if (key === 'rrsp') {
      const cap = limitValue('CA', year, 'rrspDollarLimit');
      caveats.push(`New RRSP room each year is 18% of the previous year's earned income, up to ${cap ? money(cap) : 'the annual dollar maximum'} for ${year}. Earned income is not in a bank feed, so FinStore never works this out itself.`);
      caveats.push(`A contribution made on or before ${longDate(rrspDeadline(year + 1))} can be applied to ${year}. Contributions in that window are counted here against the earlier year; if you designated yours for the later one, the split below will differ from your return.`);
      caveats.push('A workplace pension reduces this room through your pension adjustment. That is already inside the CRA figure and cannot be recovered from bank data.');
      if (priorYearTotal > 0) {
        const wy = Number(countedFrom.slice(0, 4));
        caveats.push(`${own(priorYearTotal)} arrived in the first 60 days of ${wy} and is counted against ${wy - 1}, so it is not taken off the room above: it spent ${wy - 1}'s room, and the CRA's figure for ${wy} already reflects it.`);
      }
      const spousal = mine.filter((a) => /spousal/i.test(a.name));
      if (spousal.length) {
        caveats.push(`${spousal.map((a) => a.name).join(', ')} looks like a spousal plan. Contributions to a spousal RRSP come out of the contributor's room, not the annuitant's.`);
      }
    }

    if (key === 'fhsa') {
      if (fhsa.annual != null && fhsa.lifetime != null) {
        caveats.push(`${money(fhsa.annual)} a year and ${money(fhsa.lifetime)} over the life of the account. Only one year of unused room carries forward, so the most that can go in during any single year is ${money(fhsa.annual + Math.min(fhsa.annual, FHSA_CARRY_FORWARD_MAX))} — unused room does not keep stacking the way TFSA room does.`);
      } else {
        caveats.push(`Only one year of unused FHSA room carries forward, at most ${money(FHSA_CARRY_FORWARD_MAX)} — unused room does not keep stacking the way TFSA room does.`);
      }
      caveats.push('Room starts accruing when you open your first FHSA, not when you turn 18, and the participation period ends 15 years later, at the end of the year you turn 71, or the year after your first qualifying withdrawal — whichever comes first.');
    }

    if (key === 'resp') {
      caveats.push(`${money(RESP.lifetime)} for the lifetime of each beneficiary, counted across every RESP anyone has opened for them. There is no annual contribution limit.`);
      caveats.push(`The Canada Education Savings Grant matches 20% of the first ${money(RESP.grantOnFirst)} contributed for a beneficiary each year — ${money(RESP.grantPerYear)} a year, ${money(RESP.grantLifetime)} over their lifetime. One year of unused grant room carries forward.`);
    }

    // `whereToLook` is a field of its own rather than another caveat: it is an
    // instruction, not a condition on a number, and the card gives it a line
    // where the missing figure would have been.

    if (basis === 'noa') {
      // The window is spelled out here as well as under the figure, because the
      // difference between "as of the date you gave" and "from January 1 of that
      // year" is invisible until it is written down, and it is the difference
      // between counting a February contribution and missing it.
      const held = key === 'resp'
        ? 'It is read as your room on that date, and everything paid in since is counted against it.'
        : `It is read as your room at the start of ${startYear}${accrued > 0 ? `, with the ${accruedYears.join(' and ')} annual ${accruedYears.length > 1 ? 'amounts' : 'amount'} (${money(accrued)}) added on top` : ''}, and everything paid in from January 1, ${startYear} onwards is counted against it — including anything that went in before the date printed on it.`;
      caveats.push(`Starting from ${own(start.amount)}, the figure you entered as of ${longDate(start.asOf)}. ${held}`);
      caveats.push('The CRA figure is only as current as what your issuers had filed when it was produced. Contributions made late in a year are often missing from it.');
      if (key === 'rrsp' && beforeNoticeTotal > 0) {
        caveats.push(`${own(beforeNoticeTotal)} of what is counted went in between January 1, ${startYear} and ${longDate(start.asOf)}, the date on the notice itself. It is subtracted above. If the CRA had already taken it off when it worked out your room for ${startYear}, then it has been counted twice and your room is ${own(beforeNoticeTotal)} higher than the figure shown. Nothing in a bank feed says which, so FinStore subtracts it and tells you the amount that turns on it.`);
      }
      if (stale) {
        const why = key === 'fhsa'
          ? 'FHSA room does not stack — only one year of it carries forward, so a later year depends on what you contributed in each year since'
          : 'that room is 18% of an earned income FinStore cannot see';
        caveats.push(`Nothing has been added for ${accruedYears.join(', ')} — ${why}. This is your room at the start of ${startYear}, less everything that has gone in since. Enter a current figure and it will say more.`);
      }
    }

    if (foreignSpent.length) {
      const which = foreignSpent.map((a) => { const shown = `${a.currency} ${Math.round(a.contributed).toLocaleString('en-US')}`; yours.push(shown); return `${shown} into ${a.name}`; }).join(' and ');
      caveats.push(`${which} spent ${BUCKETS[key].label} room too, at the Canadian-dollar value on the day each contribution was made. FinStore has no historical exchange rates, so ${foreignSpent.length > 1 ? 'they are' : 'it is'} not in the C$ figures above: what is shown as used is a floor and what is shown as left is a ceiling.`);
    }

    const inKindTotal = round2(known.reduce((s, a) => s + (a.inKindThisYear || 0), 0));
    if (inKindTotal > 0) {
      caveats.push(`${own(inKindTotal)} arrived this year as shares rather than cash. Moved from another ${BUCKETS[key].label}, that is a transfer and spends no room; moved from a non-registered account, it is a contribution at its market value on the day. The feed doesn't say which, so it is not counted above.`);
    }

    if (partial) {
      const names = blindAccounts.map((a) => a.name);
      caveats.push(`${names.join(' and ')} ${names.length > 1 ? 'have' : 'has'} no transaction history here, so FinStore cannot see what has gone in. What is shown as used is a floor and what is shown as left is a ceiling.`);
    }

    if (shortAccounts.length) {
      const which = shortAccounts.map((a) => `${a.name} only goes back to ${longDate(a.historyFrom)}`).join(', and ');
      caveats.push(`Contributions are counted here from ${longDate(countedFrom)}, but the transaction history for ${which}. Anything paid in before that is invisible to FinStore, so what is shown as used is a floor and what is shown as left is a ceiling.`);
    }

    const byName = mine.filter((a) => a.byName);
    if (byName.length) {
      caveats.push(`${byName.map((a) => a.name).join(', ')} ${byName.length > 1 ? 'were' : 'was'} matched on ${byName.length > 1 ? 'their names' : 'its name'} rather than an account type, because the ${byName.length > 1 ? 'institutions do' : 'institution does'} not report one. If that is wrong, the figures above are about the wrong account.`);
    }

    buckets.push({
      key,
      label: BUCKETS[key].label,
      longLabel: BUCKETS[key].long,
      currency: 'CAD',
      accounts: mine,
      // C$ only; an account in another currency shows its own balance.
      balance: round2(mine.filter((a) => a.currency === 'CAD').reduce((s, a) => s + a.balance, 0)),
      annualLimit: annual,
      limit,
      limitBasis: basis,
      contributed: partial && !known.length ? null : contributed,
      // Two separate claims, because two different things are missing and other
      // readers of this shape (insights.js) say which one out loud:
      // `contributedFloor` is "an account here reports no transactions at all",
      // `partialHistory` is "an account's feed starts after the window does".
      // Either makes the total a floor; `upperBound` carries that either way.
      contributedFloor: partial,
      partialHistory: shortAccounts.length > 0,
      thisYear: partial && !known.length ? null : thisYearTotal,
      priorYearTotal,
      withdrawnThisYear,
      withdrawalsReturned: returned,
      // The window every total above is measured over, so the card can say it
      // rather than leave the reader to assume January.
      countedFrom,
      beforeNotice: beforeNoticeTotal,
      // Contributions in another currency, kept in it: [{ currency, contributed, accounts }].
      foreignContributions: [...new Set(foreignSpent.map((a) => a.currency))].map((currency) => {
        const these = foreignSpent.filter((a) => a.currency === currency);
        return { currency, contributed: round2(these.reduce((s, a) => s + a.contributed, 0)), accounts: these.map((a) => a.name) };
      }),
      // Stated rather than implied, because the January reset is the rule people
      // get wrong and the date is the whole answer.
      roomReturnsOn: key === 'tfsa' && withdrawnThisYear > 0 ? `${year + 1}-01-01` : null,
      remaining,
      pct: limit && !(partial && !known.length) ? round2(Math.min(100, (contributed / limit) * 100)) : null,
      over: limit != null && !(partial && !known.length) && contributed > limit,
      unknown,
      upperBound,
      stale,
      startingRoom: start,
      accrued: round2(accrued),
      accruedYears,
      // TFSA years left out of the room above because their annual amount
      // isn't known yet.
      missingYears,
      whereToLook: WHERE_TO_LOOK[key].replace('{year}', String(year)),
      caveats,
      mine: yours,
    });
  }

  return {
    year,
    asOf,
    currency: 'CAD',
    limitsVerifiedThrough: verifiedThrough,
    limitsVerified: verified,
    // Whether this year's figures are published, which are missing, and the
    // figures themselves with their basis, so the card can take the person's.
    limitsPublished: verified,
    limitsMissing: figures.missing.filter((k) => k.startsWith('CA.')),
    limitsUnfilled: [...unfilled].map((k) => `CA.${k}`),
    limitFigures: figures.figures.CA,
    daysLeftInYear: Math.max(0, daysBetween(asOf, `${year}-12-31`)),
    rrspDeadline: rrspDeadline(year + 1),
    tfsaAnnualLimit: tfsaAnnual(year),
    rrspDollarMax: limitValue('CA', year, 'rrspDollarLimit'),
    rrspRate: RRSP_RATE,
    buckets,
    accounts,
    // No CAD registered accounts is a real state, and the UI says what it would
    // show rather than drawing an empty card.
    tracked: accounts.length,
  };
}
