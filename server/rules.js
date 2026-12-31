import db from './db.js';
import { merchantKey, legacyMerchantKey, P2P, isBareRailKey } from './recurring.js';
import { daysBetween, NON_SPEND_CATEGORIES } from './analytics.js';
import { badRequest, notFound } from './errors.js';
import { classifyLedger, refreshMerchantKeys, KINDS } from './classify.js';
import { refreshRulings } from './bills.js';
import { topLevelKeys, resolveCategory } from './categories.js';

// Rules: corrections that keep applying.
//
// Plaid categorises chains well and local businesses badly — a corner shop lands
// in "General merchandise", a gym membership in "Personal care", a friend's
// Zelle request in "Travel". Every one of those errors propagates: into the
// budget for that category, into "food & drink is up $120 this month", into the
// donut. So the fix belongs at the source, and it has to keep applying to
// transactions that haven't arrived yet.
//
// A rule matches either
//   merchant     — every row with this merchant key (the normalised descriptor,
//                  stored on the row), optionally only within an amount range,
//                  on one account, or in one direction (money in or out)
//   transaction  — this one row, because sometimes a shop really was a one-off
// and does any of: set the category, set the kind (classify.js), rename the
// merchant (display_name).
//
// Every run starts from what the bank said: rule effects are wiped and every
// rule applied again, oldest first, so a later rule wins and a deleted or
// narrowed rule leaves nothing behind. The bank's category is kept in
// `category_original`.

const DIRECTIONS = ['in', 'out'];

export function ruleMatches(rule, t) {
  if (rule.match_type === 'transaction') return t.id === rule.pattern;
  // A split's parts carry the categories the person gave them; a merchant
  // rule would flatten them back into one.
  if (t.split_of) return false;
  if (!t.merchant_key || t.merchant_key !== rule.pattern) return false;
  const size = Math.abs(t.amount);
  if (rule.amount_min != null && size < rule.amount_min) return false;
  if (rule.amount_max != null && size > rule.amount_max) return false;
  if (rule.account_id != null && t.account_id !== rule.account_id) return false;
  if (rule.direction === 'out' && !(t.amount > 0)) return false;
  if (rule.direction === 'in' && !(t.amount < 0)) return false;
  return true;
}

const ledgerRows = () => db.prepare('SELECT id, account_id, amount, currency, merchant_key, split_of FROM transactions').all();

// Each rule with how many rows it matches, and the currency of those rows when
// they share one (what its amount thresholds are written in), else null.
export function listRules() {
  const rows = ledgerRows();
  return db.prepare('SELECT * FROM category_rules ORDER BY created_at DESC, id DESC').all()
    .map((r) => {
      const hits = rows.filter((t) => ruleMatches(r, t));
      const currencies = new Set(hits.map((t) => t.currency));
      return { ...r, matches: hits.length, currency: currencies.size === 1 ? [...currencies][0] : null };
    });
}

function applyRules(rules) {
  const rows = ledgerRows();
  const setCategory = db.prepare(`
    UPDATE transactions
    SET category_original = CASE WHEN category_source IN ('rule', 'reversal') THEN category_original ELSE category END,
        category = ?, subcategory = ?, category_source = 'rule',
        reversal_of = CASE WHEN category_source = 'reversal' THEN NULL ELSE reversal_of END
    WHERE id = ?`);
  const setKind = db.prepare(`UPDATE transactions SET kind = ?, kind_source = 'rule', review_reason = NULL WHERE id = ? AND (kind_source IS NULL OR kind_source <> 'user')`);
  const setName = db.prepare('UPDATE transactions SET display_name = ? WHERE id = ?');
  let n = 0;
  db.transaction(() => {
    for (const rule of rules) {
      for (const t of rows) {
        if (!ruleMatches(rule, t)) continue;
        // A sub-category files the row under its parent, with the sub alongside.
        if (rule.category) {
          const c = resolveCategory(rule.category);
          setCategory.run(c.category, c.subcategory, t.id);
        }
        if (rule.set_kind) setKind.run(rule.set_kind, t.id);
        if (rule.set_name) setName.run(rule.set_name, t.id);
        n++;
      }
    }
  })();
  return n;
}

// Back to what the bank said, before the rules run again.
function clearRuleEffects() {
  db.prepare(`UPDATE transactions SET category = category_original, category_original = NULL, category_source = NULL, subcategory = NULL
    WHERE category_source = 'rule'`).run();
  db.prepare(`UPDATE transactions SET kind = NULL, kind_source = NULL WHERE kind_source = 'rule'`).run();
  db.prepare('UPDATE transactions SET display_name = NULL WHERE display_name IS NOT NULL').run();
}

// Rules for a payment to a person were made under the old key, which dropped
// the person's name but kept "to" or "from" ("zelle to jane doe"); move them to
// the key that keeps the name, with that word as the rule's direction. A rule
// whose old key named nobody ("zelle to") can't become a merchant rule — that
// key now means every payment-app transfer — so it becomes one-transaction
// rules for the rows it covered.
const OUT_WORDS = new Set(['to', 'sent', 'send']);
const IN_WORDS = new Set(['from', 'received']);
function rekeyPaymentAppRules() {
  const rules = db.prepare(`SELECT * FROM category_rules WHERE match_type = 'merchant' AND label IS NOT NULL`).all();
  let rows = null;
  for (const r of rules) {
    if (!P2P.test(r.label) || r.pattern !== legacyMerchantKey(r.label)) continue;
    const key = merchantKey(r.label);
    if (!key || key === r.pattern) continue;
    const words = r.pattern.split(' ');
    const direction = r.direction
      || (words.some((w) => OUT_WORDS.has(w)) ? 'out' : words.some((w) => IN_WORDS.has(w)) ? 'in' : null);
    if (!isBareRailKey(key)) {
      db.prepare('UPDATE category_rules SET pattern = ?, direction = ? WHERE id = ?').run(key, direction, r.id);
      continue;
    }
    rows ??= db.prepare('SELECT id, account_id, amount, merchant, name, split_of FROM transactions').all();
    const insert = db.prepare(`INSERT INTO category_rules (match_type, pattern, label, category, set_kind, set_name, created_at)
      VALUES ('transaction', ?, ?, ?, ?, ?, ?)`);
    for (const t of rows) {
      if (t.split_of) continue;
      if (legacyMerchantKey(t.merchant || t.name) !== r.pattern) continue;
      if (!ruleMatches({ ...r, match_type: 'merchant', pattern: '*', direction }, { ...t, merchant_key: '*' })) continue;
      insert.run(t.id, r.label, r.category, r.set_kind, r.set_name, r.created_at);
    }
    db.prepare('DELETE FROM category_rules WHERE id = ?').run(r.id);
  }
}

// Run every rule. Called after each sync, import and rule change, so new
// transactions inherit the corrections their older siblings already got.
//
// One transaction: a reader (or a backup) never sees the moment between rule
// effects being cleared and put back.
export function applyAllRules({ withReversals = true } = {}) {
  const result = db.transaction(() => {
    refreshMerchantKeys();
    rekeyPaymentAppRules();
    clearRuleEffects();
    const rules = db.prepare('SELECT * FROM category_rules ORDER BY created_at, id').all();
    const updated = applyRules(rules);
    // Refunds find their charges among what the rules left: a row a rule has
    // placed is an explicit correction and isn't re-read as a refund.
    const reversals = withReversals ? matchReversals() : 0;
    // Kinds, pairs and investment flows follow from the categories just set.
    const classified = classifyLedger();
    return { rules: rules.length, updated, reversals, classified };
  })();
  // The ledger just changed (a sync, an import, an edit): what the person
  // ruled on bills follows its stream to the new price (bills.js). Here and
  // not on every read, so reading streams writes nothing. Never fails the
  // rules over it — the rulings still match on the next run.
  try {
    result.rulings = refreshRulings();
  } catch (e) {
    console.error('[FinStore] refreshing bill rulings failed:', e.message);
  }
  return result;
}

const num = (v, name) => {
  if (v == null || v === '') return null;
  if (typeof v !== 'number' && !(typeof v === 'string' && /^\s*\d+(\.\d+)?\s*$/.test(v))) throw badRequest(`${name} must be a number of zero or more.`);
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw badRequest(`${name} must be a number of zero or more.`);
  return n;
};
const text = (v, name, max) => {
  if (v == null || v === '') return null;
  if (typeof v !== 'string' || v.length > max) throw badRequest(`${name} must be text of at most ${max} characters.`);
  return v.trim() || null;
};

/**
 * What a rule says, checked: its match, its conditions and the actions given
 * (an action left out is absent, not null). Shared by adding a rule and
 * editing one, so both refuse exactly the same things.
 */
function readRule(input) {
  const { match_type = 'merchant', pattern } = input;
  if (!pattern || typeof pattern !== 'string' || pattern.length > 200) throw badRequest('A rule needs something to match on (at most 200 characters).');
  if (!['merchant', 'transaction'].includes(match_type)) throw badRequest(`Unknown rule type "${match_type}".`);
  if (match_type === 'merchant' && isBareRailKey(pattern)) throw badRequest('That matches every payment-app transfer, whoever it is with; pick one transaction instead.');
  const label = text(input.label, 'Label', 200);
  const rawAccount = input.account_id;
  if (rawAccount != null && rawAccount !== '' && !(typeof rawAccount === 'number' || (typeof rawAccount === 'string' && /^\d+$/.test(rawAccount)))) {
    throw badRequest('No such account.');
  }
  const accountId = rawAccount == null || rawAccount === '' ? null : Number(rawAccount);
  if (accountId != null && !Number.isSafeInteger(accountId)) throw badRequest('No such account.');
  const cond = {
    amount_min: num(input.amount_min, 'The lowest amount'),
    amount_max: num(input.amount_max, 'The highest amount'),
    account_id: accountId,
    direction: input.direction || null,
  };
  if (cond.account_id != null && !db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(cond.account_id)) throw badRequest('No such account.');
  if (cond.direction && !DIRECTIONS.includes(cond.direction)) throw badRequest('Direction is "in" or "out".');
  if (cond.amount_min != null && cond.amount_max != null && cond.amount_min > cond.amount_max) throw badRequest('The lowest amount is above the highest.');
  if (match_type === 'transaction' && Object.values(cond).some((v) => v != null)) throw badRequest('A one-transaction rule takes no conditions.');
  const actions = {};
  if (input.category !== undefined) actions.category = text(input.category, 'Category', 64);
  if (input.set_kind !== undefined) {
    if (input.set_kind && !KINDS.includes(input.set_kind)) throw badRequest(`Unknown kind "${input.set_kind}".`);
    actions.set_kind = input.set_kind || null;
  }
  if (input.set_name !== undefined) actions.set_name = text(input.set_name, 'Name', 80);
  return { match_type, pattern, label, cond, actions };
}

const needsAction = (a) => {
  if (!a.category && !a.set_kind && !a.set_name) throw badRequest('A rule needs something to do: a category, a kind or a name.');
};
const sameRule = (match_type, pattern, cond, exceptId = null) => db.prepare(`SELECT * FROM category_rules
  WHERE match_type = ? AND pattern = ? AND amount_min IS ? AND amount_max IS ? AND account_id IS ? AND direction IS ?
    AND id IS NOT ?`)
  .get(match_type, pattern, cond.amount_min, cond.amount_max, cond.account_id, cond.direction, exceptId);
const ruleResult = (id) => {
  const rule = db.prepare('SELECT * FROM category_rules WHERE id = ?').get(id);
  return { rule, updated: ledgerRows().filter((t) => ruleMatches(rule, t)).length };
};

// Adds a rule, or updates the one with the same match and conditions: actions
// given replace that rule's, actions left out keep theirs, so "recategorise
// this merchant" and later "and it's a transfer" end up as one rule.
export function addRule(input = {}) {
  const { match_type, pattern, label, cond, actions } = readRule(input);
  const same = sameRule(match_type, pattern, cond);
  const merged = { category: null, set_kind: null, set_name: null, ...(same ? { category: same.category, set_kind: same.set_kind, set_name: same.set_name } : {}), ...actions };
  needsAction(merged);

  // The rule and what it does to the ledger land together or not at all.
  const id = db.transaction(() => {
    let ruleId;
    if (same) {
      db.prepare('UPDATE category_rules SET category = ?, set_kind = ?, set_name = ?, label = COALESCE(?, label) WHERE id = ?')
        .run(merged.category, merged.set_kind, merged.set_name, label, same.id);
      ruleId = same.id;
    } else {
      ruleId = db.prepare(`INSERT INTO category_rules (match_type, pattern, label, category, set_kind, set_name, amount_min, amount_max, account_id, direction)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(match_type, pattern, label, merged.category, merged.set_kind, merged.set_name, cond.amount_min, cond.amount_max, cond.account_id, cond.direction)
        .lastInsertRowid;
    }
    applyAllRules();
    return ruleId;
  })();
  return ruleResult(id);
}

const conflict = (message) => Object.assign(new Error(message), { status: 409 });
export const RULE_EDIT = ['label', 'category', 'set_kind', 'set_name', 'amount_min', 'amount_max', 'account_id', 'direction'];

/**
 * Edit a rule in place: what it matches (merchant or one transaction, and its
 * pattern) stays, and so do its id and when it was made, which is its place
 * in the order rules run (oldest first, so a later rule wins). Fields sent
 * replace the rule's; fields left out keep theirs. Checked as a new rule is
 * (readRule). Refused with 409 when the edited conditions are another rule's:
 * two rules can't share a match, and merging them silently would drop one.
 */
export function updateRule(id, body) {
  const old = db.prepare('SELECT * FROM category_rules WHERE id = ?').get(id);
  if (!old) throw notFound('No such rule.');
  const pick = (k) => (Object.hasOwn(body, k) ? body[k] : old[k]);
  const { match_type, pattern, label, cond, actions } = readRule({
    match_type: old.match_type,
    pattern: old.pattern,
    ...Object.fromEntries(RULE_EDIT.map((k) => [k, pick(k)])),
  });
  needsAction(actions);
  if (sameRule(match_type, pattern, cond, old.id)) {
    throw conflict('Another rule already matches exactly this. Edit that one, or delete one of the two.');
  }
  // The edit and what it does to the ledger land together or not at all.
  db.transaction(() => {
    db.prepare(`UPDATE category_rules SET label = ?, category = ?, set_kind = ?, set_name = ?,
        amount_min = ?, amount_max = ?, account_id = ?, direction = ? WHERE id = ?`)
      .run(label, actions.category, actions.set_kind, actions.set_name,
        cond.amount_min, cond.amount_max, cond.account_id, cond.direction, old.id);
    applyAllRules();
  })();
  return ruleResult(old.id);
}

// Deleting a rule puts back what the bank said (the next run starts from it).
// A correction you can't undo is a worse deal than the miscategorisation it fixed.
export function deleteRule(id) {
  const rule = db.prepare('SELECT * FROM category_rules WHERE id = ?').get(id);
  if (!rule) return { reverted: 0 };
  const reverted = ledgerRows().filter((t) => ruleMatches(rule, t)).length;
  db.transaction(() => {
    db.prepare('DELETE FROM category_rules WHERE id = ?').run(id);
    applyAllRules();
  })();
  return { reverted };
}

// ---------- reversals & reimbursements ----------
//
// A charge that comes back — a cancelled booking, a returned jacket, a travel
// credit — usually posts as its own row, and banks routinely file that row as a
// transfer rather than as a refund of the thing it cancels. The charge then
// counts against you forever while the money that came back counts as nothing.
// Real example that motivated this: three Chase Travel bookings ($1,464) were
// reversed within days, and travel for the month read $2,293 instead of $1,430.
//
// The match is deliberately strict — same merchant, same amount to the cent,
// within 60 days, each charge used at most once — because the failure mode of a
// loose rule is silently erasing real spending.
const REVERSAL_WINDOW_DAYS = 60;
const NON_SPEND_SET = new Set(NON_SPEND_CATEGORIES);

export function matchReversals() {
  // Pairs made before the match required the same merchant and currency (see
  // keyOf below) are undone, so the credit goes back to what the bank said.
  const merchantOf = (key, merchant, name) => key || merchantKey(merchant || name);
  for (const p of db.prepare(`
    SELECT r.id, r.currency AS rc, c.currency AS cc,
           r.merchant_key AS rk, r.merchant AS rm, r.name AS rn, c.merchant_key AS ck, c.merchant AS cm, c.name AS cn
    FROM transactions r JOIN transactions c ON c.id = r.reversal_of
    WHERE r.category_source = 'reversal'`).all()) {
    const rk = merchantOf(p.rk, p.rm, p.rn);
    if (p.rc !== p.cc || !rk || rk !== merchantOf(p.ck, p.cm, p.cn)) unmatchReversal(p.id);
  }
  // A refund whose charge is no longer a charge — the bank removed it, the
  // person left it out (not split: a split parent is left out by design), or
  // decided it isn't spending — cancels nothing any more, and goes back to
  // what the bank said it was.
  for (const r of db.prepare(`
    SELECT r.id, r.category_source FROM transactions r LEFT JOIN transactions c ON c.id = r.reversal_of
    WHERE r.reversal_of IS NOT NULL AND (
      c.id IS NULL
      -- A pairing FinStore made, to a charge since left out or called something
      -- other than spending. (One made some other way is left as it is.)
      OR (r.category_source = 'reversal' AND (
        (c.excluded = 1 AND NOT EXISTS (SELECT 1 FROM transactions p WHERE p.split_of = c.id))
        OR (c.kind_source IN ('user', 'rule') AND c.kind IS NOT NULL AND c.kind <> 'spend'))))`).all()) {
    if (r.category_source === 'reversal') unmatchReversal(r.id);
    else db.prepare('UPDATE transactions SET reversal_of = NULL WHERE id = ?').run(r.id);
  }
  // A refund already paired with its charge whose category a rule run reset
  // (the rule over it was deleted) goes back to the charge's category.
  db.prepare(`
    UPDATE transactions
    SET category_original = category, category_source = 'reversal',
        category = (SELECT c.category FROM transactions c WHERE c.id = transactions.reversal_of)
    WHERE reversal_of IS NOT NULL AND category_source IS NULL
      AND EXISTS (SELECT 1 FROM transactions c WHERE c.id = transactions.reversal_of)`).run();
  const rows = db.prepare(`
    SELECT id, account_id, date, name, merchant, merchant_key, amount, currency, category, category_original, category_source, reversal_of,
           excluded, kind, kind_source
    FROM transactions t WHERE pending = 0 AND split_of IS NULL
      -- A split charge is left out in favour of its parts, but it is still the
      -- one charge a refund of the whole amount cancels.
      AND (excluded = 0 OR EXISTS (SELECT 1 FROM transactions p WHERE p.split_of = t.id))
    ORDER BY date`).all();

  // A charge can only be cancelled once. Pairings already made are recorded on
  // the refund (reversal_of), so a second run neither re-matches a settled pair
  // nor lets a different refund claim a charge that is already spoken for.
  const claimed = new Set(rows.filter((t) => t.reversal_of).map((t) => t.reversal_of));

  // A refund is the same merchant giving back the same amount in the same
  // currency. Rows with no merchant key have nothing to say they're the same
  // merchant ("POS PURCHASE 448812" and "ACH PAYMENT 99120" both key as
  // nothing), and a C$400 credit doesn't cancel a US$400 charge.
  // The stored key, or the same key made from the row's own text when it
  // hasn't been stored yet (a row written since the last classification).
  const keyOf = (t) => {
    const m = t.merchant_key || merchantKey(t.merchant || t.name);
    return m ? `${m}|${t.currency}|${Math.abs(t.amount).toFixed(2)}` : null;
  };
  const charges = new Map();   // merchantKey|currency|amount → queue of candidate charges
  for (const t of rows) {
    if (t.amount <= 0 || claimed.has(t.id) || !keyOf(t)) continue;
    // Nor a charge the person (or a rule) has said isn't spending.
    if ((t.kind_source === 'user' || t.kind_source === 'rule') && t.kind && t.kind !== 'spend') continue;
    // Only spending can be reversed; a transfer out reversing isn't a refund.
    const cat = t.category;
    if (!cat || NON_SPEND_SET.has(cat)) continue;
    const key = keyOf(t);
    if (!charges.has(key)) charges.set(key, []);
    charges.get(key).push(t);
  }

  const stmt = db.prepare(`
    UPDATE transactions
    SET category_original = COALESCE(category_original, category),
        category = ?, category_source = 'reversal', reversal_of = ?
    WHERE id = ?`);
  let matched = 0;
  const run = db.transaction(() => {
    for (const t of rows) {
      if (t.amount >= 0 || t.excluded) continue;
      if (t.category_source === 'rule') continue;          // an explicit correction wins
      if ((t.kind_source === 'user' || t.kind_source === 'rule') && t.kind && t.kind !== 'refund') continue;
      if (t.reversal_of) continue;                          // already paired with its charge
      const cat = t.category_source ? t.category_original : t.category;
      if (cat && !NON_SPEND_SET.has(cat)) continue;         // already sitting in a spending category
      const key = keyOf(t);
      const queue = key && charges.get(key);
      if (!queue?.length) continue;
      // Nearest charge inside the window, each spent only once. (The first one
      // in date order is the OLDEST, which pairs a refund with a charge from
      // seven weeks ago when the one it cancels was last week.)
      let idx = -1;
      let best = Infinity;
      queue.forEach((c, i) => {
        const gap = Math.abs(daysBetween(c.date, t.date));
        if (gap <= REVERSAL_WINDOW_DAYS && gap < best) { best = gap; idx = i; }
      });
      if (idx === -1) continue;
      const charge = queue.splice(idx, 1)[0];
      stmt.run(charge.category, charge.id, t.id);
      matched++;
    }
  });
  run();
  return matched;
}

// Reversal matches are undone the same way rules are — by restoring what the
// bank said. Used when someone disagrees with a match.
export function unmatchReversal(transactionId) {
  return db.prepare(`
    UPDATE transactions SET category = COALESCE(category_original, category),
      category_original = NULL, category_source = NULL, reversal_of = NULL
    WHERE id = ? AND category_source = 'reversal'`).run(transactionId).changes;
}

// What a "recategorise this" control needs to offer: every top-level category
// (built-in, the person's own, and any already in use). The list itself lives
// in categories.js; GET /api/categories has the sub-categories too.
export const categoryOptions = () => topLevelKeys();

// The rule a UI would create for a given transaction — the caller shouldn't have
// to know how merchant keys are built.
export function ruleTargetFor(transactionId) {
  const t = db.prepare('SELECT id, name, merchant, merchant_key, category, amount FROM transactions WHERE id = ?').get(transactionId);
  if (!t) throw notFound('No such transaction.');
  const key = t.merchant_key || merchantKey(t.merchant || t.name);
  return {
    transactionId: t.id,
    // A payment-app key naming no one is not a merchant: no rule may key on it.
    merchantKey: isBareRailKey(key) ? null : key,
    label: t.merchant || t.name,
    category: t.category,
    direction: t.amount > 0 ? 'out' : 'in',
  };
}
