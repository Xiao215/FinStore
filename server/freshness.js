import db from './db.js';
import { localDate, today as localToday, daysBetween } from './analytics.js';

// How current the numbers are. Everything that reads "this month so far" or
// "your usual pace" assumes the ledger reaches today; when syncing has stopped
// it doesn't, and an empty November used to read as "you spent $0 and are 100%
// under your usual pace". This is the one place that knows how far the data
// actually reaches, so the rest can say so or stay quiet.
//
// Staleness is judged per currency, over the accounts money is spent from
// (chequing, savings, cards): those are what the month, safe-to-spend and
// forecast are built on. A brokerage that lags, or a Canadian bank that broke,
// says so in the problems list without hiding a current US month.

export const STALE_AFTER_DAYS = 2;
const CASH_TYPES = new Set(['depository', 'credit']);

// items.last_sync is SQLite's datetime('now'): UTC, 'YYYY-MM-DD HH:MM:SS'.
const localDayOf = (utc) => (utc ? localDate(new Date(`${utc.replace(' ', 'T')}Z`)) : null);
// The oldest feed that has ever synced. One that never has (a bank linked a
// minute ago whose first sync failed) says nothing about how far the others
// reach; only when none has synced is there nothing current at all.
const oldest = (days) => {
  const known = days.filter(Boolean);
  return known.length ? known.reduce((m, d) => (d < m ? d : m)) : null;
};

export function freshness({ asOf = localToday() } = {}) {
  // Only feeds that are supposed to keep arriving count. Hand-added accounts,
  // CSV imports and connections set aside with "Disconnect" are as current as
  // the person keeps them, and say so themselves.
  const rows = db.prepare(`
    SELECT i.id, i.institution_name, i.status, i.status_detail, i.last_sync, i.next_retry_at,
           a.type, a.currency
    FROM items i JOIN accounts a ON a.item_id = i.id AND a.closed_at IS NULL
    WHERE i.is_manual = 0 AND i.status != 'disconnected'`).all();
  if (!rows.length) return { linked: false, dataAsOf: null, staleDays: 0, stale: false, byCurrency: {}, problems: [] };

  const items = new Map();
  const cash = new Map(); // currency -> Map(itemId -> day)
  for (const r of rows) {
    if (!items.has(r.id)) items.set(r.id, r);
    if (CASH_TYPES.has(r.type)) {
      if (!cash.has(r.currency)) cash.set(r.currency, new Map());
      cash.get(r.currency).set(r.id, localDayOf(r.last_sync));
    }
  }
  const verdict = (dataAsOf) => {
    const staleDays = dataAsOf ? Math.max(0, daysBetween(dataAsOf, asOf)) : null;
    // Nothing ever synced counts as stale: there is nothing current to show.
    return { dataAsOf, staleDays, stale: dataAsOf == null || staleDays >= STALE_AFTER_DAYS };
  };
  const byCurrency = {};
  for (const [cur, feeds] of cash) byCurrency[cur] = verdict(oldest([...feeds.values()]));

  const problems = [...items.values()]
    .filter((i) => i.status !== 'ok')
    .map((i) => ({
      itemId: i.id, institution: i.institution_name, status: i.status, detail: i.status_detail,
      lastSync: i.last_sync, nextRetryAt: i.next_retry_at,
    }));
  // The headline: the oldest cash feed in any currency. If any currency has
  // never synced (dataAsOf == null), surface that directly instead of pairing
  // staleDays: 0 with stale: true.
  const values = Object.values(byCurrency);
  const anyNeverSynced = values.some((v) => v.dataAsOf == null);
  const overall = anyNeverSynced
    ? { dataAsOf: oldest(values.map((v) => v.dataAsOf)), staleDays: null, stale: true }
    : verdict(oldest(values.map((v) => v.dataAsOf)));
  const anyCash = values.length > 0;
  return {
    linked: true,
    ...(anyCash ? overall : { dataAsOf: null, staleDays: 0, stale: false }),
    byCurrency,
    problems,
  };
}

// Whether figures in this currency can be read as current.
export const staleIn = (fresh, currency) => !!fresh?.byCurrency?.[currency]?.stale;
