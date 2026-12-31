import db, { getSetting, setSetting } from './db.js';
import { today as localToday } from './analytics.js';

// Exchange rates: one table, by date (fx_rates, migration 5). Each row is how
// many units of a currency one US dollar bought on the day the rate was
// published, so any pair is two lookups and a division, and a past date reads
// the rate that was current then rather than today's.
//
// Rates come from a public feed (ECB reference rates via Frankfurter) at most
// once a day; `fx_date` records the last day the feed was asked. With no
// network the last rates kept are used and said to be stale; with none at all,
// USD/CAD falls back to a fixed figure and says so.

const FALLBACK_USD_CAD = 1.37;
const FEED = 'https://api.frankfurter.dev/v1/latest?base=USD';
const OFFLINE_COOLDOWN_MS = 10 * 60 * 1000;
let lastOfflineAt = 0;

const isCode = (c) => /^[A-Z]{3}$/.test(String(c || ''));

// Units of `currency` per US dollar on `date` (the latest published on or
// before it), or null when nothing is known.
function perUsd(currency, date) {
  if (currency === 'USD') return { per: 1, date: null };
  const row = db.prepare(`SELECT per_usd, date FROM fx_rates WHERE currency = ? AND date <= ? ORDER BY date DESC LIMIT 1`).get(currency, date)
    // Asked about a day before the first rate kept: the earliest is the best there is.
    || db.prepare(`SELECT per_usd, date FROM fx_rates WHERE currency = ? ORDER BY date ASC LIMIT 1`).get(currency);
  if (row) return { per: row.per_usd, date: row.date };
  // A rate written by an older FinStore, before the table.
  if (currency === 'CAD') {
    const legacy = Number(getSetting('fx_usd_cad'));
    if (legacy > 0) return { per: legacy, date: getSetting('fx_date') };
  }
  return null;
}

// How many `to` one `from` buys on `date`: { rate, date, later } or null.
// Synchronous and offline: it reads what refreshRates() has stored. `later`
// is true when no rate on or before `date` is kept and one published after it
// stood in — worth saying wherever the figure is shown.
export function rateOn(from, to, date = localToday()) {
  if (!isCode(from) || !isCode(to)) return null;
  if (from === to) return { rate: 1, date, later: false };
  const a = perUsd(from, date);
  const b = perUsd(to, date);
  if (!a || !b) return null;
  const dates = [a.date, b.date].filter(Boolean).sort();
  return { rate: b.per / a.per, date: dates[0] || date, later: dates.some((d) => d > date) };
}

// Rates into `to` for each of `currencies`: { CAD: 1.37, ... }, leaving out
// any with no rate known.
export function ratesTo(to, currencies, date = localToday()) {
  const out = {};
  let asOf = null;
  for (const c of currencies) {
    if (c === to) continue;
    const r = rateOn(c, to, date);
    if (!r) continue;
    out[c] = r.rate;
    if (!asOf || r.date < asOf) asOf = r.date;
  }
  return { rates: out, date: asOf };
}

export function storeRates(date, perUsdByCurrency, source = 'manual') {
  const ins = db.prepare(`INSERT INTO fx_rates (date, currency, per_usd, source) VALUES (?, ?, ?, ?)
    ON CONFLICT(date, currency) DO UPDATE SET per_usd = excluded.per_usd, source = excluded.source`);
  db.transaction(() => {
    for (const [c, v] of Object.entries(perUsdByCurrency)) {
      const n = Number(v);
      if (isCode(c) && c !== 'USD' && Number.isFinite(n) && n > 0) ins.run(date, c, n, source);
    }
  })();
}

// Ask the feed once a day. Returns where today's rates came from.
export async function refreshRates() {
  const today = localToday();
  if (getSetting('fx_date') === today) return 'cached';
  if (lastOfflineAt && Date.now() - lastOfflineAt < OFFLINE_COOLDOWN_MS) return 'offline';
  try {
    const res = await fetch(FEED, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`fx http ${res.status}`);
    const data = await res.json();
    if (!data?.rates?.CAD) throw new Error('fx missing rates');
    storeRates(/^\d{4}-\d{2}-\d{2}$/.test(data.date || '') ? data.date : today, data.rates, 'frankfurter');
    // Still written for readers of the single-rate setting (tax.js).
    setSetting('fx_usd_cad', data.rates.CAD);
    setSetting('fx_date', today);
    lastOfflineAt = 0;
    return 'frankfurter';
  } catch {
    lastOfflineAt = Date.now();
    return 'offline';
  }
}

// Returns { rate: CAD per 1 USD, date, source }. Kept for the status line and
// the overview, which predate the table.
export async function getUsdCad() {
  const how = await refreshRates();
  const r = rateOn('USD', 'CAD');
  if (!r) return { rate: FALLBACK_USD_CAD, date: null, source: 'fallback' };
  return { rate: r.rate, date: r.date, source: how === 'offline' ? 'stale-cache' : how };
}
