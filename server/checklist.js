import db, { getSetting, setSetting } from './db.js';
import { bucketFor, getConfig as registeredConfig } from './registered.js';
import { autoSyncConfig } from './autosync.js';
import { today, daysBetween } from './analytics.js';

// "Finish setting up": the inputs FinStore can't read from a bank feed.
//
// Half the analysis modules refuse to speak until a person hands them one
// number — an APR, a CRA room figure, a house value — and each asks for it on
// its own page. Nobody tours eight pages looking for empty boxes, so this is the
// one list of what is still missing, in the order it changes the answers most.
// Every item is computed from the data, never stored as "done": entering the APR
// completes the item because the APR exists, not because a box was ticked.
//
// An item can be skipped ("I don't own anything Plaid can't see") — that is the
// only state kept, and it never hides an item that would be about money already
// being lost (an unknown debt rate).

const SKIP_KEY = 'checklist_skipped';
const HOME_KEY = 'checklist_home_hidden';
// Home shows the list only while the ledger is new. After this many days of
// history it lives in Settings → Your data alone.
export const FIRST_RUN_DAYS = 30;

const skipped = () => {
  try { return new Set(JSON.parse(getSetting(SKIP_KEY) || '[]')); } catch { return new Set(); }
};

import { badRequest } from './errors.js';

const SKIPPABLE_KEYS = new Set(['manual', 'budgets', 'cra_room', 'goal', 'autosync']);

export function skipChecklistItem(key, skip = true) {
  if (typeof key !== 'string' || !SKIPPABLE_KEYS.has(key)) {
    throw badRequest('That checklist item cannot be skipped.');
  }
  const s = skipped();
  if (skip) s.add(key); else s.delete(key);
  setSetting(SKIP_KEY, JSON.stringify([...s]));
}

// "Finish later" on Home: the list stays in Settings.
export function hideChecklistFromHome(hidden = true) {
  if (hidden) setSetting(HOME_KEY, '1');
  else db.prepare('DELETE FROM settings WHERE key = ?').run(HOME_KEY);
}

const count = (sql, ...args) => db.prepare(sql).get(...args).n;

// First run: no bank linked yet, or the oldest balance a linked bank has sent
// is under FIRST_RUN_DAYS old. Demo data, which ships with years of history,
// is never a first run.
function isFirstRun(asOf) {
  const oldest = db.prepare(`
    SELECT MIN(s.date) AS d FROM balance_snapshots s
    JOIN accounts a ON a.id = s.account_id JOIN items i ON i.id = a.item_id
    WHERE COALESCE(i.is_demo, 0) = 0 AND COALESCE(i.is_manual, 0) = 0`).get()?.d;
  if (!oldest) return db.prepare('SELECT COUNT(*) AS n FROM items WHERE COALESCE(is_demo, 0) = 1').get().n === 0;
  return daysBetween(oldest, asOf) < FIRST_RUN_DAYS;
}

export function checklist({ asOf = today() } = {}) {
  const skip = skipped();
  const items = [];
  const add = (it) => items.push({ skippable: true, ...it, skipped: it.skippable !== false && skip.has(it.key) });

  const linked = count(`SELECT COUNT(*) AS n FROM items WHERE COALESCE(is_manual, 0) = 0`);
  add({
    key: 'connect',
    label: 'Connect a bank',
    why: 'Everything else reads from what a bank sends.',
    done: linked > 0,
    skippable: false,
    action: { page: 'Accounts' },
  });

  const manual = count(`SELECT COUNT(*) AS n FROM accounts a JOIN items i ON i.id = a.item_id WHERE i.is_manual = 1`);
  add({
    key: 'manual',
    label: 'Add what Plaid can’t see',
    why: 'A home, a car, a loan from family — net worth is a different number without them.',
    done: manual > 0,
    action: { page: 'Accounts' },
  });

  // Only debt with a balance needs a rate: a paid-off card costs nothing.
  const noRate = count(`SELECT COUNT(*) AS n FROM accounts WHERE type IN ('credit', 'loan') AND balance_current > 0 AND apr IS NULL AND include_in_net_worth = 1`);
  const debts = count(`SELECT COUNT(*) AS n FROM accounts WHERE type IN ('credit', 'loan') AND balance_current > 0 AND include_in_net_worth = 1`);
  if (debts > 0) {
    add({
      key: 'apr',
      label: noRate ? `Enter the interest rate on ${noRate} debt${noRate === 1 ? '' : 's'}` : 'Debt interest rates',
      why: 'Some banks send rates; for the rest the payoff plan won’t guess one.',
      done: noRate === 0,
      skippable: false,
      action: { page: 'Wealth', params: { tab: 'debt' } },
    });
  }

  const budgets = count(`SELECT COUNT(*) AS n FROM budgets`);
  add({
    key: 'budgets',
    label: 'Set monthly budgets',
    why: 'Suggested from your own months — one click to accept.',
    done: budgets > 0,
    action: { page: 'Month' },
  });

  // CRA room is the one figure FinStore will not estimate. Ask only for the
  // registered account types this person actually holds.
  // The same accounts Plan → Room tracks (registered.js): the person's own —
  // counted in net worth — in any currency.
  const cad = db.prepare(`SELECT subtype, name FROM accounts WHERE type = 'investment' AND include_in_net_worth != 0`).all();
  const held = new Set(cad.map((a) => bucketFor(a.subtype, a.name)).filter((k) => k && k !== 'resp'));
  if (held.size) {
    const known = registeredConfig().startingRoom;
    const missing = [...held].filter((k) => !known[k]);
    add({
      key: 'cra_room',
      label: missing.length ? `Paste your ${missing.map((k) => k.toUpperCase()).join(' / ')} room from CRA My Account` : 'Contribution room from the CRA',
      why: 'Room depends on years of history no bank feed carries.',
      done: missing.length === 0,
      action: { page: 'Plan', params: { tab: 'room' } },
    });
  }

  const goals = count(`SELECT COUNT(*) AS n FROM goals`);
  add({
    key: 'goal',
    label: 'Pick something to aim at',
    why: 'An emergency fund, a down payment, a card paid off.',
    done: goals > 0,
    action: { page: 'Plan' },
  });

  if (!autoSyncConfig().enabled) {
    add({
      key: 'autosync',
      label: 'Turn daily sync back on',
      why: 'Net-worth history only grows on days FinStore syncs.',
      done: false,
      action: { page: 'Accounts', params: { tab: 'preferences' } },
    });
  }

  const open = items.filter((i) => !i.done && !i.skipped);
  const complete = open.length === 0;
  const hiddenFromHome = getSetting(HOME_KEY) === '1';
  return {
    items, remaining: open.length, total: items.length, complete,
    hiddenFromHome,
    // Whether Home shows it: first run, something left to do, not put off.
    onHome: !complete && !hiddenFromHome && isFirstRun(asOf),
  };
}
