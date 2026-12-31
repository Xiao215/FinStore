import db from './db.js';

// Daily closing prices, cached in security_prices.
//
// Source of record is Yahoo's public chart endpoint: no API key, so a fresh
// FinStore install works with zero extra signup. It is an undocumented endpoint
// though, so every failure path falls back to prices embedded in the user's own
// Plaid transaction records — which is also the ONLY source for untickered
// holdings like 401(k) collective trusts.

const iso = (d) => new Date(d).toISOString().slice(0, 10);

// Prepared per call — module-scope statements would pin the pre-switchDb connection
const upsertPrice = { run: (...a) => db.prepare(
  'INSERT OR REPLACE INTO security_prices (security_id, date, close, source) VALUES (?, ?, ?, ?)'
).run(...a) };

async function fetchYahooCloses(ticker, fromDate, { expectedCurrency = null } = {}) {
  const period1 = Math.floor(new Date(fromDate + 'T00:00:00Z').getTime() / 1000);
  const period2 = Math.floor(Date.now() / 1000);
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}`
    + `?period1=${period1}&period2=${period2}&interval=1d`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; FinStore/1.0)' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`yahoo http ${res.status}`);
  const json = await res.json();
  const r = json?.chart?.result?.[0];
  const reportedCurrency = r?.meta?.currency ? String(r.meta.currency).toUpperCase() : null;
  if (expectedCurrency && reportedCurrency && reportedCurrency !== String(expectedCurrency).toUpperCase()) {
    throw new Error(`yahoo: currency mismatch (${reportedCurrency} != ${expectedCurrency})`);
  }
  const stamps = r?.timestamp;
  const closes = r?.indicators?.quote?.[0]?.close;
  if (!stamps || !closes) throw new Error('yahoo: no series');
  const out = [];
  for (let i = 0; i < stamps.length; i++) {
    if (closes[i] == null) continue;
    out.push({ date: iso(stamps[i] * 1000), close: closes[i] });
  }
  if (!out.length) throw new Error('yahoo: empty series');
  return out;
}

// Canadian brokerages often report bare TSX symbols (VEQT, VFV, TD, CASH) with
// currency = 'CAD' and no exchange suffix. Sending the bare symbol to Yahoo
// either 404s or resolves to the US listing in USD (or a different US company
// altogether, e.g. T = AT&T instead of Telus, CASH = Pathward instead of Global X).
export function yahooSymbolsFor(ticker, currency) {
  const sym = String(ticker || '').trim();
  if (!sym) return [];
  if (sym.includes('.')) return [sym];
  if (String(currency || '').toUpperCase() === 'CAD') {
    return [`${sym}.TO`, `${sym}.NE`, `${sym}.V`];
  }
  return [sym];
}

// Prices the user's own transactions imply — sparse, but real and always available.
function txDerivedCloses(securityId) {
  return db.prepare(`
    SELECT date, AVG(price) AS close
    FROM investment_transactions
    WHERE security_id = ? AND price > 0 AND quantity != 0
    GROUP BY date ORDER BY date`).all(securityId);
}

const CASH_TYPES = new Set(['cash', 'money market']);

// Ensure we have a price series for every security we hold, back to `fromDate`.
// Returns a per-security note describing which source won, for honest UI copy.
export async function ensurePrices(fromDate) {
  const securities = db.prepare(`
    SELECT DISTINCT s.id, s.ticker, s.name, s.type, s.close_price, s.currency
    FROM securities s
    WHERE s.id IN (SELECT security_id FROM holdings)
       OR s.id IN (SELECT security_id FROM investment_transactions WHERE security_id IS NOT NULL)`).all();

  const notes = [];
  for (const sec of securities) {
    // Cash and money-market sit at $1 — no network call needed, but a row is still
    // required: the reconstructor treats "no price series" as unpriceable and skips
    // the whole day, so a single anchor point at 1.0 covers all dates via carry-forward.
    const isSyntheticCash = String(sec.id).startsWith('CUR:')
      || String(sec.ticker || '').toUpperCase().startsWith('CUR:');
    if (CASH_TYPES.has((sec.type || '').toLowerCase()) || isSyntheticCash) {
      upsertPrice.run(sec.id, fromDate, 1, 'cash');
      notes.push({ id: sec.id, label: sec.ticker || sec.name, source: 'cash' });
      continue;
    }

    let got = 0;
    const candidates = yahooSymbolsFor(sec.ticker, sec.currency);
    if (candidates.length) {
      let lastErr = null;
      for (const sym of candidates) {
        try {
          const series = await fetchYahooCloses(sym, fromDate, { expectedCurrency: sec.currency });
          const write = db.transaction(() => {
            for (const p of series) upsertPrice.run(sec.id, p.date, p.close, 'yahoo');
          });
          write();
          got = series.length;
          notes.push({ id: sec.id, label: sym, source: 'market', points: got });
          break;
        } catch (e) {
          lastErr = e;
        }
      }
      if (!got && lastErr) {
        notes.push({ id: sec.id, label: sec.ticker, source: 'market-failed', error: lastErr.message });
      }
    }

    if (!got) {
      const derived = txDerivedCloses(sec.id);
      if (derived.length) {
        const write = db.transaction(() => {
          for (const p of derived) upsertPrice.run(sec.id, p.date, p.close, 'transactions');
        });
        write();
        notes.push({ id: sec.id, label: sec.ticker || sec.name, source: 'transactions', points: derived.length });
      } else if (sec.close_price) {
        upsertPrice.run(sec.id, iso(Date.now()), sec.close_price, 'current-only');
        notes.push({ id: sec.id, label: sec.ticker || sec.name, source: 'current-only' });
      }
    }
  }
  return notes;
}

// security_id -> sorted [{date, close}], for carry-forward/interpolated lookup
export function loadPriceSeries() {
  const rows = db.prepare('SELECT security_id, date, close FROM security_prices ORDER BY security_id, date').all();
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.security_id)) map.set(r.security_id, []);
    map.get(r.security_id).push({ date: r.date, close: r.close });
  }
  return map;
}

// Price on `date`: exact, else linear interpolation between neighbours, else
// carry the nearest end. Interpolation matters for sparse transaction-derived
// series — a 401(k) trust priced 7 times shouldn't render as a step function.
export function priceOn(series, date) {
  if (!series?.length) return null;
  let lo = null, hi = null;
  for (const p of series) {
    if (p.date === date) return p.close;
    if (p.date < date) lo = p; else { hi = p; break; }
  }
  if (lo && hi) {
    const span = (new Date(hi.date) - new Date(lo.date)) || 1;
    const t = (new Date(date) - new Date(lo.date)) / span;
    return lo.close + (hi.close - lo.close) * t;
  }
  return (lo || hi).close;
}
