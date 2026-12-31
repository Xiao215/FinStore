import db from './db.js';
import { round2, primaryCurrency } from './analytics.js';
import { hasKey } from './validate.js';
import {
  resolveSecurity, loadMaster, mixOf, coversOf, isFund, isCashHolding, symbolOf, keyOf, CA_LISTING, LOOK_THROUGH,
} from './securities.js';

// What the portfolio is actually exposed to, as opposed to what it contains.
//
// /api/investments already answers "what do I have": value, cost basis, gain,
// allocation by account and by Plaid's security type. Every one of those reads a
// holding as a line item. This module reads holdings as claims on the same
// companies — whether three line items are three bets or one bet held three
// times, what the funds charge in dollars a year, and how much of everything
// rides on the largest single position.
//
// It makes no network call. What each holding is comes from the securities
// master (securities.js): a short seeded list of funds whose mandate is a
// published, stable fact, the feed's own security type (a stock is one
// company), and whatever the person has said. A holding none of those places
// is reported as not classified, never guessed. The failure mode being avoided
// is the one that would end the feature's usefulness on first contact: a
// confident sentence about a fund the user knows better than FinStore does.

// ---------- what a fund actually holds ----------

// What each security is — its class, the published market a fund holds, its
// expense ratio, whether it is the employer's stock — lives in the securities
// master (securities.js), seeded from a short list of funds whose mandate is a
// published, stable fact and from the feed's security type, and editable by
// the person. A security the master can't place is reported as not
// classified, never inferred, because a wrong classification is worse here
// than a missing one.

// Two groups that are not the same index and are not independent either, written
// one pair at a time in the words that stay true WITHOUT constituent weights.
// FinStore knows the S&P 500 companies are the largest part of the US market by
// value. It does not know what fraction of a particular VTI position is also
// inside a particular VOO position, so it never puts a number on the overlap —
// "these three all track the S&P 500" is a fact, "these are 84% identical" is a
// figure nobody here can source.
const RELATED = [
  {
    groups: ['sp500', 'us_total_market'],
    clause: 'the S&P 500 companies are the largest part of the US market by value, so these hold much the same names',
  },
  {
    groups: ['nasdaq100', 'sp500'],
    clause: 'nearly every Nasdaq-100 company is in the S&P 500 as well',
  },
  {
    groups: ['nasdaq100', 'us_total_market'],
    clause: 'the Nasdaq-100 companies sit inside the US total market too',
  },
];

// ---------- what the funds charge ----------

// Expense ratios come from the master: typical published figures, as
// percentages of assets per year. US funds are quoted at their net expense
// ratio and Canadian ones at their management expense ratio, which includes
// sales tax — not quite the same measure, which is why the notes say so.

// Below this much of the funds covered, the blended ratio is withheld. The
// covered slice only stands in for the whole when it is most of the whole: with
// 40% of the money missing, an unlisted holding at 1% and one at 0.02% produce
// the same "0.04% blended", and the difference between those two portfolios is
// the entire point of the figure.
const FEE_COVERAGE_MIN = 60;

// The overlap and fee cards speak only when this share of the invested value
// (positions, cash aside) has a class in the securities master. Below it, the
// part FinStore can't place is big enough that "these two funds overlap" or
// "you pay 0.05% a year" describes the slice it knows rather than the
// portfolio, and reads as a statement about the whole. Concentration and the
// mix still show: they name what is unclassified instead of reasoning past it.
export const DEPTH_COVERAGE_MIN = 80;

// A quarter of everything in one holding is where the portfolio's path becomes
// mostly that holding's path. Crossing it is reported either way — but a broad
// index fund at 30% and a single company at 30% are different findings, so the
// flag carries which one it is instead of calling both a risk.
const CONCENTRATION_PCT = 25;

export { isCashHolding, symbolOf };
const isCash = isCashHolding;

const MIX_LABELS = {
  equity: 'Stocks', bonds: 'Bonds', blended: 'Blended funds', cash: 'Cash', other: 'Other', unknown: 'Not classified',
};
const MIX_ORDER = ['equity', 'bonds', 'blended', 'cash', 'other', 'unknown'];

const list = (xs) => (xs.length <= 1
  ? (xs[0] || '')
  : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

// Group predicates are stored for a plural subject ("track the S&P 500"), so the
// single-fund case conjugates the leading verb rather than storing every
// predicate twice.
const phrase = (labels, pred) => (labels.length === 1
  ? `${labels[0]} ${pred.replace(/^(\w+)/, '$1s')}`
  : `${list(labels)} ${pred}`);

/**
 * Look-through analysis for the holdings held in one currency.
 *
 * Currency rather than account, because the question is about the portfolio as a
 * whole and mixing CAD and USD holdings into one percentage would need an FX
 * rate this module has no business inventing — the same reason every other
 * per-currency endpoint here takes one.
 */
export function portfolioAnalysis({ currency = primaryCurrency() } = {}) {
  const rows = db.prepare(`
    SELECT h.security_id, h.value, h.currency,
           s.ticker, s.name AS security_name, s.type AS security_type,
           a.name AS account_name
    FROM holdings h
    JOIN securities s ON s.id = h.security_id
    JOIN accounts a ON a.id = h.account_id
    WHERE h.currency = ? AND a.include_in_net_worth != 0 AND a.closed_at IS NULL
    ORDER BY h.value DESC`).all(currency);

  // The same fund in three accounts is one exposure, and the whole point of the
  // module is that it is invisible while it sits on three separate cards.
  const master = loadMaster();
  const bySecurity = new Map();
  for (const r of rows) {
    const cash = isCash(r);
    const key = cash ? `cash:${r.security_id}` : keyOf(r);
    let h = bySecurity.get(key);
    if (!h) {
      h = {
        securityId: r.security_id,
        ticker: cash ? null : symbolOf(r.ticker) || null,
        label: cash
          ? (r.security_name || `${currency} cash`)
          : (r.ticker || r.security_name || r.security_id),
        type: r.security_type || null,
        cash,
        entry: cash ? null : resolveSecurity(r, master),
        value: 0,
        accounts: [],
      };
      bySecurity.set(key, h);
    }
    h.value = round2(h.value + r.value);
    if (!h.accounts.includes(r.account_name)) h.accounts.push(r.account_name);
  }

  const holdings = [...bySecurity.values()].filter((h) => h.value > 0).sort((a, b) => b.value - a.value);
  const total = round2(holdings.reduce((s, h) => s + h.value, 0));
  const positions = holdings.filter((h) => !h.cash);
  const cashHoldings = holdings.filter((h) => h.cash);

  if (!total) return { available: false, currency, reason: `no holdings in ${currency} yet` };
  if (positions.length < 2) {
    return {
      available: false,
      currency,
      total,
      positions: positions.length,
      reason: positions.length
        ? `only one position in ${currency} — overlap and concentration need at least two`
        : `nothing but cash in ${currency}`,
    };
  }

  const share = (v) => (total ? round2((v / total) * 100) : 0);
  const brief = (h) => ({ label: h.label, value: h.value, share: share(h.value), accounts: h.accounts });

  // ---------- concentration ----------

  // Cash is left out of the positions entirely. A 12% cash weight is a real fact
  // about a portfolio and it is reported below, but it is not a concentrated bet
  // on anything, and letting it take the top slot would answer the wrong
  // question with a straight face.
  const top = positions[0];
  const top5 = positions.slice(0, 5);
  const top5Value = round2(top5.reduce((s, h) => s + h.value, 0));
  const cashValue = round2(cashHoldings.reduce((s, h) => s + h.value, 0));
  const topEntry = top.entry;

  const concentration = {
    positions: positions.length,
    // A fund — an index fund, a bond fund, a target-date fund — over the
    // threshold is not a single-company bet; a stock, or something FinStore
    // can't classify, might be.
    top: { ...brief(top), diversified: isFund(topEntry), tracks: coversOf(topEntry) },
    top5: { value: top5Value, share: share(top5Value), holdings: top5.map((h) => h.label), count: top5.length },
    cash: cashValue > 0 ? { value: cashValue, share: share(cashValue) } : null,
    threshold: CONCENTRATION_PCT,
    flagged: share(top.value) >= CONCENTRATION_PCT,
  };

  // ---------- look-through overlap ----------

  // Only a fund holding a published market can be looked through. A single
  // stock or a target-date fund is classified but has no market to compare;
  // a holding with no class at all is the unknown the card names.
  const classified = positions.filter((h) => hasKey(LOOK_THROUGH, h.entry?.look_through));
  const unknown = positions.filter((h) => !h.entry?.asset_class);

  const byGroup = new Map();
  for (const h of classified) {
    const key = h.entry.look_through;
    if (!byGroup.has(key)) byGroup.set(key, []);
    byGroup.get(key).push(h);
  }

  // Groups joined by a RELATED edge become one finding rather than one each: a
  // second bullet saying "and VOO and FXAIX track the S&P 500" under a sentence
  // that already named all three funds is the same discovery told twice.
  const parent = new Map([...byGroup.keys()].map((k) => [k, k]));
  const find = (k) => (parent.get(k) === k ? k : find(parent.get(k)));
  for (const rel of RELATED) {
    const [a, b] = rel.groups;
    if (byGroup.has(a) && byGroup.has(b)) parent.set(find(a), find(b));
  }

  const components = new Map();
  for (const key of byGroup.keys()) {
    const root = find(key);
    if (!components.has(root)) components.set(root, []);
    components.get(root).push(key);
  }

  const findings = [];
  for (const [root, groupKeys] of components) {
    const members = groupKeys.flatMap((k) => byGroup.get(k));
    if (members.length < 2) continue; // one fund holding one market is not a finding

    const ordered = [...groupKeys].sort((a, b) => (
      byGroup.get(b).reduce((s, h) => s + h.value, 0) - byGroup.get(a).reduce((s, h) => s + h.value, 0)
    ));
    const parts = ordered.map((k) => phrase(byGroup.get(k).map((h) => h.label), LOOK_THROUGH[k].shares));
    const clauses = RELATED
      .filter((rel) => rel.groups.every((g) => groupKeys.includes(g)))
      .map((rel) => rel.clause);

    const value = round2(members.reduce((s, h) => s + h.value, 0));
    findings.push({
      key: root,
      groups: ordered,
      // A single group needs the adverb to read as a finding rather than as a
      // description of one of the funds.
      statement: parts.length === 1
        ? `${list(members.map((h) => h.label))} ${members.length === 2 ? 'both' : 'all'} ${LOOK_THROUGH[ordered[0]].shares}.`
        : `${parts.join(', and ')} — ${clauses.join('; ')}.`,
      holdings: members.sort((a, b) => b.value - a.value).map(brief),
      value,
      share: share(value),
    });
  }
  findings.sort((a, b) => b.value - a.value);

  // ---------- fee drag ----------

  // Cash is outside this section entirely: it is neither covered nor uncovered,
  // and the ratio is not quoted over it.
  //
  // Coverage first, because it is what decides whether anything is said at all.
  // The question it asks is how much of the FUNDS carries a published ratio, so
  // cash cannot count towards it — cash is not evidence about a fund FinStore
  // could not price. Counting it was how $70,000 of cash beside two unlisted
  // funds cleared a 60% bar with nothing priced at all, and then reported the
  // resulting 0% as a fact.
  //
  // The denominator of the ratio itself is a judgement call, taken here as the
  // funds rather than the whole portfolio. Averaging cash in at 0% answers "what
  // does everything I hold cost me", which is a fair question — but it is the
  // dollar figure that answers it, and the dollar figure answers it whole and
  // exactly. As a ratio it would only make a portfolio look cheaper for holding
  // cash, when the one use of a blended ratio is comparing the funds you chose
  // against the funds you could have chosen. The card says which it is.
  const priced = [];
  const unpriced = [];
  for (const h of positions) {
    const pct = h.entry?.expense_ratio ?? undefined;
    if (pct == null) unpriced.push(h);
    else priced.push({ ...h, expensePct: pct, annualCost: round2((h.value * pct) / 100) });
  }
  const fundValue = round2(positions.reduce((s, h) => s + h.value, 0));
  const pricedValue = round2(priced.reduce((s, h) => s + h.value, 0));
  const annualCost = round2(priced.reduce((s, h) => s + h.annualCost, 0));
  const feeCoverage = fundValue ? round2((pricedValue / fundValue) * 100) : 0;
  const enoughCoverage = feeCoverage >= FEE_COVERAGE_MIN;

  const fees = {
    threshold: FEE_COVERAGE_MIN,
    suppressed: !enoughCoverage,
    // Four decimals, because these figures live in hundredths of a percent —
    // rounding 0.0299% to 0.03% is fine, rounding it to 0.03 and then to 0% is
    // the whole finding thrown away.
    blendedPct: enoughCoverage && pricedValue ? Math.round((annualCost / pricedValue) * 1e6) / 1e4 : null,
    annualCost: enoughCoverage ? annualCost : null,
    funds: priced
      .sort((a, b) => b.annualCost - a.annualCost)
      .map((h) => ({ label: h.label, value: h.value, expensePct: h.expensePct, annualCost: h.annualCost })),
    uncovered: unpriced.map(brief),
  };

  // ---------- asset mix ----------

  // By what the holding is, not by Plaid's `type`: an S&P 500 mutual fund and an
  // S&P 500 ETF are the same exposure in two wrappers, and a "mutual fund" slice
  // next to an "etf" slice describes the paperwork rather than the portfolio.
  // Anything the master can't classify gets its own visible slice — folding it
  // into stocks would be a guess wearing the same colour as a fact. A
  // target-date fund is its own "blended" slice: its stock/bond split moves
  // every year by design, and FinStore doesn't know this year's.
  const mixTotals = {};
  const add = (key, v) => { mixTotals[key] = round2((mixTotals[key] || 0) + v); };
  for (const h of holdings) {
    if (h.cash) { add('cash', h.value); continue; }
    for (const [key, weight] of Object.entries(mixOf(h.entry))) add(key, h.value * weight);
  }
  const mix = MIX_ORDER
    .filter((key) => mixTotals[key] > 0)
    .map((key) => ({ key, label: MIX_LABELS[key], value: mixTotals[key], share: share(mixTotals[key]) }));

  // ---------- what FinStore had to work with ----------

  const classifiedValue = round2(classified.reduce((s, h) => s + h.value, 0) + cashValue);
  const unknownValue = round2(unknown.reduce((s, h) => s + h.value, 0));
  // How much of the invested value (cash aside) the master can place at all.
  const investedValue = round2(positions.reduce((s, h) => s + h.value, 0));
  const placedShare = investedValue ? round2(((investedValue - unknownValue) / investedValue) * 100) : 0;
  const deepEnough = placedShare >= DEPTH_COVERAGE_MIN;
  const notes = [];
  if (unknown.length) {
    notes.push(`FinStore doesn't know what ${list(unknown.map((h) => h.label))} `
      + `${unknown.length === 1 ? 'is' : 'are'}, so ${unknown.length === 1 ? 'it counts' : 'they count'} `
      + 'as not classified rather than being guessed at. Say what '
      + `${unknown.length === 1 ? 'it is' : 'each one is'} in the securities list and ${unknown.length === 1 ? 'it' : 'they'} will count.`);
  }
  // Employer stock is the concentration a portfolio view most often misses:
  // the same company already pays the salary.
  const employer = positions.filter((h) => h.entry?.employer_stock);
  const employerValue = round2(employer.reduce((s, h) => s + h.value, 0));
  concentration.employerStock = employer.length
    ? { value: employerValue, share: share(employerValue), holdings: employer.map((h) => h.label) }
    : null;
  if (employer.length) {
    notes.push(`${list(employer.map((h) => h.label))} ${employer.length === 1 ? 'is' : 'are'} your employer's stock: `
      + `${share(employerValue)}% of these holdings rides on the company that also pays your salary.`);
  }
  if (fees.funds.length) {
    notes.push('Expense ratios are the typical published figures for each fund, not a reading from your '
      + 'account. Your fund\'s own factsheet or prospectus is the authority.');
  }
  if (fees.funds.some((f) => CA_LISTING.test(f.label))) {
    notes.push('Canadian funds are quoted at their management expense ratio, which includes sales tax; '
      + 'US funds at their net expense ratio.');
  }
  const splits = positions.filter((h) => h.entry?.weights && Object.keys(mixOf(h.entry)).length > 1);
  if (splits.length) {
    notes.push(`${list(splits.map((h) => h.label))} ${splits.length === 1 ? 'is' : 'are'} counted at `
      + `${splits.length === 1 ? 'its' : 'their'} published target mix of stocks and bonds.`);
  }
  notes.push('Overlap is read from what each fund is mandated to hold, not from its holdings list — '
    + 'so FinStore can say two funds track the same market, and never how identical they are.');
  // The denominator, named. This module is handed the `holdings` table and
  // nothing else, so an investment account carried as a single balance — a
  // wallet or a broker added by hand — is not in any percentage here, while the
  // total at the top of the page does include it. Two figures over two different
  // denominators on one page is only a trap while one of them goes unstated.
  notes.push(`Every share here is measured against the ${currency} holdings FinStore has line by line. `
    + 'An investment account you keep as a single balance has no lines to read, so it counts in the '
    + 'total at the top of this page and in nothing below it.');

  return {
    available: true,
    currency,
    total,
    positions: positions.length,
    concentration,
    overlap: { findings, unknown: unknown.map(brief), classifiedCount: classified.length, shown: deepEnough },
    // "Not classified" is the exception, and how big an exception is said.
    unclassified: { count: unknown.length, value: unknownValue, share: share(unknownValue) },
    fees: { ...fees, shown: deepEnough },
    mix,
    coverage: {
      exposure: { value: classifiedValue, share: share(classifiedValue) },
      // `funds` is the denominator of both the coverage share and the blended
      // ratio, and it is smaller than `total` by exactly the cash.
      fees: { value: pricedValue, funds: fundValue, share: feeCoverage, enough: enoughCoverage },
      // What gates the overlap and fee cards (DEPTH_COVERAGE_MIN).
      classified: { value: round2(investedValue - unknownValue), invested: investedValue, share: placedShare, threshold: DEPTH_COVERAGE_MIN, enough: deepEnough },
    },
    notes,
  };
}
