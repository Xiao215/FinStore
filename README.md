# FinStore

See all your money in one place — every bank, brokerage, credit card and loan,
plus the condo and the car no bank feed knows about — without giving your data to
anyone. FinStore runs entirely on your own computer: your banks connect through
**your own free Plaid account**, and everything lands in a local SQLite file. No
cloud, no shared server, no subscription.

Net worth (USD and CAD kept separate), spending by category and merchant,
investment holdings across brokerages, net-worth history over time, searchable
transactions — plus the forward-looking half:

- **Insights** — the month in review, then everything FinStore noticed, ranked:
  spending running ahead of your usual pace, a category that jumped, a
  subscription that raised its price, one that quietly stopped, a duplicate
  charge, bank fees, contribution room about to expire. Each one names the
  number and links to the transactions behind it.
- **Cash-flow forecast** — where the chequing balance is heading for the next 60
  days, built from bills and paycheques that repeat on a rhythm plus a daily
  drift for everything else. Tells you the low point before you hit it.
- **Budgets** — monthly ceilings with a pace marker, so a budget means something
  on the 9th and not only on the 31st. Suggested from the median of your own
  recent months, because a budget invented out of thin air gets ignored.
- **Goals** — net worth, savings, debt payoff or a single account; progress is
  read live from your accounts, with an honest arrival date from your own pace.
- **Your own categories** — Plaid files chains well and local businesses badly,
  and one wrong category quietly bends every budget and insight that reads it.
  Click a category on the Transactions page to correct it for that merchant
  (forever, including charges that arrive next month) or for that one charge.
  Removing a rule restores exactly what the bank said.
- **Contribution room** — 401(k), IRA/Roth and HSA against this year's limits,
  with the two caveats stated rather than hidden: providers that report only a
  short window of history, and employer match that looks like your own money.
  On the Canadian side, TFSA, RRSP, FHSA and RESP — where the rules are harder
  and the mistakes cost more. Room accumulates rather than expiring, a TFSA
  withdrawal only comes back the following January, and the RRSP figure depends
  on earned income no bank feed carries. FinStore never invents any of it: you
  paste the figure from your CRA account and it counts forward from there, or it
  says the room is not known.
- **Anything Plaid can't reach** — the condo, the car, a hardware wallet, the
  loan from your parents, a broker nobody supports. A net worth built only from
  linked institutions isn't slightly incomplete for someone whose money is mostly
  in a house; it's a number about a different person. Add them under Accounts & data and
  they count everywhere a linked account does. Values are dated statements —
  FinStore draws a line between the dates you gave it and holds flat after the
  last, so an old valuation stays true instead of being retconned by the newest.
- **Debt** — what it costs a day, and the shortest way out. Enter a rate per card
  or loan and compare paying minimums against highest-rate-first and
  smallest-first: the payoff date, the total interest, the order to clear them
  in, and what the difference is worth. A card at 23% with a 2% minimum takes
  fourteen years, which is a thing worth being told before the fourteenth year.
- **Where the month went** — income on the left, what was already committed
  versus what you chose, and what was kept, in one diagram. A bar chart answers
  "how much on food"; this answers "where did it all go", including how much of
  what you kept actually moved somewhere and how much just sat in chequing.
- **What your funds actually hold** — three funds can be one bet. FinStore reads
  what each is mandated to track, so it can tell you that VOO, FXAIX and VTI are
  much the same names, alongside concentration and the blended expense ratio you
  are paying. It never claims a percentage overlap it can't know, and a ticker it
  doesn't recognise is reported as unrecognised rather than guessed at.
- **How the investments have done, and where they should be** — what you put in
  against what the market added, with dividends on their own line, and both
  returns: time-weighted (the investments alone) and money-weighted (your
  timing included). A rate is annualised only over a year of history. Set
  targets by asset class and see the drift; say how much you have to invest and
  FinStore splits it toward the largest gaps without selling anything, or plans
  a full rebalance that sells inside a TFSA, RRSP, 401(k) or IRA before it
  touches a taxable account.
- **⌘K** — one box for every page, account, merchant, category and transaction.

All of it is computed locally from transactions already synced — no third-party
analytics, and nothing leaves the machine.

- **Optional AI, off by default** — ask anything about your money in ⌘K ("did my
  Uber spending go up?", "what do my subscriptions cost?"), with follow-ups and a
  "go deeper" pass; get category suggestions for merchants the bank filed vaguely;
  and a written month in review on Spending. Ask is an agent: Claude plans its own
  lookups through FinStore's read-only tools (`server/ai-tools.js` — totals and
  short lists, at most 12 lookups a question) and you watch each one happen. It
  never sees the database and never does the math. It runs on your own Claude
  subscription through [cli-bridge](https://github.com/Xiao215/cli-bridge) (or any
  OpenAI-compatible endpoint such as Ollama). Account names, card numbers, employer names and the people you pay are
  removed from everything sent, each feature previews its payload the first time,
  and Settings → AI keeps a log of every request and every tool result. What is
  sent does reach Anthropic.

## Get started

```bash
./setup.sh
```

Then open **https://localhost:4701** (click past the one-time certificate
warning: Advanced → Proceed). The app opens with a **setup wizard** that walks
you through creating free Plaid keys — follow it and you're done. No config
files to edit.

The wizard also offers **demo mode** — 15 months of realistic fake data — so
you can poke at every page before creating anything.

## The short version of how it works

- Plaid is the plumbing apps like Venmo use to talk to banks. You create a free
  *developer* account, and FinStore uses your keys — so your bank connections
  belong to you, not to whoever hosts an app. Plaid's free **Trial plan** covers
  10 institutions, which is plenty for one person.
- You log into each bank on the bank's own page (OAuth) — FinStore never sees
  passwords. It stores an access token per institution in `data/finstore.db`,
  which never leaves your machine; the server listens on localhost only.
- Sync pulls balances, transactions (24 months of history), holdings, and loan
  detail. Net-worth history builds one snapshot per sync — so sync regularly;
  there is no backfill.

## Hosting it on a Raspberry Pi (reached only over Tailscale)

The real ledger is meant to live on an always-on machine, so the daily sync
runs whether or not your laptop is awake. There FinStore serves the app on a
Unix socket only root and its own user can open, and `tailscale serve`
publishes that socket to your tailnet on HTTPS port 4701 — never Funnel, which
the setup and deploy scripts check. The server refuses any request whose
`Tailscale-User-Login` isn't in `FINSTORE_ALLOWED_LOGINS`. Its loopback port
(`127.0.0.1:4700`) answers only the health check and the AI callback: any
program on the Pi can reach a TCP port and forge that header, a socket it
can't open.

```bash
scripts/pi-setup.sh pi          # once, and after changing the unit or Node version
scripts/deploy-pi.sh pi         # a release by hand: tests, build, copy, health check, rollback (a push to main deploys too)
scripts/install-backup-pull.sh  # on the Mac: pull the Pi's backups and keys to ~/FinStoreBackups hourly
```

A deploy runs on the Pi as its own systemd unit (`finstore-deploy`), so a
dropped SSH connection doesn't leave it half-done; `journalctl -u
finstore-deploy` shows it. If the new release doesn't answer within 90
seconds, the previous one is started again — and if the new one had already
migrated the database, the copy taken just before the deploy goes back first.

**Pushing to `main` deploys it.** On a Pi that runs [pi-dash](https://github.com/Xiao215/pi-dash), `pi-setup.sh`
also clones the repo to `~/services/finstore/repo` and lists FinStore in
`~/services/services.json` (with `private_logs`, so pi-dash's alerts and
assistant never carry FinStore's log lines). Every few minutes pi-dash fetches; when `main` is
ahead and FinStore's auto-update switch is on, it runs that commit's
`scripts/autodeploy-pi.sh`, which does on the Pi what `deploy-pi.sh` does from
the Mac: a clean export of the commit, `npm ci`, the tests (against a scratch
database), the web build, then the same `deploy-remote.sh` — exposure check,
backup, health check, rollback. A failing test or build means no deploy, and
pi-dash doesn't retry that commit; push a fix, or press Update. A build and
test run takes about five minutes on the Pi. To check a commit there without
deploying it:

```bash
ssh pi 'cd ~/services/finstore && bash repo/scripts/autodeploy-pi.sh repo --dry-run'
```

`deploy-pi.sh` from the Mac still works (any commit, even off `main`), but
the next push to `main` replaces what it deployed.

On the Pi:

| Path | What |
|---|---|
| `/opt/finstore/releases/<commit>`, `/opt/finstore/current` | the code, root-owned and read-only to the service |
| `/var/lib/finstore/finstore.db` | the ledger (`finstore` user, 0600) |
| `/var/lib/finstore/keys.env` | Plaid keys, written by the setup wizard (0600) |
| `/var/lib/finstore/backups/` | nightly, pre-migration and pre-deploy copies |
| `/run/finstore/finstore.sock` | the app, for `tailscale serve` (0600) |
| `/etc/finstore/finstore.env` | public URL, allowed logins, time zone |

The short address `http://pi:4700` (from any tailnet device) is the app
itself: tailscaled serves the same socket over plain HTTP there, and
`FINSTORE_EXTRA_URLS` lets the app accept that name. WireGuard still encrypts
it on the tailnet, but the browser marks it "not secure", and OAuth banks
(Chase and the like) only finish linking at the HTTPS address. Never on Funnel.

Two steps only a person can do: in the Tailscale admin console, add a grant
that lets only your Mac reach the Pi on port 4701; and in the Plaid dashboard,
register `https://<pi>.<tailnet>.ts.net:4701/` as an allowed redirect URI
(needed to link or reconnect OAuth banks such as Chase).

`~/FinStoreBackups` on the Mac holds bank tokens and the Plaid keys: keep
FileVault on, and know that Time Machine copies it too (encrypt that disk, or
exclude the folder). Settings shows when copies last reached the Mac, and Home
warns after three days without one.

To restore a backup on the Pi: `sudo systemctl stop finstore`, then
`sudo -u finstore env FINSTORE_DB_DIR=/var/lib/finstore /opt/finstore/node/bin/node /opt/finstore/current/scripts/restore.js <file>`,
then start it again. The current file is copied aside first.

To rebuild from the Mac's copies (a dead SD card): set the Pi up again with
`pi-setup.sh` and `deploy-pi.sh`, then restore the newest **nightly, deploy
or manual** copy (the pull log names it; not a `-restore` copy, which holds
what a restore replaced, nor a `-migrate` one):

```bash
scp ~/FinStoreBackups/<newest>.db ~/FinStoreBackups/keys.env pi:/tmp/
ssh pi 'sudo systemctl stop finstore && sudo install -o finstore -g finstore -m 600 /tmp/keys.env /var/lib/finstore/keys.env && sudo install -o finstore -g finstore -m 600 /tmp/<newest>.db /var/lib/finstore/restore-me.db && rm /tmp/keys.env /tmp/<newest>.db'
ssh pi 'cd / && sudo -u finstore env FINSTORE_DB_DIR=/var/lib/finstore FINSTORE_KEYS_FILE=/var/lib/finstore/keys.env /opt/finstore/node/bin/node /opt/finstore/current/scripts/restore.js /var/lib/finstore/restore-me.db --mode production && sudo rm /var/lib/finstore/restore-me.db && sudo systemctl start finstore'
```

## For developers

Express API (port 4700) + React/Vite/Recharts (port 4701, https) + better-sqlite3.

```bash
npm run dev     # runs both; or ./setup.sh the first time (demo or sandbox data on a laptop)
npm test        # 600+ tests over the demo fixture and a fake Plaid, no network or keys needed
npm run backup  # a copy of the database now; npm run restore <file> puts one back
```

- `server/` — Plaid Link + cursor-based transaction sync + holdings; SQLite schema in `db.js`.
- `web/` — five pages, each answering one question: Home (am I OK today — safe
  to spend, the month so far, what needs you), Spending (where it went, with budgets
  on each category), Transactions (the evidence, plus rules), Wealth (net worth,
  investments, equity, debt) and Plan (goals, contribution room, tax); plumbing lives in Accounts & data. Any figure
  opens the transactions behind it in a drawer (`drawer.jsx`); old page names
  still route (`routes.js`), so stored links keep working.
- Analysis modules, each usable on its own: `recurring.js` (cadence detection),
  `forecast.js` (cash projection), `budgets.js`, `goals.js`, `retirement.js` (US
  limits), `registered.js` (CRA limits), `debt.js` (amortisation and payoff
  ordering), `flow.js` (the month as a Sankey), `portfolio.js` (look-through
  exposure, concentration, fee drag), `performance.js` (returns, target
  allocation, rebalancing), `search.js`, `insights.js` (ranked
  findings), `analytics.js` (shared spend filter + series helpers), `export.js`
  (CSV/JSON download).
- `notify.js` — local notifications. After every sync (and once at boot) it
  picks the few findings worth interrupting for, says each once per material
  change of its number, folds anything past a handful into "and N more", and
  delivers in-app always; through the OS (`osascript` / `notify-send` / a
  PowerShell toast, run with an argument array, never a shell) and the browser
  only when switched on. Lock-screen text leaves out amounts and merchant
  names by default. Demo mode never pops anything on its own.
- `manual.js` — assets and debts Plaid can't reach. They are ordinary rows in
  `accounts` hanging off one synthetic item, which is why net worth, the
  composition bars, the history chart, goals, projections, search and the export
  pick them up without knowing they exist. Dated valuations live in
  `balance_snapshots` with `is_valuation = 1`; the days between two of them are
  interpolated and rebuilt on change, so a derived point never overwrites
  something a person typed.
- Sync uses `/accounts/get` (free, cached balances), deliberately not the billed
  Balance product. Spending analytics exclude transfers/card-payments to avoid
  double-counting. USD and CAD are never mixed in a chart; a cached FX rate
  (frankfurter.dev) feeds one "all together ≈" line. Anything added by hand is
  excluded from sync, autosync and item removal — there is no token to hand Plaid.
- Every analysis module refuses to speak without the history to back it: two
  months minimum before a category is called "up", three charges on a steady
  rhythm before something is called recurring, no annualised return under a year
  of data. Estimates are labelled as estimates.
- **Your data is exportable at any time** — Accounts & data → Your data → *Take your data with you*
  writes plain CSV per table, or one JSON backup (deliberately without access
  tokens, which are credentials rather than data).
- Interest rates and minimum payments are not in the transaction feed for most
  institutions, so they live on the account (`accounts.apr`,
  `accounts.minimum_payment`) and are editable on Wealth → Debt. Every projection
  that depends on one refuses to run without it rather than assuming a number.
- Sandbox testing: pick "sandbox" in the wizard, connect "First Platypus Bank"
  with `user_good` / `pass_good`.
- `docs/multi-user-sketch.md` — design notes for a hosted multi-user version
  (deliberately not built; self-hosted copies keep everyone's keys, quota, and
  data their own).

## Privacy model, plainly

| Thing | Where it lives |
|---|---|
| Your Plaid keys | `.env` on a laptop, `/var/lib/finstore/keys.env` on the Pi (owner-only) |
| Bank access tokens | `finstore.db` on the machine FinStore runs on (owner-only) |
| Transactions, balances, holdings | the same database |
| What you added by hand, and your rates | the same database |
| Backups | beside the database, and pulled to `~/FinStoreBackups` on your Mac |
| Your bank password | Nowhere — you type it on your bank's own page |
| AI requests (only if you turn AI on) | Sent to the address in Settings → AI; with cli-bridge that means Anthropic (or local with Ollama). A copy of each is logged in the database |

Don't commit `.env`, `data/` or `imports/`, and treat backups as sensitive: they hold the bank tokens too.
