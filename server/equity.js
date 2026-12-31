import db from './db.js';
import { round2, today, isIsoDate, currentValue, median, daysBetween } from './analytics.js';
import { loadMaster, resolveSecurity, keyOf, symbolOf, isCashHolding } from './securities.js';
import { flowRows } from './flows.js';
import { badRequest, notFound } from './errors.js';
import { onlyKeys, isPlainObject, hasKey } from './validate.js';

// Equity compensation (Phase 5A): the stock-plan account read for what it is.
//
// Three sources, each said for what it is:
//   holdings   what the custodian reports today: vested shares (owned, in net
//              worth) and unvested ones (a promise, not counted). sync.js folds
//              the custodian's rows into those two figures.
//   grants     what the person entered (equity_grants, migration 10): a grant
//              date, a number of shares and a schedule, either a cliff then
//              regular vests or a list of dates and amounts. Upcoming vests are
//              read from these.
//   inferred   a stock with unvested shares and no grant entered: upcoming
//              vests are worked out from the unvested quantity — from the
//              account's own past vests when there are some, else from a
//              stated assumption — and flagged as inferred.
//
// Employer stock as a share of net worth counts vested shares only; unvested
// ones are shown beside it, never in it. Each upcoming vest carries its value
// at today's price: a fact about the shares, never a statement about tax.

// A note appears when vested employer stock is more than this share of net
// worth (in percent).
export const CONCENTRATION_NOTE_PCT = 10;
export const MAX_GRANTS = 50;
// Upcoming vests in the summary list: the next twelve months.
export const UPCOMING_MONTHS = 12;
// With no schedule and no vest history, the unvested shares are assumed to vest
// in equal quarterly parts over this many years from today.
export const ASSUMED_YEARS = 4;
const LABEL_MAX = 80;
const SECURITY_MAX = 40;
const MAX_SHARES = 1e9;
const MAX_MONTHS = 120;
const MAX_VESTS = 240;
// The CSV itself, in characters. The route parses this body with its own 1 MB
// limit (routes/equity.js), so a file over this gets this module's message.
const CSV_MAX = 200_000;

export const CADENCES = { monthly: 1, quarterly: 3, semiannual: 6, annual: 12 };
const CADENCE_LABELS = { monthly: 'monthly', quarterly: 'quarterly', semiannual: 'every six months', annual: 'yearly' };

// ---------- dates ----------

/** `date` plus `n` months, on the same day of the month or the month's last day. */
export function addMonths(date, n) {
  const [y, m, d] = date.split('-').map(Number);
  const idx = y * 12 + (m - 1) + n;
  const ny = Math.floor(idx / 12);
  const nm = idx % 12;
  const last = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
  return `${ny}-${String(nm + 1).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

// ---------- validation ----------

const EARLIEST = '1980-01-01';
const latest = () => addMonths(today(), 12 * 5);

function checkDate(v, what) {
  if (typeof v !== 'string' || !isIsoDate(v)) throw badRequest(`${what} must be a real date, YYYY-MM-DD.`);
  if (v < EARLIEST || v > latest()) throw badRequest(`${what} is out of range.`);
  return v;
}

function checkShares(v, what = 'Shares') {
  if (typeof v !== 'number' || !Number.isFinite(v)) throw badRequest(`${what} must be a number above zero.`);
  if (v > MAX_SHARES) throw badRequest(`${what} is too large.`);
  // Rounded first: 0.0000001 shares is stored as 0 and must be refused as 0.
  const rounded = Math.round(v * 1e6) / 1e6;
  if (rounded <= 0) throw badRequest(`${what} must be a number above zero.`);
  return rounded;
}

function checkSchedule(s, grantDate, totalShares) {
  if (!isPlainObject(s)) throw badRequest('A schedule is an object with a type: "periodic" or "explicit".');
  if (s.type === 'periodic') {
    onlyKeys(s, ['type', 'months', 'cliffMonths', 'every', 'start'], 'schedule');
    const { months, cliffMonths = 0, every } = s;
    if (!Number.isInteger(months) || months < 1 || months > MAX_MONTHS) throw badRequest(`Vesting lasts a whole number of months, 1 to ${MAX_MONTHS}.`);
    if (!Number.isInteger(cliffMonths) || cliffMonths < 0 || cliffMonths > months) throw badRequest('The cliff is a whole number of months, from 0 to the vesting period.');
    if (!hasKey(CADENCES, every)) throw badRequest(`Vests come ${Object.keys(CADENCES).join(', ')}.`);
    if ((months - cliffMonths) % CADENCES[every] !== 0) {
      throw badRequest(`After a ${cliffMonths}-month cliff, ${months} months doesn't divide into ${CADENCE_LABELS[every]} vests.`);
    }
    const out = { type: 'periodic', months, cliffMonths, every };
    if (s.start != null) {
      out.start = checkDate(s.start, 'The vesting start');
      if (out.start < grantDate) throw badRequest('Vesting can\'t start before the grant date.');
    }
    return out;
  }
  if (s.type === 'explicit') {
    onlyKeys(s, ['type', 'vests'], 'schedule');
    if (!Array.isArray(s.vests) || !s.vests.length) throw badRequest('List at least one vest: a date and a number of shares.');
    if (s.vests.length > MAX_VESTS) throw badRequest(`At most ${MAX_VESTS} vests in one grant.`);
    const seen = new Set();
    const vests = s.vests.map((v) => {
      onlyKeys(v, ['date', 'shares'], 'vest', 'Each vest is an object: { date, shares }.');
      const date = checkDate(v.date, 'A vest date');
      if (date < grantDate) throw badRequest(`The vest on ${date} is before the grant date.`);
      if (seen.has(date)) throw badRequest(`Two vests on ${date}: put them in one.`);
      seen.add(date);
      return { date, shares: checkShares(v.shares, 'A vest\'s shares') };
    }).sort((a, b) => (a.date < b.date ? -1 : 1));
    const sum = vests.reduce((t, v) => t + v.shares, 0);
    if (totalShares != null && Math.abs(sum - totalShares) > 1e-4) {
      throw badRequest(`The vests add up to ${+sum.toFixed(4)} shares, not the grant's ${totalShares}.`);
    }
    return { type: 'explicit', vests };
  }
  throw badRequest('A schedule\'s type is "periodic" (a cliff, then regular vests) or "explicit" (dates and amounts).');
}

const GRANT_KEYS = ['label', 'security', 'grantDate', 'totalShares', 'schedule'];

/** A grant from a request, checked and normalised. Exported for the tests. */
export function validateGrant(body, { allowId = false } = {}) {
  onlyKeys(body, allowId ? [...GRANT_KEYS, 'id'] : GRANT_KEYS, 'grant', 'Send the grant as an object.');
  const grantDate = checkDate(body.grantDate, 'The grant date');
  // An explicit schedule can state the total itself.
  const explicitSum = isPlainObject(body.schedule) && body.schedule.type === 'explicit' && Array.isArray(body.schedule.vests)
    && body.totalShares == null
    ? body.schedule.vests.reduce((t, v) => t + (isPlainObject(v) && typeof v.shares === 'number' ? v.shares : 0), 0)
    : null;
  const totalShares = checkShares(body.totalShares ?? (explicitSum || undefined), 'Total shares');
  const schedule = checkSchedule(body.schedule, grantDate, totalShares);
  let label = body.label;
  if (label != null && typeof label !== 'string') throw badRequest('A label is text.');
  label = (label || '').trim().replace(/\s+/g, ' ');
  if (label.length > LABEL_MAX) throw badRequest(`A label is at most ${LABEL_MAX} characters.`);
  let security = body.security;
  if (security != null && typeof security !== 'string') throw badRequest('The stock is a ticker, like ACME.');
  security = (security || '').trim();
  if (security.length > SECURITY_MAX) throw badRequest('That ticker is too long.');
  if (security && !/^[A-Za-z0-9.:_-]+$/.test(security)) throw badRequest('A ticker is letters, digits and . - _ :');
  security = security ? (security.startsWith('id:') ? security : symbolOf(security)) : null;
  const out = { label: label || `Grant of ${grantDate}`, security, grantDate, totalShares, schedule };
  if (allowId && body.id != null) {
    if (!Number.isInteger(body.id) || body.id < 1 || body.id > 2 ** 31 - 1) throw badRequest('Not a valid id.');
    out.id = body.id;
  }
  return out;
}

// ---------- storage ----------

const readRow = (r) => ({
  id: r.id, label: r.label, security: r.security, grantDate: r.grant_date,
  totalShares: r.total_shares, schedule: JSON.parse(r.schedule),
});

export const listGrants = () => db.prepare('SELECT * FROM equity_grants ORDER BY grant_date, id').all().map(readRow);

function parseId(raw) {
  const s = String(raw ?? '');
  if (!/^[1-9]\d{0,9}$/.test(s) || Number(s) > 2 ** 31 - 1) throw badRequest('Not a valid id.');
  return Number(s);
}

function getGrant(id) {
  const row = db.prepare('SELECT * FROM equity_grants WHERE id = ?').get(id);
  if (!row) throw notFound('No grant with that id.');
  return readRow(row);
}

const insertGrant = (g, id = null) => db.prepare(`INSERT INTO equity_grants (id, label, security, grant_date, total_shares, schedule)
  VALUES (?, ?, ?, ?, ?, ?)`).run(id, g.label, g.security, g.grantDate, g.totalShares, JSON.stringify(g.schedule)).lastInsertRowid;

const countGrants = () => db.prepare('SELECT COUNT(*) AS n FROM equity_grants').get().n;
const tooMany = () => badRequest(`You can keep at most ${MAX_GRANTS} grants. Delete one first.`);

/**
 * Add a grant. Undo of a delete sends the deleted grant back with its `id`, so
 * it returns in its old place when that id is still free.
 */
export function createGrant(body) {
  const g = validateGrant(body, { allowId: true });
  return db.transaction(() => {
    if (countGrants() >= MAX_GRANTS) throw tooMany();
    const back = g.id != null && !db.prepare('SELECT 1 FROM equity_grants WHERE id = ?').get(g.id);
    return getGrant(Number(insertGrant(g, back ? g.id : null)));
  })();
}

/** Change a grant: the fields sent replace the stored ones, and the whole is checked again. */
export function updateGrant(rawId, patch) {
  const id = parseId(rawId);
  onlyKeys(patch, GRANT_KEYS, 'grant', 'Send the changes as an object.');
  const current = getGrant(id);
  const merged = { ...current, ...patch };
  delete merged.id;
  // A new explicit list without a total states its own total.
  if (Object.hasOwn(patch, 'schedule') && !Object.hasOwn(patch, 'totalShares') && patch.schedule?.type === 'explicit') delete merged.totalShares;
  const g = validateGrant(merged);
  db.prepare(`UPDATE equity_grants SET label = ?, security = ?, grant_date = ?, total_shares = ?, schedule = ?, updated_at = datetime('now')
    WHERE id = ?`).run(g.label, g.security, g.grantDate, g.totalShares, JSON.stringify(g.schedule), id);
  return getGrant(id);
}

/** Delete a grant and hand it back whole, so the page can offer Undo (POST it again). */
export function deleteGrant(rawId) {
  const id = parseId(rawId);
  const g = getGrant(id);
  db.prepare('DELETE FROM equity_grants WHERE id = ?').run(id);
  return g;
}

// ---------- schedules ----------

// Whole shares vest in whole shares: cumulative amounts are rounded down and
// the last vest takes what is left, so the parts add up to the grant exactly.
function splitCumulative(total, fractions) {
  const whole = Number.isInteger(total);
  const cum = fractions.map((f, i) => (i === fractions.length - 1 ? total
    : whole ? Math.floor(total * f + 1e-9) : Math.round(total * f * 1e4) / 1e4));
  return cum.map((c, i) => Math.round((c - (i ? cum[i - 1] : 0)) * 1e6) / 1e6);
}

/** Every vest of a grant, oldest first: [{ date, shares }]. */
export function vestsOf(grant) {
  const s = grant.schedule;
  if (s.type === 'explicit') return s.vests.map((v) => ({ date: v.date, shares: v.shares }));
  const step = CADENCES[s.every];
  const start = s.start || grant.grantDate;
  const points = [];
  for (let m = s.cliffMonths > 0 ? s.cliffMonths : step; m <= s.months; m += step) points.push(m);
  const shares = splitCumulative(grant.totalShares, points.map((m) => m / s.months));
  return points.map((m, i) => ({ date: addMonths(start, m), shares: shares[i] })).filter((v) => v.shares > 0);
}

export function describeSchedule(s) {
  if (s.type === 'explicit') return `${s.vests.length} vest${s.vests.length === 1 ? '' : 's'} on dates you entered`;
  const years = s.months % 12 === 0 ? `${s.months / 12} year${s.months === 12 ? '' : 's'}` : `${s.months} months`;
  const cliff = s.cliffMonths > 0 ? `a ${s.cliffMonths}-month cliff, then ` : '';
  return `${cliff}${CADENCE_LABELS[s.every]} over ${years}`;
}

// ---------- reading what is held ----------

const sym = { USD: '$', CAD: 'C$' };
/** Money inside a sentence: whole units from 1,000, cents below. */
export function money(n, currency) {
  const abs = Math.abs(n);
  const dec = abs >= 1000 || Number.isInteger(abs) ? 0 : 2;
  const num = abs.toLocaleString('en-US', { minimumFractionDigits: dec, maximumFractionDigits: dec });
  return `${n < 0 ? '−' : ''}${hasKey(sym, currency) ? sym[currency] : `${currency} `}${num}`;
}
const pctText = (n) => `${n >= 10 ? Math.round(n) : Math.round(n * 10) / 10}%`;
const sharesText = (n) => `${+n.toFixed(4)} share${n === 1 ? '' : 's'}`;

/**
 * Stock-plan positions: holdings of a security flagged as the employer's, or
 * with unvested shares, in accounts counted in net worth. One entry per
 * security and currency, with each account's part.
 */
function stockPositions(master) {
  const rows = db.prepare(`
    SELECT h.account_id, h.security_id, h.quantity, h.value, h.currency, h.unvested_quantity, h.unvested_value,
           s.ticker, s.name, s.type, s.close_price, s.currency AS security_currency,
           COALESCE(a.alias, a.name) AS account_name
    FROM holdings h
    JOIN securities s ON s.id = h.security_id
    JOIN accounts a ON a.id = h.account_id
    WHERE a.include_in_net_worth != 0 AND a.closed_at IS NULL`).all();
  const byKey = new Map();
  for (const r of rows) {
    const sec = { security_id: r.security_id, ticker: r.ticker, name: r.name, type: r.type, currency: r.security_currency || r.currency };
    if (isCashHolding(sec)) continue;
    const e = resolveSecurity(sec, master);
    const unvQ = r.unvested_quantity || 0;
    if (!e.employer_stock && !(unvQ > 0)) continue;
    const key = `${e.key}|${r.currency}`;
    let p = byKey.get(key);
    if (!p) {
      p = {
        key: e.key, ticker: r.ticker || null, name: r.name || r.ticker || e.key, currency: r.currency,
        employerStock: !!e.employer_stock, closePrice: r.close_price,
        vested: { shares: 0, value: 0 }, unvested: { shares: 0, value: 0, reported: false },
        accounts: [], securityIds: new Set(),
      };
      byKey.set(key, p);
    }
    p.securityIds.add(r.security_id);
    p.vested.shares += r.quantity || 0;
    p.vested.value += r.value || 0;
    if (r.unvested_quantity != null) p.unvested.reported = true;
    p.unvested.shares += unvQ;
    p.unvested.value += r.unvested_value || 0;
    p.accounts.push({
      id: r.account_id, name: r.account_name,
      vested: { shares: r.quantity || 0, value: round2(r.value || 0) },
      unvested: r.unvested_quantity == null ? null : { shares: unvQ, value: round2(r.unvested_value || 0) },
    });
  }
  for (const p of byKey.values()) {
    // Today's price: what the holdings imply, else the security's last close.
    p.price = p.vested.shares > 0 ? p.vested.value / p.vested.shares
      : p.unvested.shares > 0 && p.unvested.value > 0 ? p.unvested.value / p.unvested.shares
        : p.closePrice || null;
    p.price = p.price ? Math.round(p.price * 1e4) / 1e4 : null;
    p.vested.value = round2(p.vested.value);
    p.unvested.value = round2(p.unvested.value);
  }
  return [...byKey.values()];
}

/**
 * Unvested value already inside an account's balance, per currency. Custodians
 * differ: some report a balance of what is owned, some of owned plus unvested.
 * Whichever the balance lands closer to says which this one is; net worth here
 * then leaves the unvested part out, so the share counts vested shares only.
 */
function unvestedInBalances() {
  const rows = db.prepare(`
    SELECT a.id, a.currency, a.balance_current AS balance, SUM(h.value) AS owned, SUM(COALESCE(h.unvested_value, 0)) AS unvested
    FROM accounts a JOIN holdings h ON h.account_id = a.id
    WHERE a.include_in_net_worth != 0 AND a.closed_at IS NULL AND a.type = 'investment'
    GROUP BY a.id HAVING unvested > 0`).all();
  const out = {};
  for (const r of rows) {
    if (Math.abs(r.balance - (r.owned + r.unvested)) < Math.abs(r.balance - r.owned)) {
      out[r.currency] = round2((out[r.currency] || 0) + r.unvested);
    }
  }
  return out;
}

// Prices for securities nobody holds right now (a grant in a stock not yet
// delivered): the security's last close, by master key.
function closePrices() {
  const out = new Map();
  for (const s of db.prepare('SELECT id, ticker, name, type, close_price, currency FROM securities WHERE close_price > 0').all()) {
    const key = keyOf({ security_id: s.id, ticker: s.ticker });
    if (!out.has(key)) out.set(key, { price: s.close_price, currency: s.currency });
  }
  return out;
}

// ---------- inferring vests from the unvested quantity ----------

/**
 * Upcoming vests for a position with unvested shares and no grant entered.
 * From the account's own past vests (shares arriving in kind) when there are
 * at least two: their rhythm and their usual size. Otherwise the stated
 * assumption: equal quarterly parts over ASSUMED_YEARS.
 */
export function inferVests(position, asOf = today()) {
  const unvested = position.unvested.shares;
  if (!(unvested > 0)) return null;
  const from = addMonths(asOf, -36);
  const past = [];
  for (const a of position.accounts) {
    for (const r of flowRows(a.id, { flows: ['in_kind'], from, to: asOf })) {
      if (position.securityIds.has(r.security_id) && Number(r.quantity) > 0) past.push({ date: r.date, shares: Number(r.quantity) });
    }
  }
  past.sort((a, b) => (a.date < b.date ? -1 : 1));
  // One delivery split over two rows on a day is one vest.
  const days = [];
  for (const p of past) {
    const last = days[days.length - 1];
    if (last && last.date === p.date) last.shares += p.shares;
    else days.push({ ...p });
  }
  const whole = Number.isInteger(unvested);
  if (days.length >= 2) {
    const gaps = days.slice(1).map((d, i) => daysBetween(days[i].date, d.date));
    const months = median(gaps) / 30.44;
    const [every] = Object.entries(CADENCES).sort((a, b) => Math.abs(a[1] - months) - Math.abs(b[1] - months))[0];
    const step = CADENCES[every];
    const size = median(days.slice(-4).map((d) => d.shares));
    if (size > 0) {
      const lastVest = days[days.length - 1].date;
      let n = 1;
      while (addMonths(lastVest, step * n) <= asOf) n++;
      // Rounded on the running total, not vest by vest, so the vests add up to
      // exactly what is unvested (as splitCumulative does): a median of 62.5
      // rounded four times over was 252 shares out of 250.
      const vests = [];
      let raw = 0;
      let given = 0;
      while (unvested - raw > 1e-6 && vests.length < MAX_VESTS) {
        const date = addMonths(lastVest, step * n++);
        raw = Math.round((raw + Math.min(size, unvested - raw)) * 1e6) / 1e6;
        const upTo = unvested - raw <= 1e-6 ? unvested
          : whole ? Math.floor(raw + 1e-9) : Math.round(raw * 1e4) / 1e4;
        vests.push({ date, shares: Math.round((upTo - given) * 1e6) / 1e6 });
        given = upTo;
      }
      return {
        basis: 'history', every, vests: vests.filter((v) => v.shares > 0),
        mine: [sharesText(unvested), sharesText(size)],
        note: `Inferred from ${sharesText(unvested)} unvested and your last ${days.length} vests: `
          + `about ${sharesText(size)} ${CADENCE_LABELS[every]}. Enter the grant's schedule to replace this guess.`,
      };
    }
  }
  const parts = ASSUMED_YEARS * 4;
  const shares = splitCumulative(unvested, Array.from({ length: parts }, (_, i) => (i + 1) / parts));
  return {
    basis: 'assumed', every: 'quarterly', mine: [sharesText(unvested)],
    vests: shares.map((s, i) => ({ date: addMonths(asOf, 3 * (i + 1)), shares: s })).filter((v) => v.shares > 0),
    note: `Inferred: no schedule is entered and no past vests were found, so the ${sharesText(unvested)} unvested `
      + `are assumed to vest in equal quarterly parts over ${ASSUMED_YEARS} years. Enter the grant's schedule to replace this guess.`,
  };
}

// ---------- the view ----------

/**
 * Everything the Equity tab shows. `asOf` is for the tests; the app reads today.
 */
export function equityView({ asOf = today() } = {}) {
  const master = loadMaster();
  const positions = stockPositions(master);
  const grants = listGrants();
  const closes = closePrices();
  const until = addMonths(asOf, UPCOMING_MONTHS);
  const notes = [];

  // The stock a grant is in: as entered, or the one stock-plan stock held when
  // there is exactly one.
  const stockKeys = [...new Set(positions.map((p) => p.key))];
  const soleStock = stockKeys.length === 1 ? stockKeys[0] : null;
  const priceOf = (key) => {
    const p = positions.find((x) => x.key === key && x.price);
    if (p) return { price: p.price, currency: p.currency };
    return key && closes.has(key) ? closes.get(key) : null;
  };

  const upcoming = [];
  const grantViews = grants.map((g) => {
    const security = g.security || soleStock;
    const quote = security ? priceOf(security) : null;
    const vests = vestsOf(g).map((v) => ({
      ...v,
      vested: v.date <= asOf,
      estValue: quote && v.date > asOf ? round2(v.shares * quote.price) : null,
    }));
    const vestedShares = vests.filter((v) => v.vested).reduce((t, v) => t + v.shares, 0);
    const unvestedShares = Math.round((g.totalShares - vestedShares) * 1e6) / 1e6;
    const next = vests.find((v) => !v.vested) || null;
    for (const v of vests) {
      if (!v.vested && v.date <= until) {
        upcoming.push({ date: v.date, shares: v.shares, estValue: v.estValue, currency: quote?.currency || null, grantId: g.id, label: g.label, security, inferred: false });
      }
    }
    return {
      ...g,
      security,
      securityGuessed: !g.security && !!security,
      describe: describeSchedule(g.schedule),
      price: quote?.price ?? null,
      currency: quote?.currency ?? null,
      vestedShares: Math.round(vestedShares * 1e6) / 1e6,
      unvestedShares,
      vestedValue: quote ? round2(vestedShares * quote.price) : null,
      unvestedValue: quote ? round2(unvestedShares * quote.price) : null,
      next,
      done: !next,
      vests,
    };
  });
  if (grantViews.some((g) => !g.security)) {
    notes.push({ text: 'Some grants don\'t say which stock they are in, so their vests have no value. Edit the grant and add the ticker.', mine: [] });
  }

  // Per stock: what the custodian reports beside what the grants say, and an
  // inferred schedule where nothing is entered.
  const inferred = [];
  for (const p of positions) {
    const mine = grantViews.filter((g) => g.security === p.key);
    if (mine.length) {
      const byGrants = mine.reduce((t, g) => t + g.unvestedShares, 0);
      if (p.unvested.reported && Math.abs(byGrants - p.unvested.shares) >= 0.5) {
        const a = sharesText(Math.round(byGrants * 1e4) / 1e4);
        const b = sharesText(Math.round(p.unvested.shares * 1e4) / 1e4);
        notes.push({
          text: `${p.ticker || p.name}: your grants leave ${a} unvested, and the account reports ${b}. A grant may be missing or its schedule off.`,
          mine: [a, b],
        });
      }
      continue;
    }
    const guess = inferVests(p, asOf);
    if (!guess) continue;
    const vests = guess.vests.map((v) => ({ ...v, estValue: p.price ? round2(v.shares * p.price) : null }));
    inferred.push({
      security: p.key, ticker: p.ticker, name: p.name, currency: p.currency, unvestedShares: p.unvested.shares,
      basis: guess.basis, every: guess.every, note: guess.note, mine: guess.mine, vests,
    });
    for (const v of vests) {
      if (v.date <= until) upcoming.push({ date: v.date, shares: v.shares, estValue: v.estValue, currency: p.currency, grantId: null, label: p.ticker || p.name, security: p.key, inferred: true });
    }
  }
  upcoming.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (a.label || '').localeCompare(b.label || '')));

  // Employer stock against net worth, per currency, vested shares only.
  const inBalances = unvestedInBalances();
  const currencies = [...new Set(positions.map((p) => p.currency))];
  const shares = currencies.map((currency) => {
    const emp = positions.filter((p) => p.currency === currency && p.employerStock);
    const vestedValue = round2(emp.reduce((t, p) => t + p.vested.value, 0));
    const unvestedValue = round2(positions.filter((p) => p.currency === currency).reduce((t, p) => t + p.unvested.value, 0));
    const reported = currentValue('net_worth', currency);
    const leftOut = inBalances[currency] || 0;
    const netWorth = round2(reported - leftOut);
    const share = netWorth > 0 ? round2((vestedValue / netWorth) * 100) : null;
    const unvestedShare = netWorth > 0 ? round2((unvestedValue / netWorth) * 100) : null;
    const concentrated = share != null && share > CONCENTRATION_NOTE_PCT;
    let note = null;
    if (concentrated) {
      const names = emp.map((p) => p.ticker || p.name).join(' and ');
      const v = money(vestedValue, currency);
      const s = pctText(share);
      note = {
        text: `Vested ${names} stock is ${v}, ${s} of your ${currency} net worth: more than ${CONCENTRATION_NOTE_PCT}% riding on the company that also pays your salary.`,
        mine: [v, s],
      };
    }
    return {
      currency, vestedValue, unvestedValue, netWorth, netWorthReported: reported,
      unvestedLeftOut: leftOut, share, unvestedShare, concentrated, note,
      employerStock: emp.length > 0,
    };
  });
  if (positions.some((p) => !p.employerStock)) {
    const names = positions.filter((p) => !p.employerStock).map((p) => p.ticker || p.name).join(', ');
    notes.push({ text: `${names} has unvested shares but isn't marked as your employer's stock, so it isn't counted in the share of net worth. Mark it in "What each holding is" on Investments if it is.`, mine: [] });
  }

  return {
    asOf,
    threshold: CONCENTRATION_NOTE_PCT,
    upcomingMonths: UPCOMING_MONTHS,
    maxGrants: MAX_GRANTS,
    cadences: Object.keys(CADENCES).map((key) => ({ key, label: CADENCE_LABELS[key], months: CADENCES[key] })),
    positions: positions.map(({ closePrice, securityIds, ...p }) => p),
    shares,
    grants: grantViews,
    inferred,
    upcoming,
    notes,
  };
}

/** Whether the Equity tab shows: employer stock or unvested shares held, or a grant entered. */
export function hasEquity() {
  if (db.prepare('SELECT 1 FROM equity_grants LIMIT 1').get()) return true;
  if (db.prepare(`SELECT 1 FROM holdings h JOIN accounts a ON a.id = h.account_id
    WHERE h.unvested_quantity > 0 AND a.include_in_net_worth != 0 AND a.closed_at IS NULL LIMIT 1`).get()) return true;
  const flagged = new Set(db.prepare('SELECT key FROM securities_master WHERE employer_stock = 1').all().map((r) => r.key));
  if (!flagged.size) return false;
  return db.prepare(`SELECT h.security_id, s.ticker FROM holdings h JOIN securities s ON s.id = h.security_id
    JOIN accounts a ON a.id = h.account_id WHERE a.include_in_net_worth != 0 AND a.closed_at IS NULL`).all()
    .some((r) => flagged.has(keyOf(r)));
}

// ---------- importing vest events ----------

function splitCsvLine(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') quoted = false; else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { out.push(cur.trim()); cur = ''; } else cur += c;
  }
  out.push(cur.trim());
  return out;
}

const HEADERS = {
  date: ['date', 'vest date', 'vest_date', 'vesting date', 'release date'],
  shares: ['shares', 'quantity', 'qty', 'units', 'shares vesting'],
  grant: ['grant', 'grant name', 'grant id', 'grant_id', 'award', 'award id', 'label'],
  grantDate: ['grant date', 'grant_date', 'award date'],
  security: ['ticker', 'symbol', 'security', 'stock'],
};

/**
 * Vest events from a CSV: a header row naming at least a date and a shares
 * column, and optionally the grant each row belongs to, its grant date and the
 * ticker. Rows of one grant become one grant with an explicit schedule. All or
 * nothing; `dryRun` only reads it back.
 */
export function importVestCsv(body) {
  onlyKeys(body, ['csv', 'dryRun', 'security'], 'import', 'Send { csv }.');
  if (typeof body.csv !== 'string' || !body.csv.trim()) throw badRequest('Paste the CSV of vest events.');
  if (body.csv.length > CSV_MAX) throw badRequest('That file is too large for a list of vests.');
  if (body.dryRun != null && typeof body.dryRun !== 'boolean') throw badRequest('dryRun is true or false.');
  const lines = body.csv.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) throw badRequest('The CSV needs a header row and at least one vest.');
  const head = splitCsvLine(lines[0]).map((h) => h.toLowerCase().replace(/\s+/g, ' '));
  const col = {};
  for (const [k, names] of Object.entries(HEADERS)) {
    const i = head.findIndex((h) => names.includes(h));
    if (i >= 0) col[k] = i;
  }
  if (col.date == null || col.shares == null) throw badRequest('The header row needs a date column and a shares column.');
  const groups = new Map();
  lines.slice(1).forEach((line, n) => {
    const cells = splitCsvLine(line);
    const row = n + 2;
    const date = cells[col.date];
    const sharesText0 = (cells[col.shares] || '').replace(/,/g, '');
    const shares = /^\d+(\.\d+)?$/.test(sharesText0) ? Number(sharesText0) : NaN;
    if (!isIsoDate(date)) throw badRequest(`Row ${row}: "${date || ''}" isn't a date (YYYY-MM-DD).`);
    if (!(shares > 0)) throw badRequest(`Row ${row}: shares must be a number above zero.`);
    const name = col.grant != null && cells[col.grant] ? cells[col.grant] : 'Imported vests';
    if (!groups.has(name) && groups.size >= MAX_GRANTS) throw tooMany();
    const g = groups.get(name) || { label: name, vests: new Map(), grantDate: null, security: null };
    g.vests.set(date, Math.round(((g.vests.get(date) || 0) + shares) * 1e6) / 1e6);
    const gd = col.grantDate != null ? cells[col.grantDate] : '';
    if (gd) {
      if (!isIsoDate(gd)) throw badRequest(`Row ${row}: "${gd}" isn't a grant date (YYYY-MM-DD).`);
      if (g.grantDate && g.grantDate !== gd) throw badRequest(`Row ${row}: "${name}" has two grant dates.`);
      g.grantDate = gd;
    }
    const sec = col.security != null ? cells[col.security] : '';
    if (sec) {
      if (g.security && symbolOf(g.security) !== symbolOf(sec)) throw badRequest(`Row ${row}: "${name}" has two tickers, ${g.security} and ${sec}.`);
      g.security = sec;
    }
    groups.set(name, g);
  });
  const grants = [...groups.values()].map((g) => {
    const vests = [...g.vests].map(([date, shares]) => ({ date, shares })).sort((a, b) => (a.date < b.date ? -1 : 1));
    return validateGrant({
      label: g.label,
      security: g.security || body.security || null,
      grantDate: g.grantDate || vests[0].date,
      schedule: { type: 'explicit', vests },
    });
  });
  if (body.dryRun) {
    if (countGrants() + grants.length > MAX_GRANTS) throw tooMany();
    return { dryRun: true, grants };
  }
  return db.transaction(() => {
    if (countGrants() + grants.length > MAX_GRANTS) throw tooMany();
    const created = grants.map((g) => getGrant(Number(insertGrant(g))));
    return { dryRun: false, grants: created };
  })();
}
