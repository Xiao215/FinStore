# Multi-user FinStore — design sketch

Not built. This is the design if FinStore ever hosts more than one person.

## The shape in one paragraph

Users log into **FinStore** (never into Plaid). FinStore holds **one** set of Plaid keys for
the whole service. Each bank connection a user makes becomes an `items` row tagged with
their `user_id`, holding an `access_token` that is **encrypted at rest**. That token is
the only thing standing between a database dump and someone reading a stranger's bank
transactions, so it gets treated as the crown jewel, not as a column.

## Why this is harder than an ordinary multi-user app

In a typical CRUD app, a cross-user leak exposes notes or todos. Here it exposes **transaction history and live
bank credentials-by-proxy**. Transaction data is quietly some of the most revealing data
that exists: it shows where someone was, what they treat medically, who they pay rent to,
whether they're gambling, when they stopped buying two of something. Design for the
assumption that the database *will* eventually be read by someone who shouldn't.

## Schema

```sql
CREATE TABLE users (
  id            INTEGER PRIMARY KEY,
  email         TEXT UNIQUE NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE items (
  id                INTEGER PRIMARY KEY,
  user_id           INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plaid_item_id     TEXT UNIQUE NOT NULL,

  -- envelope-encrypted access token; NEVER a plaintext column
  token_ciphertext  BLOB NOT NULL,
  token_iv          BLOB NOT NULL,
  token_tag         BLOB NOT NULL,
  dek_wrapped       BLOB NOT NULL,   -- per-item data key, encrypted by the master key
  dek_iv            BLOB NOT NULL,
  dek_tag           BLOB NOT NULL,
  key_version       INTEGER NOT NULL DEFAULT 1,

  institution_name  TEXT NOT NULL,
  institution_id    TEXT,
  status            TEXT NOT NULL DEFAULT 'ok',
  tx_cursor         TEXT,
  last_sync         TEXT,
  created_at        TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_items_user ON items(user_id);
```

`accounts`, `transactions`, `holdings`, `balance_snapshots` cascade from `items` and
inherit ownership through it. **Denormalize `user_id` onto each of them anyway.** It costs
a column and buys two things: every analytics query filters on `user_id` directly rather
than joining up to `items` (easy to forget one join, and forgetting is the whole risk),
and RLS policies below become one-liners per table.

## Token custody — envelope encryption

The master key (**KEK**) lives in the environment or a KMS, **never in the database**. Each
item gets its own random data key (**DEK**) that encrypts its token; the DEK is stored
wrapped by the KEK.

```js
import { randomBytes, createCipheriv, createDecipheriv } from 'crypto';

const KEK = Buffer.from(process.env.FINSTORE_MASTER_KEY, 'base64'); // 32 bytes

function seal(plaintext, key) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([c.update(plaintext, 'utf8'), c.final()]);
  return { ciphertext, iv, tag: c.getAuthTag() };
}

function open({ ciphertext, iv, tag }, key) {
  const d = createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ciphertext), d.final()]).toString('utf8');
}

export function encryptToken(accessToken) {
  const dek = randomBytes(32);
  const token = seal(accessToken, dek);
  const wrapped = seal(dek.toString('base64'), KEK);
  return { token, wrapped };
}
```

Why bother with the two-level dance instead of encrypting tokens directly with the KEK?
**Key rotation.** To rotate, you re-wrap N small DEKs rather than decrypt-and-re-encrypt
every token — and rotation stays possible without a migration window. `key_version` tells
you which KEK wrapped a given row so old and new can coexist during a rollover.

Decrypt **only** in the sync path, hold it in a local variable, never log it, never return
it from an endpoint, never put it in an error message. A stack trace with an access token
in it is a breach.

## Isolation: two independent layers

Do **both**, because either alone fails eventually:

1. **Explicit `user_id` in every query.** No implicit scoping, no "the ORM handles it."
2. **Postgres RLS with `FORCE ROW LEVEL SECURITY`.** SQLite has no RLS, so multi-user means
   moving to Postgres.

```sql
ALTER TABLE items ENABLE ROW LEVEL SECURITY;
ALTER TABLE items FORCE ROW LEVEL SECURITY;
CREATE POLICY items_isolation ON items
  USING (user_id = current_setting('app.user_id')::int);
```

**Important caveat: `FORCE ROW LEVEL SECURITY` binds table owners but never
superusers.** If `DATABASE_URL` points at a superuser role, RLS silently does nothing and
layer 2 is decorative. Add a startup check that refuses to boot against a superuser role.

## Code changes beyond the schema

- **`client_user_id`** in `linkTokenCreate` becomes the real (opaque, non-email) user ID
  instead of the hardcoded `'finstore-local-user'`. Plaid uses it for per-user attribution and
  fraud signals — don't send an email address.
- **Item removal must call `/item/remove` upstream**, not just delete the row. Deleting
  locally leaves a live token pointed at a stranger's bank on Plaid's side. This is already
  correct in FinStore today; keep it that way.
- **Webhooks need signature verification.** Plaid signs webhooks with a JWT; verify it
  before acting. An unverified webhook endpoint is an open door for forged sync triggers.
- **Per-user rate limiting** on the connect and sync endpoints, since both cost real money.

## Blast radius — be honest about each tier

| Attacker gets | They can |
|---|---|
| App DB only (no KEK) | Read transaction history, balances, holdings. Bad. Tokens stay sealed. |
| App DB **+ KEK** | Everything above, plus live ongoing bank reads for every user until tokens are revoked. Catastrophic. |
| A single user's session | That user's data only — if and only if both isolation layers hold. |

The middle row is the design constraint: **KEK and database must never share a blast
radius.** Different secret store, different backup, different access path. If your database
backup and your `.env` end up in the same S3 bucket, the envelope encryption bought nothing.

## The things that actually bite

- **Billing is per-Item and it's yours.** Plaid bills the developer, not the user. Trial's
  10-Item cap is per *account*, so two friends with five banks each hits it. Any real
  multi-user version is pay-as-you-go: budget ~$0.70/account/month as cost of goods sold.
  This is precisely why Monarch and Copilot charge $15/month.
- **Compliance stops being theoretical** once you hold other people's financial data. Even
  for a free app among friends, you're now a data custodian with breach-notification
  exposure that varies by state and province. Worth an actual look before signing anyone up
  — not a reason to avoid building it, but a reason not to drift into it by accident.
- **Deletion must be real.** "Delete my account" means revoke every Plaid Item, then hard
  delete, not a soft-delete flag. Soft-deleted financial data is the worst of both worlds.

## Migration path from today's single-user FinStore

1. Add `users`; insert yourself as user 1.
2. Add `user_id` to `items` (and the denormalized copies) defaulting to 1; then drop the
   default and make it `NOT NULL`.
3. One-time migration: read each plaintext `access_token`, envelope-encrypt it, write the
   new columns, drop the old one. Do this **before** the app is reachable from anywhere but
   localhost.
4. Add auth, then RLS, then flip the listener off 127.0.0.1 — in that order, never before.
