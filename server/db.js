import Database from 'better-sqlite3';
import fs from 'fs';
import { DATA_DIR, dbPath } from './config.js';
import { snapshotDatabase } from './backup.js';

// Each Plaid environment keeps its OWN database, so a sandbox playground can
// never mix with (or even see) the real production ledger. Demo data gets its
// own file too — seeded fake data never touches a real one.
// FINSTORE_DB_DIR points a scratch/test instance at a different directory,
// keeping the real ledger safe.

export { dbPath };

const SCHEMA = `
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY,
  plaid_item_id TEXT UNIQUE NOT NULL,
  access_token TEXT,
  institution_name TEXT NOT NULL,
  institution_id TEXT,
  status TEXT NOT NULL DEFAULT 'ok',
  tx_cursor TEXT,
  is_demo INTEGER NOT NULL DEFAULT 0,
  last_sync TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  plaid_account_id TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  official_name TEXT,
  mask TEXT,
  type TEXT NOT NULL,          -- depository | credit | loan | investment | other
  subtype TEXT,
  currency TEXT NOT NULL DEFAULT 'USD',
  balance_current REAL NOT NULL DEFAULT 0,
  balance_available REAL,
  credit_limit REAL,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS balance_snapshots (
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  date TEXT NOT NULL,          -- YYYY-MM-DD
  balance REAL NOT NULL,
  PRIMARY KEY (account_id, date)
);

CREATE TABLE IF NOT EXISTS transactions (
  id TEXT PRIMARY KEY,         -- plaid transaction_id or demo id
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  name TEXT NOT NULL,
  merchant TEXT,
  amount REAL NOT NULL,        -- Plaid convention: positive = money out
  currency TEXT NOT NULL,
  category TEXT,               -- personal_finance_category.primary
  category_detail TEXT,
  pending INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_tx_date ON transactions(date);
CREATE INDEX IF NOT EXISTS idx_tx_account ON transactions(account_id);

CREATE TABLE IF NOT EXISTS securities (
  id TEXT PRIMARY KEY,         -- plaid security_id or demo ticker
  ticker TEXT,
  name TEXT,
  type TEXT,                   -- etf | equity | mutual fund | cash | ...
  close_price REAL,
  currency TEXT NOT NULL DEFAULT 'USD'
);

CREATE TABLE IF NOT EXISTS holdings (
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  security_id TEXT NOT NULL REFERENCES securities(id),
  quantity REAL NOT NULL,
  value REAL NOT NULL,
  cost_basis REAL,
  currency TEXT NOT NULL DEFAULT 'USD',
  unvested_quantity REAL,
  unvested_value REAL,
  PRIMARY KEY (account_id, security_id)
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

-- Buys/sells/dividends/contributions: the raw material for reconstructing
-- what each investment account was worth before we started snapshotting.
CREATE TABLE IF NOT EXISTS investment_transactions (
  id TEXT PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  security_id TEXT,
  date TEXT NOT NULL,
  type TEXT,
  subtype TEXT,
  quantity REAL,
  price REAL,
  amount REAL,
  fees REAL,
  name TEXT,
  currency TEXT NOT NULL DEFAULT 'USD'
);
CREATE INDEX IF NOT EXISTS idx_invtx_acct ON investment_transactions(account_id, date);

-- Daily close cache. Tickered securities come from a public price feed;
-- untickered ones (401k collective trusts) fall back to prices embedded in
-- the user's own transaction records.
CREATE TABLE IF NOT EXISTS security_prices (
  security_id TEXT NOT NULL,
  date TEXT NOT NULL,
  close REAL NOT NULL,
  source TEXT,
  PRIMARY KEY (security_id, date)
);

-- "Always file this merchant under that category." Plaid's guesses are decent
-- for chains and poor for anything local, and one wrong category quietly bends
-- every budget, insight and chart that reads it. A rule is a correction that
-- keeps applying — including to transactions that arrive next month.
-- This is the original shape, kept so every database is built the same way;
-- migration 3 rebuilds it as rules v2 (no UNIQUE, nullable category, kind and
-- name actions, amount/account/direction conditions). Read MIGRATIONS[3] for
-- the columns a running database has.
CREATE TABLE IF NOT EXISTS category_rules (
  id INTEGER PRIMARY KEY,
  match_type TEXT NOT NULL DEFAULT 'merchant',  -- merchant (normalized key) | transaction (one row)
  pattern TEXT NOT NULL,                        -- the merchant key, or a transaction id
  label TEXT,                                   -- what the merchant looked like when the rule was made
  category TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (match_type, pattern)
);

-- A monthly ceiling per spending category. Absent row = no budget set, which is
-- a real state (most categories never get one) rather than a zero budget.
CREATE TABLE IF NOT EXISTS budgets (
  category TEXT NOT NULL,      -- personal_finance_category.primary, or 'OTHER'
  currency TEXT NOT NULL DEFAULT 'USD',
  amount REAL NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (category, currency)
);

-- A number you're aiming at. Progress is always READ from live account data —
-- goals store the target, never a copy of the balance, so they can't drift out
-- of step with the ledger.
CREATE TABLE IF NOT EXISTS goals (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,          -- net_worth | cash | investments | debt | account | custom
  target REAL NOT NULL,
  currency TEXT NOT NULL DEFAULT 'USD',
  target_date TEXT,            -- optional YYYY-MM-DD deadline
  account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,
  baseline REAL,               -- where the goal started (debt payoff needs it to show progress)
  manual_value REAL,           -- kind='custom' only: a figure FinStore can't see
  note TEXT,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ---------- notifications (notify.js) ----------
-- What FinStore has told you, and when. A row is written once per thing worth
-- saying: the latest row for a key holds the fingerprint (severity + figure)
-- that was said, and a later finding with the same key is only told again when
-- that figure has moved enough to be news. lock_title/lock_body are the
-- figure-free wording a lock screen gets when amounts are hidden; os_queued
-- marks a row held back by quiet hours until they end.
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL,           -- insight:<id> | lowcash:<cur>:<date> | bill:... | summary:<at> | test:<at>
  fingerprint TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL,      -- low_balance | bill_due | over_budget | ... (see CATEGORIES in notify.js)
  severity TEXT NOT NULL,      -- alert | watch | good | info
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  lock_title TEXT,
  lock_body TEXT,
  link TEXT,                   -- JSON, passed through from the insight
  created_at TEXT NOT NULL,    -- ISO timestamp
  read_at TEXT,
  os_queued INTEGER NOT NULL DEFAULT 0,
  os_delivered_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_notifications_key ON notifications(key, id);

-- CSV imports (importcsv.js). Plaid can't reach every institution — much of
-- Canada, some US banks — so a downloaded statement is the way in for those.
-- One row per file imported: every transaction it inserted carries its id in
-- transactions.import_id, which is what makes "undo this import" delete exactly
-- what it added and nothing that was already there. The file's balance column,
-- when it has one, is kept here too, so the snapshots it wrote can be rebuilt
-- from whichever imports remain after one is undone.
CREATE TABLE IF NOT EXISTS imports (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  filename TEXT,
  format TEXT,                 -- the export it was recognised as ('rbc', 'td', 'generic', ...)
  rows_total INTEGER NOT NULL DEFAULT 0,
  inserted INTEGER NOT NULL DEFAULT 0,
  skipped INTEGER NOT NULL DEFAULT 0,
  date_from TEXT,              -- YYYY-MM-DD, earliest row read for this account
  date_to TEXT,
  balances TEXT,               -- JSON [[date, balance], ...] from the file's balance column
  created_account INTEGER NOT NULL DEFAULT 0,  -- this import made the account it went into
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

// Migrations, numbered. PRAGMA user_version records how many have run, so each
// one runs exactly once per file and a failure stops the open instead of being
// swallowed. Migration 1 is everything from before numbering: additive and
// idempotent, so it is safe on a file of any age.
const hasColumn = (conn, table, name) => conn.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === name);
const addColumn = (conn, table, col) => {
  if (!hasColumn(conn, table, col.split(/\s+/)[0])) conn.exec(`ALTER TABLE ${table} ADD COLUMN ${col}`);
};

export const MIGRATIONS = [
  // 1. Pre-numbering history.
  (conn) => {
    addColumn(conn, 'balance_snapshots', "source TEXT NOT NULL DEFAULT 'observed'");
    // A manually entered value is a dated statement ("worth 640k in March"); the
    // days between two statements are drawn from them. Flagging which rows are
    // stated and which are derived is what lets the derived ones be rebuilt without
    // destroying what the person actually typed.
    addColumn(conn, 'balance_snapshots', 'is_valuation INTEGER NOT NULL DEFAULT 0');
    // Assets and debts FinStore can't reach through Plaid live in `accounts` like
    // everything else, hanging off one synthetic item — see manual.js.
    addColumn(conn, 'items', 'is_manual INTEGER NOT NULL DEFAULT 0');
    for (const col of ['manual_kind TEXT', 'manual_note TEXT', 'apr REAL', 'minimum_payment REAL']) {
      addColumn(conn, 'accounts', col);
    }
    // Recategorisation rewrites `category` in place so every existing query keeps
    // working; the bank's own answer is kept alongside so a rule is never a
    // one-way door.
    for (const col of ['category_original TEXT', 'category_source TEXT', 'reversal_of TEXT']) {
      addColumn(conn, 'transactions', col);
    }
    for (const col of ['logo TEXT', 'primary_color TEXT']) {
      addColumn(conn, 'items', col);
    }
    // Stock-plan custodians report vested and unvested units separately; the
    // unvested slice is informational (not counted in value) — see sync.js.
    for (const col of ['unvested_quantity REAL', 'unvested_value REAL']) {
      addColumn(conn, 'holdings', col);
    }
    // Splitwise support was removed. A database from before then still holds its
    // synced expenses, balance snapshots, the per-transaction match columns and —
    // the part that matters — the personal API key. Nothing reads any of it now,
    // and a credential with no reader is just a liability, so it all goes.
    conn.exec(`DROP TABLE IF EXISTS splitwise_expenses`);
    conn.exec(`DROP TABLE IF EXISTS splitwise_snapshots`);
    conn.exec(`DELETE FROM settings WHERE key IN ('splitwise_api_key', 'splitwise_user')`);
    for (const col of ['splitwise_expense_id', 'owed_share']) {
      if (hasColumn(conn, 'transactions', col)) conn.exec(`ALTER TABLE transactions DROP COLUMN ${col}`);
    }
    // Which CSV import inserted a row (NULL for everything from a bank feed) — the
    // handle "undo this import" deletes by. See the imports table above.
    addColumn(conn, 'transactions', 'import_id INTEGER');
    conn.exec(`CREATE INDEX IF NOT EXISTS idx_tx_import ON transactions(import_id)`);
  },
  // 2. Sync status as a vocabulary rather than a free-text error, and accounts
  //    the feed has stopped returning. `status` becomes ok | reauth | retrying |
  //    error; the message that used to be glued onto it moves to status_detail.
  //    last_sync already meant "last successful sync" and keeps meaning that.
  (conn) => {
    for (const col of ['status_detail TEXT', 'last_attempt TEXT', 'fail_count INTEGER NOT NULL DEFAULT 0', 'next_retry_at TEXT']) {
      addColumn(conn, 'items', col);
    }
    addColumn(conn, 'accounts', 'closed_at TEXT');
    // The old status was the raw error text. Whether it was an outage or a
    // revoked login can't be told from here, so it becomes a retry due now:
    // the first pass after the upgrade classifies it properly.
    conn.exec(`UPDATE items SET status_detail = 'Last sync failed (' || substr(status, 8) || '). FinStore will try again.',
      status = 'retrying', next_retry_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE status LIKE 'error: %'`);
  },
  // 3. One ledger truth (Phase 1). Every transaction gets a `kind` — what the
  // money did (spend, income, transfer, card_payment, refund, reimbursement,
  // investment, ignore) — decided once by classify.js and read by everything
  // that sums money, instead of each reader re-deriving it from bank
  // categories. `kind_source` says who decided (auto, rule, user); only `auto`
  // is ever recomputed. Accounts get a role (what the money there is for) and
  // an alias; investment rows a `flow` (contribution, trade, ...). Rules can
  // now also set the kind or the name, and match on amount, account and
  // direction, so `category` becomes optional — SQLite can't drop NOT NULL,
  // hence the rebuild.
  (conn) => {
    for (const col of ['kind TEXT', 'kind_source TEXT', 'pair_id TEXT', 'review_reason TEXT', 'merchant_key TEXT',
      'display_name TEXT', 'note TEXT', 'excluded INTEGER NOT NULL DEFAULT 0', 'split_of TEXT']) {
      addColumn(conn, 'transactions', col);
    }
    conn.exec(`CREATE INDEX IF NOT EXISTS idx_tx_kind ON transactions(kind)`);
    conn.exec(`CREATE INDEX IF NOT EXISTS idx_tx_merchant_key ON transactions(merchant_key)`);
    conn.exec(`CREATE INDEX IF NOT EXISTS idx_tx_pair ON transactions(pair_id)`);
    conn.exec(`CREATE INDEX IF NOT EXISTS idx_tx_split ON transactions(split_of)`);
    for (const col of ['alias TEXT', 'role TEXT', 'role_source TEXT', 'include_in_net_worth INTEGER NOT NULL DEFAULT 1']) {
      addColumn(conn, 'accounts', col);
    }
    addColumn(conn, 'investment_transactions', 'flow TEXT');
    conn.exec(`
      CREATE TABLE category_rules_v2 (
        id INTEGER PRIMARY KEY,
        match_type TEXT NOT NULL DEFAULT 'merchant',
        pattern TEXT NOT NULL,
        label TEXT,
        category TEXT,
        set_kind TEXT,
        set_name TEXT,
        amount_min REAL,
        amount_max REAL,
        account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,
        direction TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO category_rules_v2 (id, match_type, pattern, label, category, created_at)
        SELECT id, match_type, pattern, label, category, created_at FROM category_rules;
      DROP TABLE category_rules;
      ALTER TABLE category_rules_v2 RENAME TO category_rules;
    `);
  },
  // 4. Bills the person has ruled on (Phase 2). The recurring detector guesses;
  // this is what the person said about a guess, or added outright, and it
  // outlives every sync because it is matched to a stream by what the stream
  // is (merchant key, direction, currency, amount), never by transaction ids.
  //   confirmed  "this repeats": kept even when a skipped charge or a short
  //              history would make the detector drop it
  //   rejected   "this doesn't": dropped from streams, upcoming and the forecast
  //   manual     added by hand: name, amount, cadence and a due date
  // See bills.js.
  (conn) => {
    conn.exec(`
      CREATE TABLE IF NOT EXISTS bills (
        id INTEGER PRIMARY KEY,
        status TEXT NOT NULL CHECK (status IN ('confirmed', 'rejected', 'manual')),
        scope TEXT NOT NULL DEFAULT 'cash' CHECK (scope IN ('spend', 'cash')),
        stream_key TEXT,
        merchant_key TEXT,
        direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
        currency TEXT NOT NULL,
        name TEXT NOT NULL,
        amount REAL,
        variable INTEGER NOT NULL DEFAULT 0,
        cadence TEXT,
        anchor_date TEXT,
        end_date TEXT,
        account_id INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
        category TEXT,
        kind TEXT,
        note TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_bills_match ON bills(merchant_key, direction, currency);
    `);
  },
  // 5. User categories (Phase 3A)
  // Categories the person made: top-level ones of their own, and sub-categories
  // under a built-in or a top-level one of theirs. The key never changes, so a
  // rename touches one row; rules and transactions hold the key. See
  // categories.js. A transaction's own sub-category goes in `subcategory`
  // (set by a rule, a split or a hand-added row) so the bank's
  // `category_detail` stays what the bank said.
  // Also here, because they ship together: one FX table by date (fx.js), units
  // of each currency per US dollar on the day the rate was published.
  (conn) => {
    conn.exec(`
      CREATE TABLE IF NOT EXISTS user_categories (
        key TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        parent TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS fx_rates (
        date TEXT NOT NULL,
        currency TEXT NOT NULL,
        per_usd REAL NOT NULL,
        source TEXT,
        PRIMARY KEY (date, currency)
      );
    `);
    addColumn(conn, 'transactions', 'subcategory TEXT');
    // The one rate kept before there was a table.
    const legacy = (k) => conn.prepare('SELECT value FROM settings WHERE key = ?').get(k)?.value;
    const rate = Number(legacy('fx_usd_cad'));
    const date = legacy('fx_date');
    if (rate > 0 && /^\d{4}-\d{2}-\d{2}$/.test(date || '')) {
      conn.prepare(`INSERT OR IGNORE INTO fx_rates (date, currency, per_usd, source) VALUES (?, 'CAD', ?, 'legacy')`).run(date, rate);
    }
  },
  // 6. Workplace plan sources (Phase 3B). What went into a workplace plan in a
  // year, by source, in dollars: pre-tax and Roth deferrals (held to the
  // elective limit), after-tax money and the employer's match (held, with the
  // deferrals, to the plan's total limit). The feed reports them mixed in one
  // "Plan Contribution" row, so these come from the person or their plan's
  // statement. They replace the flat match percentage. See retirement.js.
  //
  // Also moves the old retirement settings onto per-year figures: a limit the
  // person changed becomes their figure for that year (limits.js), a limit left
  // at the old built-in default is dropped, the year the old code pinned on
  // every save is dropped so the year follows the calendar, and adjustments are
  // filed under the year they were for. The old flat match percentage becomes
  // the profile's match formula (profile.js), uncapped because the old setting
  // never said how much pay it matched — unless the profile already has a
  // match, which is newer and wins. retirement.js estimates a year's match from
  // it until that year's match is entered in dollars.
  //
  // Idempotent: a second run finds the settings already converted (v: 2) and
  // the table already there. It has to be, because migration 8 runs it again.
  (conn) => {
    conn.exec(`
      CREATE TABLE IF NOT EXISTS workplace_sources (
        account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        year INTEGER NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('pretax', 'roth', 'after_tax', 'match')),
        amount REAL NOT NULL CHECK (amount >= 0),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (account_id, year, source)
      );
    `);
    const row = conn.prepare("SELECT value FROM settings WHERE key = 'retirement_config'").get();
    let saved;
    try { saved = row ? JSON.parse(row.value) : null; } catch { saved = null; }
    if (!saved || saved.v === 2) return;
    const matchPct = Number(saved.matchPct);
    if (Number.isFinite(matchPct) && matchPct > 0) {
      const profRow = conn.prepare("SELECT value FROM settings WHERE key = 'profile'").get();
      let prof;
      try { prof = profRow ? JSON.parse(profRow.value) : null; } catch { prof = null; }
      const plain = prof != null && typeof prof === 'object' && !Array.isArray(prof);
      const plan = plain && prof.workplacePlan && typeof prof.workplacePlan === 'object' ? prof.workplacePlan : null;
      if (!plan || plan.match == null) {
        const next = plain ? { ...prof } : { fromMigration: true };
        next.workplacePlan = { afterTax: !!plan?.afterTax, match: { type: 'formula', percent: Math.min(matchPct, 200), upToPercentOfPay: null } };
        conn.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
          .run('profile', JSON.stringify(next));
      }
    }
    const OLD_YEAR = 2026;
    const year = Number(saved.year) || OLD_YEAR;
    const OLD_DEFAULTS = { workplace: 24500, workplace_total: 72000, ira: 7500, hsa_self: 4400, hsa_family: 8750 };
    const KEY = { workplace: 'electiveDeferral', workplace_total: 'total415c', ira: 'ira', hsa_self: 'hsaSelf', hsa_family: 'hsaFamily' };
    const figRow = conn.prepare("SELECT value FROM settings WHERE key = 'limit_figures'").get();
    let figs;
    try { figs = figRow ? JSON.parse(figRow.value) : {}; } catch { figs = {}; }
    for (const [old, key] of Object.entries(KEY)) {
      const v = saved.limits?.[old];
      if (v == null || Number(v) === OLD_DEFAULTS[old] || !(Number(v) >= 0)) continue;
      figs.US = figs.US || {};
      figs.US[year] = figs.US[year] || {};
      if (figs.US[year][key] == null) figs.US[year][key] = Number(v);
    }
    const flat = saved.adjustments && Object.values(saved.adjustments).every((v) => typeof v !== 'object');
    const next = {
      v: 2,
      hsaFamily: !!saved.hsaFamily,
      adjustments: flat ? { [year]: saved.adjustments } : (saved.adjustments || {}),
    };
    if (saved.year != null && Number(saved.year) !== OLD_YEAR) next.year = Number(saved.year);
    const put = conn.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    put.run('limit_figures', JSON.stringify(figs));
    put.run('retirement_config', JSON.stringify(next));
  },
  // 7. Securities master and import mappings (Phase 3C)
  // securities_master: what each security IS — asset class, region, expense
  // ratio, the published market it holds, whether it is the employer's stock —
  // keyed by ticker symbol (exchange suffix stripped), or `id:<security id>`
  // for a security with no ticker. `source` says who decided: seeded (the
  // fund list in securities.js), plaid (from the feed's security type) or
  // user; a re-seed never touches a user row. `securities` stays what the feed
  // reports; this table is what FinStore makes of it. See securities.js.
  // import_mappings: the columns a person confirmed for an account's CSV
  // files, saved at its first import and used before any guess the next time.
  // Columns are stored by header name (by position for a file with no header
  // row), so a re-ordered export still reads. See importmap.js.
  (conn) => {
    conn.exec(`
      CREATE TABLE IF NOT EXISTS securities_master (
        key TEXT PRIMARY KEY,
        ticker TEXT,
        name TEXT,
        asset_class TEXT CHECK (asset_class IN ('stock', 'equity_fund', 'bond', 'blended', 'cash', 'other')),
        region TEXT CHECK (region IN ('us', 'ca', 'intl', 'global')),
        expense_ratio REAL,
        look_through TEXT,
        weights TEXT,
        covers TEXT,
        employer_stock INTEGER NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'seeded' CHECK (source IN ('seeded', 'plaid', 'user')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE IF NOT EXISTS import_mappings (
        account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('bank', 'investment', 'holdings')),
        mapping TEXT NOT NULL,
        has_header INTEGER NOT NULL DEFAULT 1,
        n_cols INTEGER,
        delimiter TEXT,
        date_order TEXT,
        flip_sign INTEGER,
        format TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (account_id, kind)
      );
    `);
  },
  // 8. Re-check the Phase 3 schema. Migrations 5 to 7 were renumbered while
  // Phase 3 was being built, so a file a branch build stamped 5 or 6 can have
  // skipped tables or columns that a later number now stands for (a build that
  // only had the securities master stamped it 5, and this numbering then reads
  // user categories as done). Each of 5, 6 and 7 is idempotent, so running all
  // three again gives every file what it skipped and changes nothing else.
  //
  // Also: a holdings import keeps the holdings it replaced, so it can be undone
  // like any other import (importcsv.js).
  (conn) => {
    MIGRATIONS[4](conn);
    MIGRATIONS[5](conn);
    MIGRATIONS[6](conn);
    addColumn(conn, 'imports', 'restore TEXT');
  },
  // 9. Saved filters (Phase 4B)
  // A named set of Transactions filters (search, account, category, kind,
  // dates, amounts), stored as checked JSON. See routes/filters.js.
  (conn) => {
    conn.exec(`
      CREATE TABLE IF NOT EXISTS saved_filters (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        filter TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
  },
  // 10. Equity grants and vests (Phase 5A)
  // A stock grant the person entered: its date, how many shares, which stock
  // (a securities-master key, or null for "the one stock-plan stock held"),
  // and the schedule as checked JSON: a cliff then regular vests, or explicit
  // dates and amounts. See equity.js.
  (conn) => {
    conn.exec(`
      CREATE TABLE IF NOT EXISTS equity_grants (
        id INTEGER PRIMARY KEY,
        label TEXT NOT NULL,
        security TEXT,
        grant_date TEXT NOT NULL,
        total_shares REAL NOT NULL CHECK (total_shares > 0),
        schedule TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
  },
  // 11. Plaid liabilities (Phase 5D)
  // What /liabilities/get says about each card and loan, kept as the bank sent
  // it (one row per account), and whether the item can send it at all. The
  // account's own apr, minimum_payment and next_due_date stay the figures
  // every reader uses; each gets a source column saying who set it: 'user'
  // (typed, and it wins) or 'plaid' (filled from the row below). Rates and
  // minimums typed before this migration are the person's own. See
  // liabilities.js.
  (conn) => {
    conn.exec(`
      CREATE TABLE IF NOT EXISTS liabilities (
        account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
        kind TEXT NOT NULL,                -- credit | student | mortgage
        apr_purchase REAL,                 -- credit: APRs by type, as percentages
        apr_cash REAL,
        apr_balance_transfer REAL,
        apr_special REAL,
        aprs TEXT,                         -- credit: JSON of every APR row Plaid sent
        interest_rate REAL,                -- student and mortgage
        interest_rate_type TEXT,           -- mortgage: fixed | variable
        minimum_payment REAL,              -- credit and student minimum_payment_amount; mortgage next_monthly_payment
        next_payment_due_date TEXT,
        last_statement_balance REAL,
        last_statement_issue_date TEXT,
        last_payment_amount REAL,
        last_payment_date TEXT,
        is_overdue INTEGER,                -- credit and student; NULL when the bank doesn't say
        past_due_amount REAL,              -- mortgage
        payoff_date TEXT,                  -- student expected_payoff_date
        maturity_date TEXT,                -- mortgage
        loan_name TEXT,                    -- student: the servicer's name for the loan
        guarantor TEXT,                    -- student
        loan_term TEXT,                    -- mortgage
        loan_type TEXT,                    -- mortgage loan_type_description
        fetched_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS liability_status (
        item_id INTEGER PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
        status TEXT NOT NULL,              -- ok | unavailable | pending | error
        detail TEXT,
        checked_at TEXT NOT NULL
      );
    `);
    for (const col of ['apr_source TEXT', 'minimum_source TEXT', 'next_due_date TEXT', 'next_due_source TEXT']) {
      addColumn(conn, 'accounts', col);
    }
    conn.exec(`UPDATE accounts SET apr_source = 'user' WHERE apr IS NOT NULL AND apr_source IS NULL`);
    conn.exec(`UPDATE accounts SET minimum_source = 'user' WHERE minimum_payment IS NOT NULL AND minimum_source IS NULL`);
  },
  // 12. Performance index for fx_rates(currency, date) lookups and ai_log table
  //     (previously ensured via DDL on every call in ai.js).
  (conn) => {
    conn.exec(`
      CREATE INDEX IF NOT EXISTS idx_fx_currency_date ON fx_rates(currency, date);
      CREATE TABLE IF NOT EXISTS ai_log (
        id INTEGER PRIMARY KEY,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        feature TEXT NOT NULL,
        model TEXT,
        destination TEXT,
        request TEXT NOT NULL,
        response TEXT,
        ok INTEGER NOT NULL,
        ms INTEGER,
        run_id TEXT
      );
    `);
    addColumn(conn, 'ai_log', 'run_id TEXT');
  },
];

function open(mode, { onBeforeMigrate = null } = {}) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const file = dbPath(mode);
  const existed = fs.existsSync(file);
  const conn = new Database(file);
  try {
    conn.pragma('journal_mode = WAL');
    conn.pragma('foreign_keys = ON');
    const version = conn.pragma('user_version', { simple: true });
    if (version > MIGRATIONS.length) {
      throw new Error(`${file} was written by a newer FinStore (schema ${version}, this one knows ${MIGRATIONS.length}). Update FinStore before opening it.`);
    }
    if (version < MIGRATIONS.length) {
      const hasData = existed && conn.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'items'`).get().n > 0;
      // A copy of the file as it was, before anything changes it. A migration that
      // goes wrong is then one restore away rather than a lost ledger.
      if (hasData && onBeforeMigrate) onBeforeMigrate(conn, mode, version);
      conn.exec(SCHEMA);
      for (let v = version; v < MIGRATIONS.length; v++) {
        conn.transaction(() => {
          MIGRATIONS[v](conn);
          conn.pragma(`user_version = ${v + 1}`);
        })();
      }
    }
    return conn;
  } catch (e) {
    conn.close();
    throw e;
  }
}

// Boot into whichever environment the keys select; keyless boots the demo file.
// (config.js loads the keys file before this module runs.)
const bootMode = process.env.PLAID_CLIENT_ID && process.env.PLAID_SECRET
  ? (process.env.PLAID_ENV === 'production' ? 'production' : 'sandbox')
  : 'demo';
// Opening a file with older migrations pending copies it first.
const backupBeforeMigrate = (conn, mode) => snapshotDatabase(conn, mode, 'migrate');
const openWithBackup = (mode) => open(mode, { onBeforeMigrate: mode === 'demo' ? null : backupBeforeMigrate });

let current = openWithBackup(bootMode);
let activeMode = bootMode;

// A copy of whichever database is open now (nightly, before a deploy, by hand).
export const backupActive = (reason) => snapshotDatabase(current, activeMode, reason);

export const activeDbMode = () => activeMode;

// Login/logout swap the whole database. Callers hold the proxy below, never the
// raw connection, so a swap is invisible to them — but that also means NO module
// may cache a prepared statement at module scope (it would pin the old file).
export function switchDb(mode) {
  if (mode === activeMode) return;
  // Open the new file before letting go of the old one: opening can refuse (a
  // file from a newer FinStore, a pre-migration copy that couldn't be written),
  // and the server must still be standing on the old database if it does.
  const next = openWithBackup(mode);
  current.close();
  current = next;
  activeMode = mode;
}

// What a login would walk into, WITHOUT switching to it: does the target
// environment already hold real linked items, and which Plaid account owns them?
export function readIdentity(mode) {
  const p = dbPath(mode);
  if (mode === activeMode) {
    return {
      hasRealItems: current.prepare('SELECT COUNT(*) AS n FROM items WHERE is_demo = 0 AND is_manual = 0').get().n > 0,
      dataClientId: getSetting('data_client_id'),
    };
  }
  if (!fs.existsSync(p)) return { hasRealItems: false, dataClientId: null };
  const conn = new Database(p, { readonly: true, fileMustExist: true });
  try {
    const hasItems = conn.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='items'`).get().n > 0;
    // The migrations in open() add is_manual, and a read-only handle never runs
    // them — so a database written by a version of FinStore that predates manual
    // accounts still has no such column, and naming it would throw on the first
    // /api/status of every session until that file happened to be opened for
    // writing. Ask the schema rather than assuming the column is there.
    const hasManualCol = hasItems
      && conn.prepare(`PRAGMA table_info(items)`).all().some((c) => c.name === 'is_manual');
    const hasRealItems = hasItems && conn.prepare(
      `SELECT COUNT(*) AS n FROM items WHERE is_demo = 0${hasManualCol ? ' AND is_manual = 0' : ''}`,
    ).get().n > 0;
    let dataClientId = null;
    try { dataClientId = conn.prepare('SELECT value FROM settings WHERE key = ?').get('data_client_id')?.value ?? null; } catch { /* no table */ }
    return { hasRealItems, dataClientId };
  } finally {
    conn.close();
  }
}

// Logged-out is a cross-file question: keys are gone, but does ANY environment
// still hold real data worth logging back in for?
export function anyRealDataOnDisk() {
  return ['production', 'sandbox'].some((m) => readIdentity(m).hasRealItems);
}

export function getSetting(key) {
  const row = current.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : null;
}

export function setSetting(key, value) {
  current.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}

// Every consumer sees the CURRENT connection through this proxy, so switchDb is
// transparent — as long as statements are prepared at call time, not import time.
export default new Proxy({}, {
  get(_, prop) {
    const v = current[prop];
    return typeof v === 'function' ? v.bind(current) : v;
  },
});
