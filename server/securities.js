import db from './db.js';
import { round2 } from './analytics.js';
import { badRequest, notFound } from './errors.js';
import { hasKey } from './validate.js';

// The securities master: one row per security saying what it IS — an asset
// class, a region, what it charges, which published market it holds, and
// whether it is the person's employer's stock. Every reader that sorts holdings
// (the look-through view in portfolio.js, target allocation in performance.js)
// asks this module, and none keeps a table of its own.
//
// Where a row comes from, in the order a disagreement is settled:
//   user     the person said so in the editor. Never overwritten by a re-seed.
//   seeded   the short list below: funds whose whole published mandate is to
//            hold one named market, with their typical published fee.
//   plaid    worked out from the feed's security type: an `equity` is one
//            company's stock, `cash` and money-market funds are cash, a fund
//            whose name says it is a target-date fund holds a blend of stocks
//            and bonds. Anything else — an ETF or mutual fund FinStore has not
//            heard of — stays NOT classified, because a wrong class is worse
//            than a missing one. "Not classified" is the exception, and it is
//            counted and shown rather than folded into a guess.
//
// Readers never depend on the table having been seeded: a security with no
// row is resolved from the same rules the seeding uses, so a holding that
// arrived in this morning's sync is sorted exactly as it will be once seeded.

// ---------- vocabulary ----------

export const ASSET_CLASSES = {
  stock: 'Single-company stock',
  equity_fund: 'Stock fund',
  bond: 'Bonds',
  blended: 'Blended (stocks and bonds)',
  cash: 'Cash',
  other: 'Other',
};
export const REGIONS = { us: 'US', ca: 'Canada', intl: 'Outside North America', global: 'Global' };
export const SOURCES = ['seeded', 'plaid', 'user'];

// Exposure groups for the look-through view. `shares` completes "<these funds>
// …" and always starts with a bare plural verb, so the one-fund case can
// conjugate it (portfolio.js `phrase`).
export const LOOK_THROUGH = {
  us_total_market: { label: 'the whole US stock market', shares: 'hold the entire US stock market' },
  sp500: { label: 'the S&P 500', shares: 'track the S&P 500' },
  nasdaq100: { label: 'the Nasdaq-100', shares: 'track the Nasdaq-100' },
  exus_equity: { label: 'stocks outside the US', shares: 'hold the same stock markets outside the US' },
  us_agg_bonds: { label: 'the US investment-grade bond market', shares: 'track the US investment-grade bond market' },
  ca_equity: { label: 'the Canadian stock market', shares: 'track the broad Canadian stock market' },
  ca_agg_bonds: { label: 'the Canadian investment-grade bond market', shares: 'track the Canadian investment-grade bond market' },
  ca_asset_allocation: {
    label: 'global stocks and bonds',
    shares: 'hold the same global stock and bond markets in one wrapper, differing mainly in how much of each',
  },
};

// The classes target allocation works in (performance.js). A fund's `weights`
// are written in these, so a fund that holds several regions says how much of
// each.
export const ALLOCATION_CLASSES = ['us_equity', 'ca_equity', 'intl_equity', 'bonds', 'blended', 'cash', 'other'];

// ---------- seeds ----------

// Every fund here holds one named market by its published mandate, so the
// claim survives without constituent data. Expense ratios are typical
// published figures in percent a year — net expense ratio for US funds,
// management expense ratio (sales tax included) for Canadian ones; the fund's
// own factsheet is the authority. The Canadian all-in-one funds carry their
// published strategic targets by region, rounded: they rebalance back to them.
// A fund that sets its own `weights` also says what it `covers`, because its
// family's label ("global stocks and bonds") is not the fund (VEQT holds no
// bonds).
const usFund = (look_through, expense_ratio) => ({ asset_class: 'equity_fund', region: 'us', look_through, expense_ratio });
const caFund = (expense_ratio) => ({ asset_class: 'equity_fund', region: 'ca', look_through: 'ca_equity', expense_ratio });
const intlFund = (expense_ratio) => ({ asset_class: 'equity_fund', region: 'intl', look_through: 'exus_equity', expense_ratio });
const bondFund = (expense_ratio, region = 'us', look_through = 'us_agg_bonds') => ({ asset_class: 'bond', region, look_through, expense_ratio });
const caCashFund = (expense_ratio) => ({ asset_class: 'cash', region: 'ca', look_through: null, expense_ratio });
const allInOne = (expense_ratio, weights, covers) => ({
  asset_class: weights.bonds ? 'blended' : 'equity_fund',
  region: 'global',
  look_through: 'ca_asset_allocation',
  expense_ratio,
  weights,
  covers,
});

export const SEEDS = {
  VTI: usFund('us_total_market', 0.03),
  ITOT: usFund('us_total_market', 0.03),
  SCHB: usFund('us_total_market', 0.03),
  VTSAX: usFund('us_total_market', 0.04),
  FSKAX: usFund('us_total_market', 0.015),
  VOO: usFund('sp500', 0.03),
  IVV: usFund('sp500', 0.03),
  SPY: usFund('sp500', 0.09),
  FXAIX: usFund('sp500', 0.015),
  SWPPX: usFund('sp500', 0.02),
  VFIAX: usFund('sp500', 0.04),
  QQQ: usFund('nasdaq100', 0.20),
  QQQM: usFund('nasdaq100', 0.15),
  VXUS: intlFund(0.05),
  IXUS: intlFund(0.07),
  VTIAX: intlFund(0.09),
  VEU: intlFund(0.07),
  BND: bondFund(0.03),
  AGG: bondFund(0.03),
  VBTLX: bondFund(0.05),
  VEQT: allInOne(0.24, { us_equity: 0.45, ca_equity: 0.30, intl_equity: 0.25 }, 'global stocks'),
  XEQT: allInOne(0.20, { us_equity: 0.45, ca_equity: 0.25, intl_equity: 0.30 }, 'global stocks'),
  ZEQT: allInOne(0.20, { us_equity: 0.45, ca_equity: 0.25, intl_equity: 0.30 }, 'global stocks'),
  VGRO: allInOne(0.24, { us_equity: 0.36, ca_equity: 0.24, intl_equity: 0.20, bonds: 0.20 }, 'global stocks and bonds'),
  XGRO: allInOne(0.20, { us_equity: 0.36, ca_equity: 0.20, intl_equity: 0.24, bonds: 0.20 }, 'global stocks and bonds'),
  ZGRO: allInOne(0.20, { us_equity: 0.36, ca_equity: 0.20, intl_equity: 0.24, bonds: 0.20 }, 'global stocks and bonds'),
  VBAL: allInOne(0.24, { us_equity: 0.27, ca_equity: 0.18, intl_equity: 0.15, bonds: 0.40 }, 'global stocks and bonds'),
  XBAL: allInOne(0.20, { us_equity: 0.27, ca_equity: 0.15, intl_equity: 0.18, bonds: 0.40 }, 'global stocks and bonds'),
  ZBAL: allInOne(0.20, { us_equity: 0.27, ca_equity: 0.15, intl_equity: 0.18, bonds: 0.40 }, 'global stocks and bonds'),
  VFV: usFund('sp500', 0.09),
  ZSP: usFund('sp500', 0.09),
  XUS: usFund('sp500', 0.09),
  VUN: usFund('us_total_market', 0.17),
  XUU: usFund('us_total_market', 0.07),
  XIC: caFund(0.06),
  VCN: caFund(0.06),
  ZCN: caFund(0.06),
  XIU: caFund(0.18),
  ZAG: bondFund(0.09, 'ca', 'ca_agg_bonds'),
  VAB: bondFund(0.09, 'ca', 'ca_agg_bonds'),
  XBB: bondFund(0.10, 'ca', 'ca_agg_bonds'),
  XEF: intlFund(0.22),
  VIU: intlFund(0.23),
  XEC: intlFund(0.27),
  VEE: intlFund(0.25),
  CBIL: caCashFund(0.11),
  ZMMK: caCashFund(0.13),
};

// Canadian HISA ETFs whose bare ticker collides with an unrelated US stock
// (CASH = Pathward Financial, PSA = Public Storage): only seeded when listed in
// Canada or priced in CAD.
const CA_ONLY_SEEDS = {
  CASH: caCashFund(0.11),
  PSA: caCashFund(0.17),
};

// ---------- keys ----------

// Canadian listings arrive with their exchange suffix (VEQT.TO, XEQT.NE) while
// the seeds are keyed on the bare symbol. Only the three Canadian suffixes are
// stripped; every other symbol is looked up exactly as the custodian sent it.
export const CA_LISTING = /\.(TO|NE|V)$/;
export const symbolOf = (ticker) => (ticker || '').trim().toUpperCase().replace(CA_LISTING, '');

// Cash arrives as a `cash` or `money market` type, a synthetic CUR:xxx id with
// no usable type, or both.
const CASH_TYPES = new Set(['cash', 'money market']);
export const isCashHolding = (row) => String(row.security_id).startsWith('CUR:')
  || String(row.ticker || '').toUpperCase().startsWith('CUR:')
  || CASH_TYPES.has((row.security_type ?? row.type ?? '').toLowerCase());

/** One master row per security: its symbol, or its feed id when it has no ticker (a 401(k) trust). */
export const keyOf = (row) => symbolOf(row.ticker) || `id:${row.security_id ?? row.id}`;

// ---------- the rules seeding uses ----------

// A fund whose name dates it: "Target Retirement 2055", "LifePath Index 2050",
// "Freedom 2045", "Tgt Retire 2050". Its stock/bond split moves every year by
// design, so it is a blend rather than any one class — and never a
// concentration risk, however much of the portfolio it is.
const TARGET_DATE_WORD = /\b(target|tgt|lifepath|freedom|retire(ment)?|target[- ]date|lifecycle)\b/i;
const TARGET_YEAR = /\b20[2-8]\d\b/;
export const isTargetDate = (name) => TARGET_DATE_WORD.test(name || '') && TARGET_YEAR.test(name || '');

const EMPTY = { asset_class: null, region: null, expense_ratio: null, look_through: null, weights: null, covers: null, employer_stock: 0 };

/**
 * What a security is when nobody has said: a seed if its symbol is one, else
 * what the feed's type supports. Exported for the tests.
 */
export function defaultFor(sec) {
  const sym = symbolOf(sec.ticker);
  if (sym && hasKey(SEEDS, sym)) return { ...EMPTY, ...SEEDS[sym], source: 'seeded' };
  const isCanadianListing = CA_LISTING.test(String(sec.ticker || '').trim().toUpperCase())
    || String(sec.currency || '').toUpperCase() === 'CAD';
  if (sym && isCanadianListing && hasKey(CA_ONLY_SEEDS, sym)) {
    return { ...EMPTY, ...CA_ONLY_SEEDS[sym], source: 'seeded' };
  }
  const type = (sec.security_type ?? sec.type ?? '').toLowerCase();
  const out = { ...EMPTY, source: 'plaid' };
  if (isCashHolding(sec)) return { ...out, asset_class: 'cash' };
  if (isTargetDate(sec.name ?? sec.security_name)) {
    return { ...out, asset_class: 'blended', covers: 'a target-date mix of stocks and bonds' };
  }
  if (type === 'equity') {
    // One company's stock. Its region is where it is listed, as far as the
    // listing says: a Canadian suffix or a Canadian-dollar quote is Canada, a
    // US-dollar quote with no suffix is the US. Anything else is left for the
    // person to say.
    const cur = String(sec.currency || '').toUpperCase();
    const region = CA_LISTING.test(String(sec.ticker || '').toUpperCase()) || cur === 'CAD' ? 'ca' : cur === 'USD' ? 'us' : null;
    return { ...out, asset_class: 'stock', region };
  }
  if (type === 'fixed income') return { ...out, asset_class: 'bond' };
  if (type === 'cryptocurrency' || type === 'derivative') return { ...out, asset_class: 'other' };
  return out;
}

// ---------- reading ----------

const parseRow = (r) => ({
  ...r,
  weights: r.weights ? JSON.parse(r.weights) : null,
  employer_stock: r.employer_stock ? 1 : 0,
});

/** The whole master, keyed. One read per request; callers resolve against it. */
export function loadMaster() {
  return new Map(db.prepare('SELECT * FROM securities_master').all().map((r) => [r.key, parseRow(r)]));
}

/**
 * What one security is: its master row, or the default the seeding would have
 * written. `row` is a holdings/securities row ({security_id, ticker, name,
 * type | security_type, currency}).
 */
export function resolveSecurity(row, master = loadMaster()) {
  const key = keyOf(row);
  const stored = master.get(key);
  const entry = stored || { key, ...defaultFor(row) };
  return { ...entry, key, cash: isCashHolding(row) };
}

/**
 * The entry in target-allocation classes, or null when it can't be placed: a
 * fund's own weights first, then its class and region. A stock or stock fund
 * with no region (or "global" with no weights) is not placed — splitting it
 * between the US and the rest of the world would be a guess.
 */
export function allocationSplit(entry) {
  if (!entry) return null;
  if (entry.cash) return { cash: 1 };
  if (entry.weights && Object.keys(entry.weights).length) return entry.weights;
  switch (entry.asset_class) {
    case 'stock':
    case 'equity_fund':
      return entry.region === 'us' ? { us_equity: 1 }
        : entry.region === 'ca' ? { ca_equity: 1 }
          : entry.region === 'intl' ? { intl_equity: 1 } : null;
    case 'bond': return { bonds: 1 };
    case 'blended': return { blended: 1 };
    case 'cash': return { cash: 1 };
    case 'other': return { other: 1 };
    default: return null;
  }
}

const MIX_OF_CLASS = { us_equity: 'equity', ca_equity: 'equity', intl_equity: 'equity', bonds: 'bonds', blended: 'blended', cash: 'cash', other: 'other' };

/**
 * The entry as the look-through view's asset mix: {equity, bonds, blended,
 * cash, other} shares, or {unknown: 1} when it is not classified.
 */
export function mixOf(entry) {
  if (!entry) return { unknown: 1 };
  if (entry.cash) return { cash: 1 };
  if (entry.weights && Object.keys(entry.weights).length) {
    const out = {};
    for (const [cls, w] of Object.entries(entry.weights)) {
      const k = hasKey(MIX_OF_CLASS, cls) ? MIX_OF_CLASS[cls] : 'other';
      out[k] = (out[k] || 0) + w;
    }
    // Sums of published round figures (0.36 + 0.20 + 0.24) land a hair off
    // the figure they add up to; the fund's target is the round one.
    for (const k of Object.keys(out)) out[k] = Math.round(out[k] * 1e6) / 1e6;
    return out;
  }
  switch (entry.asset_class) {
    case 'stock':
    case 'equity_fund': return { equity: 1 };
    case 'bond': return { bonds: 1 };
    case 'blended': return { blended: 1 };
    case 'cash': return { cash: 1 };
    case 'other': return { other: 1 };
    default: return { unknown: 1 };
  }
}

/** In words, what the fund holds — or null when FinStore has no words it can stand behind. */
export function coversOf(entry) {
  if (!entry) return null;
  if (entry.covers) return entry.covers;
  if (entry.weights) return null;
  return hasKey(LOOK_THROUGH, entry.look_through) ? LOOK_THROUGH[entry.look_through].label : null;
}

/** A fund rather than one company: what a concentration finding needs to know. */
export const isFund = (entry) => !!entry && ['equity_fund', 'bond', 'blended'].includes(entry.asset_class);

// ---------- seeding ----------

const upsertSql = `
  INSERT INTO securities_master (key, ticker, name, asset_class, region, expense_ratio, look_through, weights, covers, employer_stock, source, updated_at)
  VALUES (@key, @ticker, @name, @asset_class, @region, @expense_ratio, @look_through, @weights, @covers, @employer_stock, @source, datetime('now'))
  ON CONFLICT(key) DO UPDATE SET
    ticker = COALESCE(excluded.ticker, securities_master.ticker),
    name = COALESCE(excluded.name, securities_master.name),
    asset_class = excluded.asset_class, region = excluded.region, expense_ratio = excluded.expense_ratio,
    look_through = excluded.look_through, weights = excluded.weights, covers = excluded.covers,
    source = excluded.source, updated_at = excluded.updated_at
  WHERE securities_master.source != 'user'`;

const toParams = (key, ticker, name, e) => ({
  key,
  ticker: ticker || null,
  name: name || null,
  asset_class: e.asset_class ?? null,
  region: e.region ?? null,
  expense_ratio: e.expense_ratio ?? null,
  look_through: e.look_through ?? null,
  weights: e.weights ? JSON.stringify(e.weights) : null,
  covers: e.covers ?? null,
  employer_stock: e.employer_stock ? 1 : 0,
  source: e.source,
});

/**
 * Write the seeds and one row for every security FinStore has seen, from the
 * rules above. Idempotent; a row the person edited (source 'user') is never
 * touched, and the employer-stock flag is only ever set by a person. Returns
 * how many rows it wrote or refreshed.
 */
export function seedSecuritiesMaster() {
  const up = db.prepare(upsertSql);
  let n = 0;
  db.transaction(() => {
    for (const [sym, seed] of Object.entries(SEEDS)) {
      n += up.run(toParams(sym, sym, null, { ...seed, source: 'seeded' })).changes;
    }
    for (const s of db.prepare(`SELECT id AS security_id, ticker, name, type, currency FROM securities`).all()) {
      if (isCashHolding(s)) continue;
      const key = keyOf(s);
      const d = defaultFor(s);
      n += up.run(toParams(key, s.ticker, s.name, d)).changes;
    }
  })();
  return n;
}

// ---------- listing and editing ----------

/**
 * Every security held today (cash aside), each with what FinStore takes it to
 * be and where that came from, plus the count of those it can't classify.
 * `all` adds master rows nothing holds right now.
 */
export function listSecurities({ all = false } = {}) {
  const master = loadMaster();
  const held = db.prepare(`
    SELECT h.security_id, s.ticker, s.name, s.type, s.currency AS security_currency, h.currency,
           SUM(h.value) AS value, COUNT(DISTINCT h.account_id) AS accounts
    FROM holdings h
    JOIN securities s ON s.id = h.security_id
    JOIN accounts a ON a.id = h.account_id
    WHERE h.value > 0 AND a.closed_at IS NULL AND a.include_in_net_worth != 0
    GROUP BY h.security_id, h.currency`).all();
  const byKey = new Map();
  for (const h of held) {
    const row = { security_id: h.security_id, ticker: h.ticker, name: h.name, type: h.type, currency: h.security_currency || h.currency };
    if (isCashHolding(row)) continue;
    const key = keyOf(row);
    let item = byKey.get(key);
    if (!item) {
      const e = resolveSecurity(row, master);
      item = {
        key,
        ticker: h.ticker || null,
        name: h.name || e.name || null,
        type: h.type || null,
        assetClass: e.asset_class,
        region: e.region,
        expenseRatio: e.expense_ratio,
        lookThrough: e.look_through,
        weights: e.weights,
        employerStock: !!e.employer_stock,
        source: e.source,
        stored: master.has(key),
        held: {},
        accounts: 0,
      };
      byKey.set(key, item);
    }
    item.held[h.currency] = round2((item.held[h.currency] || 0) + h.value);
    item.accounts += h.accounts;
  }
  if (all) {
    for (const [key, e] of master) {
      if (byKey.has(key)) continue;
      byKey.set(key, {
        key, ticker: e.ticker, name: e.name, type: null, assetClass: e.asset_class, region: e.region,
        expenseRatio: e.expense_ratio, lookThrough: e.look_through, weights: e.weights,
        employerStock: !!e.employer_stock, source: e.source, stored: true, held: {}, accounts: 0,
      });
    }
  }
  const securities = [...byKey.values()].sort((a, b) => (a.assetClass == null) - (b.assetClass == null)
    || (a.ticker || a.name || a.key).localeCompare(b.ticker || b.name || b.key));
  const heldOnes = securities.filter((s) => s.accounts > 0);
  return {
    securities,
    held: heldOnes.length,
    unclassified: heldOnes.filter((s) => s.assetClass == null).length,
    classes: Object.entries(ASSET_CLASSES).map(([key, label]) => ({ key, label })),
    regions: Object.entries(REGIONS).map(([key, label]) => ({ key, label })),
    lookThrough: Object.entries(LOOK_THROUGH).map(([key, g]) => ({ key, label: g.label })),
  };
}

function cleanWeights(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw badRequest('Weights must be a set of shares by allocation class.');
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!ALLOCATION_CLASSES.includes(k)) throw badRequest(`"${k}" isn't an allocation class. Use one of: ${ALLOCATION_CLASSES.join(', ')}.`);
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0 || n > 1) throw badRequest('Each weight is a share between 0 and 1.');
    if (n > 0) out[k] = n;
  }
  const sum = Object.values(out).reduce((s, v) => s + v, 0);
  if (!Object.keys(out).length) return null;
  if (Math.abs(sum - 1) > 0.005) throw badRequest(`Weights add up to ${Math.round(sum * 1000) / 10}% — they need to make 100%.`);
  return out;
}

/**
 * The person's word on one security. Only the fields sent change; the row
 * becomes source 'user' and no re-seed touches it again. `key` is a symbol
 * (VTI, VEQT) or `id:<security id>` for a security with no ticker.
 */
export function updateSecurity(key, patch = {}) {
  const k = String(key || '').trim();
  if (!k) throw badRequest('Say which security.');
  const isId = k.startsWith('id:');
  const normKey = isId ? k : symbolOf(k);
  if (!normKey) throw badRequest('Say which security.');
  const sec = isId
    ? db.prepare('SELECT id AS security_id, ticker, name, type, currency FROM securities WHERE id = ?').get(k.slice(3))
    : db.prepare(`SELECT id AS security_id, ticker, name, type, currency FROM securities WHERE UPPER(ticker) = ? OR UPPER(ticker) LIKE ? ORDER BY ticker = ? DESC LIMIT 1`)
      .get(normKey, `${normKey}.%`, normKey);
  const master = loadMaster();
  if (!sec && !master.has(normKey) && !hasKey(SEEDS, normKey)) throw notFound('FinStore has never seen that security.');
  const current = master.get(normKey) || { key: normKey, ...defaultFor(sec || { ticker: isId ? null : normKey }) };
  const next = { ...current };

  if (patch.assetClass !== undefined) {
    if (patch.assetClass !== null && patch.assetClass !== '' && !hasKey(ASSET_CLASSES, patch.assetClass)) {
      throw badRequest(`"${patch.assetClass}" isn't an asset class FinStore knows. Use one of: ${Object.keys(ASSET_CLASSES).join(', ')}.`);
    }
    next.asset_class = patch.assetClass || null;
  }
  if (patch.region !== undefined) {
    if (patch.region !== null && patch.region !== '' && !hasKey(REGIONS, patch.region)) {
      throw badRequest(`"${patch.region}" isn't a region FinStore knows. Use one of: ${Object.keys(REGIONS).join(', ')}.`);
    }
    next.region = patch.region || null;
  }
  if (patch.expenseRatio !== undefined) {
    if (patch.expenseRatio === null || patch.expenseRatio === '') next.expense_ratio = null;
    else {
      const v = Number(patch.expenseRatio);
      if (!Number.isFinite(v) || v < 0 || v > 5) throw badRequest('The expense ratio is a percentage a year, between 0 and 5.');
      next.expense_ratio = Math.round(v * 1e4) / 1e4;
    }
  }
  if (patch.lookThrough !== undefined) {
    if (patch.lookThrough !== null && patch.lookThrough !== '' && !hasKey(LOOK_THROUGH, patch.lookThrough)) {
      throw badRequest(`"${patch.lookThrough}" isn't a market FinStore can look through. Use one of: ${Object.keys(LOOK_THROUGH).join(', ')}.`);
    }
    next.look_through = patch.lookThrough || null;
  }
  if (patch.employerStock !== undefined) next.employer_stock = patch.employerStock ? 1 : 0;
  if (patch.weights !== undefined) next.weights = cleanWeights(patch.weights);
  // A class change makes seeded words about the old class untrue.
  if (patch.assetClass !== undefined && patch.assetClass !== current.asset_class && patch.weights === undefined) {
    next.weights = null;
    next.covers = null;
  }
  db.prepare(`
    INSERT INTO securities_master (key, ticker, name, asset_class, region, expense_ratio, look_through, weights, covers, employer_stock, source, updated_at)
    VALUES (@key, @ticker, @name, @asset_class, @region, @expense_ratio, @look_through, @weights, @covers, @employer_stock, 'user', datetime('now'))
    ON CONFLICT(key) DO UPDATE SET
      ticker = excluded.ticker, name = excluded.name, asset_class = excluded.asset_class, region = excluded.region,
      expense_ratio = excluded.expense_ratio, look_through = excluded.look_through, weights = excluded.weights,
      covers = excluded.covers, employer_stock = excluded.employer_stock, source = 'user', updated_at = excluded.updated_at`)
    .run(toParams(normKey, sec?.ticker || current.ticker || (isId ? null : normKey), sec?.name || current.name, { ...next, source: 'user' }));
  return parseRow(db.prepare('SELECT * FROM securities_master WHERE key = ?').get(normKey));
}

/** Forget the person's edit: the security goes back to what the seeds or the feed say. */
export function resetSecurity(key) {
  const k = String(key || '').trim();
  const normKey = k.startsWith('id:') ? k : symbolOf(k);
  const n = db.prepare(`DELETE FROM securities_master WHERE key = ? AND source = 'user'`).run(normKey).changes;
  if (!n) throw notFound('There is no edit of yours on that security to undo.');
  seedSecuritiesMaster();
  return { ok: true };
}
