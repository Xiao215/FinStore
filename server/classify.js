import db from './db.js';
import { merchantKey, P2P, PERSON_RAIL } from './recurring.js';
import { daysBetween, today, addDays } from './analytics.js';
import { classifyInvestmentFlows } from './flows.js';

// One ledger truth (Phase 1).
//
// Every transaction gets a `kind`: what the money did. Everything that sums
// money (spending, income, budgets, the month review, insights, the forecast)
// reads it, instead of each re-deriving meaning from the bank's category — which
// is how a card autopay's credit leg became "income" and a transfer to savings
// became "spending".
//
//   spend          money gone: purchases, bills, loan payments, payments to people
//   income         pay, interest, refunds from the government — only on bank accounts
//   transfer       between the person's own accounts, or to/from one FinStore can't see
//   card_payment   paying a credit card (both legs): the purchases already counted
//   refund         money back from a merchant; nets against that category's spending
//   reimbursement  money back from a person; counts as neither income nor spending
//   investment     money moved into or out of a brokerage or retirement account
//   ignore         nothing to count (a loan's own interest accrual, for one)
//
// Who decided is `kind_source`: 'user' (set on the row), 'rule' (a rule with a
// kind action) or 'auto' (this file). Only 'auto' is ever recomputed, so a
// correction sticks. What this file wasn't sure of carries a `review_reason`,
// which is what the review queue (Transactions → Review) lists.
//
// Runs at the end of every sync, import and rule change (rules.js
// applyAllRules), and once at startup.

export const KINDS = ['spend', 'income', 'transfer', 'card_payment', 'refund', 'reimbursement', 'investment', 'ignore'];
export const KIND_LABELS = {
  spend: 'Spending', income: 'Income', transfer: 'Transfer', card_payment: 'Card payment',
  refund: 'Refund', reimbursement: 'Paid back', investment: 'Investing', ignore: 'Ignored',
};

export const REVIEW_REASONS = {
  payment_to_person: 'Paid to a person',
  payment_from_person: 'Money from a person',
  unmatched_transfer: 'Transfer with no other side',
  unmatched_card_payment: 'Card payment to a card FinStore can’t see',
  vague_category: 'No real category',
  new_merchant: 'First time at this merchant',
  split_mismatch: 'Split no longer adds up',
};

export { P2P };
// For deciding a kind, only the rails people use to pay each other. P2P above is
// broad on purpose (it guards what leaves for AI); here "Payment to Chase Card"
// or "PAYPAL *NETFLIX" must not read as paying a person.
const PERSON = PERSON_RAIL;
const CARD_WORDS = /\b(credit card|card payment|crd|card|visa|mastercard|amex|american express|discover|sapphire)\b/i;

// ---------- account roles ----------
// What the money in an account is for. Pairing and kinds read it; the person
// can override it (role_source 'user'), and the guess never overwrites that.
const RETIREMENT = /\b(401|403|457|ira|roth|rrsp|rrif|lira|lif|tfsa|fhsa|resp|rdsp|pension|retirement|keogh|sep|simple|thrift|tsp|profit sharing|hsa)\b/i;
export function roleFor({ type, subtype }) {
  const sub = String(subtype || '').toLowerCase();
  if (type === 'credit') return 'credit';
  if (type === 'loan') return 'loan';
  if (type === 'investment') return RETIREMENT.test(sub) || /^(401a|401k|403b|457b|529)$/.test(sub) ? 'retirement' : 'investment';
  if (type === 'depository') return /savings|cd|gic|money market|hsa|tfsa|rrsp|fhsa|resp|rdsp|cash management/.test(sub) ? 'savings' : 'spending';
  return 'asset';
}

function assignRoles() {
  const rows = db.prepare(`SELECT id, type, subtype, role FROM accounts WHERE role_source IS NULL OR role_source = 'auto'`).all();
  const set = db.prepare(`UPDATE accounts SET role = ?, role_source = 'auto' WHERE id = ?`);
  let n = 0;
  for (const a of rows) {
    const role = roleFor(a);
    if (role !== a.role) { set.run(role, a.id); n++; }
  }
  return n;
}

// ---------- merchant keys ----------
// Stored at ingest so rules, recurring detection and "first time here" all
// group the same way, in SQL. Recomputed for every row each run: the bank can
// rename a row (pending → posted), and keying is cheap.
export function refreshMerchantKeys() {
  const rows = db.prepare('SELECT id, name, merchant, merchant_key FROM transactions').all();
  const set = db.prepare('UPDATE transactions SET merchant_key = ? WHERE id = ?');
  let n = 0;
  db.transaction(() => {
    for (const t of rows) {
      const key = merchantKey(t.merchant || t.name) || null;
      if (key !== t.merchant_key) { set.run(key, t.id); n++; }
    }
  })();
  return n;
}

// ---------- pairing ----------
// Equal and opposite rows on two of the person's own accounts, a few days
// apart, are one movement of money seen from both ends. Equal and opposite is
// common by chance — a $50 dinner and a friend's $50 paying it back, a $2,000
// paycheque and a $2,000 rent cheque — so a pair also needs evidence that it
// is a transfer:
//   - at least one leg looks like one (bank category, or wording), and both do
//     when the money left a card;
//   - neither leg is income, or a purchase in a spending category, by the
//     bank's own reading — unless its wording says transfer;
//   - a payment-app leg (Zelle, Interac e-Transfer …) names a person, and two
//     such legs can be two different people: it pairs only with a leg the
//     person already called a transfer.
// A leg the person (or a rule) has decided is an anchor: its own kind stays,
// but its other side still pairs with it rather than being re-read alone.
const PAIR_WINDOW_DAYS = 5;
const TRANSFER_CATEGORIES = new Set(['TRANSFER_IN', 'TRANSFER_OUT', 'LOAN_PAYMENTS', 'LOAN_DISBURSEMENTS']);
const PAIR_KINDS = new Set(['transfer', 'card_payment', 'investment']);
const TRANSFER_WORDS = /\b(transfer|xfer|trnsfr|autopay|auto pay|epay|e-pay|online banking|withdrawal|from (chk|sav|checking|savings|chequing)|to (chk|sav|checking|savings|chequing)|thank you)\b/i;
const PAYMENT_WORDS = /\b(payment|pmt)\b/i;
const NOT_SPEND_CATEGORIES = new Set([...TRANSFER_CATEGORIES, 'INCOME', 'OTHER']);

// Wording or category that says "moving my own money". "Payment" alone says it
// only on a card or loan, or next to a card's name: a bill payment is spending.
function transferWords(name, role) {
  return TRANSFER_WORDS.test(name) || (PAYMENT_WORDS.test(name) && (role === 'credit' || role === 'loan' || CARD_WORDS.test(name)));
}

function transferish(t, role) {
  if (TRANSFER_CATEGORIES.has(t.category_original || t.category)) return true;
  return transferWords(t.name || '', role);
}

// Whether a row may pair at all, and how strongly it looks like a transfer.
function pairLeg(t, role) {
  const anchor = t.decided && PAIR_KINDS.has(t.kind);
  const bankCat = t.category_original || t.category;
  const words = transferWords(t.name || '', role);
  // A leg the person called something else (spending, income …) is theirs to
  // say: it never pairs.
  const blocked = (t.decided && !anchor) || (!anchor && (
    (bankCat === 'INCOME' && role !== 'credit')
    || (bankCat && !NOT_SPEND_CATEGORIES.has(bankCat) && !words)));
  return {
    t, anchor, blocked,
    person: PERSON.test(t.name || ''),
    looks: anchor || transferish(t, role),
    day: Math.round(Date.parse(`${t.date}T00:00:00Z`) / 86400000),
  };
}

function findPairs(rows, roles) {
  // Bucket by currency and absolute amount; only opposite signs pair.
  const buckets = new Map();
  for (const t of rows) {
    const leg = pairLeg(t, roles.get(t.account_id));
    if (leg.blocked) continue;
    const key = `${t.currency}|${Math.abs(t.amount).toFixed(2)}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(leg);
  }
  const candidates = [];
  for (const list of buckets.values()) {
    if (list.length < 2) continue;
    list.sort((x, y) => x.day - y.day);
    for (let i = 0; i < list.length; i++) {
      // Sorted by day, so only the next few days' rows can pair: a fare paid
      // every day doesn't turn this quadratic.
      for (let j = i + 1; j < list.length && list[j].day - list[i].day <= PAIR_WINDOW_DAYS; j++) {
        const A = list[i]; const B = list[j];
        const a = A.t; const b = B.t;
        if (a.account_id === b.account_id || Math.sign(a.amount) === Math.sign(b.amount)) continue;
        if (!A.looks && !B.looks) continue;
        if ((A.person || B.person) && !(A.anchor || B.anchor)) continue;
        const outLeg = a.amount > 0 ? A : B;
        if (roles.get(outLeg.t.account_id) === 'credit' && !(A.looks && B.looks)) continue;
        const gap = B.day - A.day;
        // Closest in time first; a decided leg, then two transfer-looking legs,
        // win ties; a counted copy beats one the person left out.
        const score = gap * 10 - (A.anchor || B.anchor ? 7 : 0) - (A.looks && B.looks ? 5 : 0) + (a.excluded || b.excluded ? 3 : 0);
        candidates.push({ a, b, score });
      }
    }
  }
  candidates.sort((x, y) => x.score - y.score
    || (x.a.id < y.a.id ? -1 : x.a.id > y.a.id ? 1 : 0)
    || (x.b.id < y.b.id ? -1 : x.b.id > y.b.id ? 1 : 0));
  const used = new Set();
  const pairs = [];
  for (const c of candidates) {
    if (used.has(c.a.id) || used.has(c.b.id)) continue;
    used.add(c.a.id); used.add(c.b.id);
    pairs.push(c.a.amount > 0 ? [c.a, c.b] : [c.b, c.a]); // [money out, money in]
  }
  return pairs;
}

// ---------- the kind of one unpaired row ----------
function kindOf(t, role) {
  // A category of the person's own making (USER_…) says where they file the
  // money, not what kind of money it is: a paycheque filed under "Day job" is
  // still income, a transfer filed under "Savings" still a transfer. The
  // bank's category answers that.
  const cat = String(t.category || '').startsWith('USER_') && t.category_source
    ? (t.category_original ?? null) : t.category;
  const detail = String(t.category_detail || '');
  const out = t.amount > 0;
  if (t.reversal_of) return { kind: 'refund' };

  if (role === 'credit') {
    if (out) return { kind: 'spend' }; // a purchase, whatever the bank called it
    // Money onto a card: paying it off (however labelled — autopay credits
    // arrive as "income" at some banks), or a merchant giving money back.
    if (transferish(t, role) || cat === 'INCOME') return { kind: 'card_payment' };
    return { kind: 'refund' };
  }
  if (role === 'loan') return { kind: out ? 'ignore' : 'transfer' };
  if (role === 'investment' || role === 'retirement') return { kind: 'investment' };

  // Bank accounts and anything else.
  if (!out) {
    if (cat === 'INCOME') return { kind: 'income' };
    if (PERSON.test(t.name || '')) return { kind: 'reimbursement', review: 'payment_from_person' };
    if (cat === 'TRANSFER_IN') {
      return detail.includes('INVESTMENT') || detail.includes('RETIREMENT')
        ? { kind: 'investment' }
        : { kind: 'transfer', review: 'unmatched_transfer' };
    }
    if (cat === 'LOAN_DISBURSEMENTS') return { kind: 'transfer' };
    if (TRANSFER_WORDS.test(t.name || '')) return { kind: 'transfer', review: 'unmatched_transfer' };
    return { kind: 'refund' };
  }
  if (cat === 'LOAN_PAYMENTS') {
    // Paying a card FinStore can't see: its purchases aren't here either, so
    // whether this is spending is the person's call (review). Any other loan
    // payment — mortgage, car, student line — is spending.
    return detail.includes('CREDIT_CARD') || CARD_WORDS.test(t.name || '')
      ? { kind: 'card_payment', review: 'unmatched_card_payment' }
      : { kind: 'spend' };
  }
  if (PERSON.test(t.name || '')) return { kind: 'spend', review: 'payment_to_person' };
  if (cat === 'TRANSFER_OUT') {
    if (detail.includes('INVESTMENT') || detail.includes('RETIREMENT')) return { kind: 'investment' };
    return { kind: 'transfer', review: 'unmatched_transfer' };
  }
  if (TRANSFER_WORDS.test(t.name || '') && !cat) return { kind: 'transfer', review: 'unmatched_transfer' };
  return { kind: 'spend' };
}

// The kinds of a pair's two legs, from the accounts at each end.
function pairKinds(outRole, inRole) {
  if (outRole === 'credit' || inRole === 'credit') return ['card_payment', 'card_payment'];
  if (['investment', 'retirement'].includes(outRole) || ['investment', 'retirement'].includes(inRole)) return ['investment', 'investment'];
  // A payment to a loan is spending from the bank side (the plan's rule 5: loan
  // payments are spending); the loan's own credit is the same money.
  if (inRole === 'loan') return ['spend', 'transfer'];
  return ['transfer', 'transfer'];
}

const VAGUE = (t) => !t.category || t.category === 'OTHER';
const REVIEW_WINDOW_DAYS = 90;
const NEW_MERCHANT_MIN = 250;
const VAGUE_MIN = 20;

export function classifyTransactions({ now = today() } = {}) {
  const roles = new Map(db.prepare('SELECT id, role FROM accounts').all().map((a) => [a.id, a.role]));
  const rows = db.prepare(`
    SELECT id, account_id, date, name, merchant, merchant_key, amount, currency, category, category_detail,
           category_original, category_source, reversal_of, pending, excluded, split_of, kind, kind_source, pair_id, review_reason
    FROM transactions ORDER BY date, id`).all();

  // Splits: children whose parent is gone go with it; a parent whose parts no
  // longer add up is flagged.
  const byId = new Map(rows.map((t) => [t.id, t]));
  const orphans = new Set(rows.filter((t) => t.split_of && !byId.has(t.split_of)).map((t) => t.id));
  const partsOf = new Map();
  for (const t of rows) {
    if (!t.split_of || !byId.has(t.split_of)) continue;
    partsOf.set(t.split_of, (partsOf.get(t.split_of) || 0) + t.amount);
  }

  const decided = (t) => t.kind_source === 'user' || t.kind_source === 'rule';
  // Left-out and split rows still pair: the money still moved, and dropping
  // one leg would leave the other to be re-read alone (as a refund, say).
  // Split parts don't: their amounts are pieces, not a movement.
  const pairable = rows.filter((t) => !t.pending && !t.split_of && !t.reversal_of)
    .map((t) => ({ ...t, decided: decided(t) }));
  const pairs = findPairs(pairable, roles);
  const next = new Map(); // id → { kind, pair_id, review }
  for (const [o, i] of pairs) {
    const [ko, ki] = pairKinds(roles.get(o.account_id), roles.get(i.account_id));
    const pairId = `${o.id}|${i.id}`;
    next.set(o.id, { kind: ko, pair_id: pairId, review: null });
    next.set(i.id, { kind: ki, pair_id: pairId, review: null });
  }

  // First-time merchants: the earliest posted row per key.
  const firstSeen = new Map();
  for (const t of rows) {
    if (t.pending || !t.merchant_key || firstSeen.has(t.merchant_key)) continue;
    firstSeen.set(t.merchant_key, t.id);
  }
  const reviewFrom = addDays(now, -REVIEW_WINDOW_DAYS);

  const set = db.prepare(`UPDATE transactions SET kind = ?, kind_source = ?, pair_id = ?, review_reason = ? WHERE id = ?`);
  let changed = 0;
  db.transaction(() => {
    for (const id of orphans) {
      db.prepare(`DELETE FROM category_rules WHERE match_type = 'transaction' AND pattern = ?`).run(id);
      db.prepare('DELETE FROM transactions WHERE id = ?').run(id);
    }
    for (const t of rows) {
      if (orphans.has(t.id)) continue;
      let kind; let source; let pairId = null; let review = null;
      if (decided(t)) {
        kind = t.kind; source = t.kind_source; pairId = next.get(t.id)?.pair_id || null;
      } else {
        source = 'auto';
        const p = next.get(t.id);
        // The parts of a split leg of a transfer are that transfer, in pieces.
        // So are the parts of a row whose kind the person (or a rule) decided:
        // a wire set to "transfer" stays a transfer when it is split.
        const parentRow = t.split_of ? byId.get(t.split_of) : null;
        const parent = t.split_of
          ? (next.get(t.split_of) ?? (parentRow && decided(parentRow) ? { kind: parentRow.kind } : null))
          : null;
        const k = p || (parent ? { kind: parent.kind } : kindOf(t, roles.get(t.account_id)));
        kind = k.kind; pairId = p ? p.pair_id : null; review = k.review || null;
        // Only recent rows are worth a question; years of history aren't.
        if (!review && kind === 'spend' && t.date >= reviewFrom && t.category_source !== 'rule') {
          if (VAGUE(t) && t.amount >= VAGUE_MIN) review = 'vague_category';
          else if (t.amount >= NEW_MERCHANT_MIN && firstSeen.get(t.merchant_key) === t.id) review = 'new_merchant';
        }
        if (review && t.date < reviewFrom) review = null;
      }
      if (partsOf.has(t.id) && Math.abs(partsOf.get(t.id) - t.amount) > 0.005) review = 'split_mismatch';
      if (kind !== t.kind || source !== t.kind_source || pairId !== t.pair_id || review !== t.review_reason) {
        set.run(kind, source, pairId, review, t.id);
        changed++;
      }
    }
  })();
  return { changed, pairs: pairs.length, removedSplits: orphans.size };
}

export function classifyLedger({ now } = {}) {
  const roles = assignRoles();
  const keys = refreshMerchantKeys();
  const tx = classifyTransactions({ now });
  const flows = classifyInvestmentFlows();
  return { roles, keys, ...tx, flows };
}
