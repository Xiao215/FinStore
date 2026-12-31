// Regression tests for Canadian registered-account room.
//
// The demo seed carries a linked Wealthsimple TFSA and RRSP, because the card is
// invisible without them. It does NOT carry the case this module mostly has to
// survive: a registered account at a broker Plaid can't link, typed in by hand
// with no transaction feed behind it. So the fixtures here are built the way a
// real user would build them, through manual.js, on top of whatever the demo
// happens to hold.
//
// That baseline belongs to demo.js, not to this file, so nothing below asserts a
// total that includes it. Every figure is either scoped to an accountId this file
// created, or measured as the DELTA a fixture caused. A test that hardcodes the
// sum of the seed's contributions and its own is a test that fails the next time
// someone edits the seed, and it fails saying nothing about the module.
//
// What's worth asserting is mostly what the module REFUSES to say. Reporting
// zero contributed for an account with no history, or presenting the
// accumulated-since-2009 TFSA total as though it were someone's actual room,
// would both read as confident and cost 1% a month.
//
//   npm test
//
// No network, no Plaid keys, and the real ledger in data/ is never opened.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-test-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';

const { seedDemo } = await import('../server/demo.js');
const A = await import('../server/analytics.js');
const M = await import('../server/manual.js');
const Reg = await import('../server/registered.js');
const db = (await import('../server/db.js')).default;

seedDemo();

process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const YEAR = Number(A.today().slice(0, 4));
const bucket = (st, key) => st.buckets.find((b) => b.key === key);
const clear = () => Reg.saveConfig({ startingRoom: { tfsa: null, rrsp: null, fhsa: null, resp: null } });

// What the demo alone reports, read once before this file adds anything. Every
// count and total below is measured against it.
const seeded = Reg.registeredStatus();

// Two accounts someone typed in themselves, which is how most Canadians' TFSA
// and RRSP get into a tool like this. Named away from the demo's Wealthsimple
// pair so a failure message says which account it means.
const tfsa = M.createManual({ name: 'Questrade TFSA', kind: 'investment', subtype: 'tfsa', currency: 'CAD', value: 18400 });
const rrsp = M.createManual({ name: 'Scotia iTRADE RRSP', kind: 'investment', subtype: 'rrsp', currency: 'CAD', value: 9250 });

test('registered accounts are found by subtype and by name, and US accounts stay out', () => {
  const st = Reg.registeredStatus();
  assert.equal(st.tracked - seeded.tracked, 2, 'the two hand-added accounts should both be picked up');
  // A card per bucket that has an account in it, in the published order, and none
  // for the two that do not — derived from the accounts rather than listed, so it
  // stays an assertion about the module and not about the seed.
  const present = new Set(st.accounts.map((a) => a.bucket));
  assert.deepEqual(st.buckets.map((b) => b.key), ['tfsa', 'rrsp', 'fhsa', 'resp'].filter((k) => present.has(k)),
    'buckets appear only for accounts that exist');
  assert.ok(present.has('tfsa') && present.has('rrsp') && !present.has('fhsa') && !present.has('resp'));
  // Hand-added accounts are flagged as such, alongside whatever the demo linked.
  const mine = st.accounts.filter((a) => a.accountId === tfsa.id || a.accountId === rrsp.id);
  assert.equal(mine.length, 2, 'both are found by their subtype alone');
  assert.ok(mine.every((a) => a.manual && !a.byName));

  // Subtype first, name only as the fallback — Plaid reports most Canadian
  // brokers as plain brokerages and puts the registration in the name.
  assert.equal(Reg.bucketFor('tfsa', 'Anything'), 'tfsa');
  assert.equal(Reg.bucketFor('brokerage', 'RBC Direct Investing TFSA 1102'), 'tfsa');
  assert.equal(Reg.bucketFor('brokerage', 'Questrade Individual RRSP'), 'rrsp');
  assert.equal(Reg.bucketFor('brokerage', 'Joint Non-Registered'), null);
  // A US retirement account must not wander into a Canadian bucket.
  assert.equal(Reg.bucketFor('roth', 'Vanguard Roth IRA'), null);

  // The demo's USD Roth and HSA are investment accounts too, and must stay out.
  assert.equal(st.accounts.some((a) => a.currency !== 'CAD'), false);
});

test('an account with no transaction history reports room used as unknown, not zero', () => {
  const b = bucket(Reg.registeredStatus(), 'tfsa');
  const acct = b.accounts.find((a) => a.accountId === tfsa.id);
  assert.equal(acct.unknownContributions, true, 'a hand-added account has nothing to read');
  assert.equal(acct.contributed, null, 'zero would be a claim, and the wrong one');
  // One unreadable account is enough to demote the whole bucket: what is shown as
  // used is a floor, and what is shown as left is a ceiling, even though the
  // demo's linked TFSA sitting beside it does have a feed.
  assert.equal(b.contributedFloor, true);
  assert.equal(b.upperBound, true, 'room left is therefore a ceiling');
  assert.ok(b.caveats.some((c) => /no transaction history/.test(c)), 'and the card says so in words');
  assert.ok(b.caveats.some((c) => c.includes('Questrade TFSA')), 'and names the account it cannot read');

  // When NOTHING in a bucket can be read, the total is not a floor of zero — it
  // is refused outright. That needs a bucket with no linked account in it, so:
  // a RESP, which nothing else in this file or the seed creates.
  const resp = M.createManual({ name: 'Heritage RESP', kind: 'investment', subtype: 'resp', currency: 'CAD', value: 5200 });
  try {
    const rb = bucket(Reg.registeredStatus(), 'resp');
    assert.equal(rb.contributed, null, 'and the bucket total inherits it');
    assert.equal(rb.thisYear, null, 'as does the year to date');
    assert.equal(rb.contributedFloor, true);
    assert.equal(rb.upperBound, true);
  } finally {
    M.deleteManual(resp.id);
  }
});

test('with no CRA figure entered, TFSA room is the accumulated total labelled as an upper bound', () => {
  clear();
  const b = bucket(Reg.registeredStatus(), 'tfsa');
  assert.equal(b.limitBasis, 'accumulated');
  assert.equal(b.upperBound, true, 'it is a ceiling, never presented as the answer');
  assert.equal(b.unknown, false, 'but it is a number, so it is shown');
  // 2009-2026 inclusive: 5000x4 + 5500x2 + 10000 + 5500x3 + 6000x4 + 6500 + 7000x3.
  if (YEAR === 2026) assert.equal(b.limit, 109000);
  assert.equal(b.annualLimit, 7000, `the ${YEAR} annual amount`);
  assert.ok(b.caveats.some((c) => /resident and 18 or older/.test(c)), 'the assumptions are stated, not buried');
  assert.match(b.whereToLook, /CRA My Account/, 'and it names where the real figure lives');
});

test('RRSP and FHSA say they do not know, and name the line to copy', () => {
  clear();
  const b = bucket(Reg.registeredStatus(), 'rrsp');
  assert.equal(b.unknown, true);
  assert.equal(b.limit, null, 'a limit FinStore cannot know must not be a number');
  assert.equal(b.remaining, null);
  assert.equal(b.pct, null);
  assert.match(b.whereToLook, /Available contribution room/, 'the exact line on the notice of assessment');
  assert.ok(b.caveats.some((c) => /18% of the previous year's earned income/.test(c)), 'the rule is named even when the figure is not');
  assert.ok(b.caveats.some((c) => /pension adjustment/.test(c)));

  // FHSA has no accounts here, so it has no card — and that is correct.
  assert.equal(bucket(Reg.registeredStatus(), 'fhsa'), undefined);
});

test('a saved notice-of-assessment figure changes the answer', () => {
  clear();
  const before = bucket(Reg.registeredStatus(), 'rrsp');
  assert.equal(before.unknown, true);

  Reg.saveConfig({ startingRoom: { rrsp: { amount: 14200, asOf: `${YEAR}-04-30` } } });
  const after = bucket(Reg.registeredStatus(), 'rrsp');
  assert.equal(after.unknown, false);
  assert.equal(after.limitBasis, 'noa');
  assert.equal(after.limit, 14200);
  assert.equal(after.startingRoom.asOf, `${YEAR}-04-30`);
  assert.ok(after.caveats.some((c) => /only as current as what your issuers had filed/.test(c)));

  // A figure from an earlier year accrues the TFSA annual amounts since, and says
  // that it did — the RRSP cannot, because the accrual needs an income figure.
  Reg.saveConfig({ startingRoom: { tfsa: { amount: 12000, asOf: `${YEAR - 1}-01-01` } } });
  const t = bucket(Reg.registeredStatus(), 'tfsa');
  assert.equal(t.accrued, 7000, `only ${YEAR} accrues on top of a start-of-${YEAR - 1} figure`);
  assert.equal(t.limit, 19000);
  assert.equal(t.upperBound, true, 'still a ceiling — the accounts have no history to read');

  Reg.saveConfig({ startingRoom: { rrsp: { amount: 14200, asOf: `${YEAR - 1}-06-01` } } });
  const r = bucket(Reg.registeredStatus(), 'rrsp');
  assert.equal(r.limit, 14200, 'nothing is invented for the year in between');
  assert.equal(r.stale, true);
  assert.ok(r.caveats.some((c) => /Nothing has been added for/.test(c)));

  // Clearing the box has to lead back to "not known", or a typo is permanent.
  clear();
  assert.equal(bucket(Reg.registeredStatus(), 'rrsp').unknown, true);

  assert.throws(() => Reg.saveConfig({ startingRoom: { tfsa: { amount: -5 } } }), /zero or more/);
  assert.throws(() => Reg.saveConfig({ startingRoom: { tfsa: { amount: 100, asOf: '2099-01-01' } } }), /future/);
  assert.throws(() => Reg.saveConfig({ startingRoom: { rrif: { amount: 100 } } }), /Unknown account type/);
});

test('FHSA room is not stacked forward, because only one year of it carries', () => {
  const fhsa = M.createManual({ name: 'EQ Bank FHSA', kind: 'investment', subtype: 'fhsa', currency: 'CAD', value: 8000 });
  clear();
  const b0 = bucket(Reg.registeredStatus(), 'fhsa');
  assert.equal(b0.unknown, true, 'no figure entered, and none can be derived');
  assert.equal(b0.annualLimit, 8000);
  assert.ok(b0.caveats.some((c) => /C\$16,000/.test(c)), 'the one-year carry-forward cap is spelled out');
  assert.ok(b0.caveats.some((c) => /C\$40,000/.test(c)), 'as is the lifetime limit');

  // Three years of $8,000 piled onto an old figure would be room the CRA never
  // granted — the whole reason FHSA carry-forward is capped at one year.
  Reg.saveConfig({ startingRoom: { fhsa: { amount: 16000, asOf: `${YEAR - 3}-01-01` } } });
  const b1 = bucket(Reg.registeredStatus(), 'fhsa');
  assert.equal(b1.accrued, 0);
  assert.equal(b1.limit, 16000);
  assert.equal(b1.stale, true);
  assert.ok(b1.caveats.some((c) => /does not stack/.test(c)));

  M.deleteManual(fhsa.id);
  clear();
});

test('an RRSP contribution in the first 60 days counts against the prior tax year', () => {
  // The rule nobody's bank feed labels: February's RRSP rush is mostly last
  // year's deduction, and counting it in the year it landed would report someone
  // over their limit while they are exactly at it.
  assert.equal(Reg.rrspDeadline(2026), '2026-03-02', 'March 1 2026 is a Sunday, so the CRA moves it');
  assert.equal(Reg.rrspDeadline(2027), '2027-03-01');
  assert.equal(Reg.rrspDeadline(2028), '2028-02-29', 'a leap year has its 60th day in February');

  assert.equal(Reg.taxYearOf({ date: '2026-02-20', name: 'Contribution' }, 'rrsp'), 2025);
  assert.equal(Reg.taxYearOf({ date: '2026-03-15', name: 'Contribution' }, 'rrsp'), 2026);
  // Only the RRSP works this way — a TFSA deposit in February spends this year's
  // room, and there is no first-60-days election for it.
  assert.equal(Reg.taxYearOf({ date: '2026-02-20', name: 'Contribution' }, 'tfsa'), 2026);
  // An explicit designation in the description beats the calendar either way.
  assert.equal(Reg.taxYearOf({ date: '2026-02-20', name: 'RRSP contribution for 2026' }, 'rrsp'), 2026);

  // Now with real rows. A linked RRSP is needed, because the point of the test is
  // what the transaction feed says.
  //
  // The demo seeds an RRSP with a February contribution of its own, so the bucket
  // is read twice — once before these rows exist and once after — and every total
  // below is the difference. Under the same entered figure both times, so the
  // limit cancels out and only the two contributions move.
  Reg.saveConfig({ startingRoom: { rrsp: { amount: 20000, asOf: `${YEAR}-01-01` } } });
  const before = bucket(Reg.registeredStatus(), 'rrsp');

  const item = db.prepare(`SELECT id FROM items WHERE institution_name LIKE 'RBC%'`).get();
  const id = db.prepare(`
    INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current)
    VALUES (?, 'test_rrsp_linked', 'RBC Direct Investing RRSP', 'investment', 'brokerage', 'CAD', 22000)`)
    .run(item.id).lastInsertRowid;
  const ins = db.prepare(`INSERT INTO investment_transactions (id, account_id, date, type, subtype, amount, name, currency)
    VALUES (?, ?, ?, 'cash', ?, ?, ?, 'CAD')`);
  ins.run('t-rrsp-feb', id, `${YEAR}-02-14`, 'contribution', -4000, 'Contribution');
  ins.run('t-rrsp-jun', id, `${YEAR}-06-14`, 'contribution', -1500, 'Contribution');

  const b = bucket(Reg.registeredStatus(), 'rrsp');
  const acct = b.accounts.find((a) => a.accountId === id);
  assert.equal(acct.byName, true, 'a brokerage subtype with RRSP in the name is still an RRSP');
  assert.equal(acct.thisYear, 1500, 'only June counts against this year');
  assert.equal(acct.priorYearTotal, 4000, 'February belongs to last year');
  assert.equal(b.priorYearTotal - before.priorYearTotal, 4000, 'and the bucket carries it as last year’s too');
  assert.equal(b.thisYear - before.thisYear, 1500, 'while only June lands on this year');
  assert.ok(b.caveats.some((c) => /first 60 days/.test(c)), 'and the card explains why the totals differ');
  // Only June comes off this year's room. February's 4,000 spent last year's
  // room, and the CRA's figure for this year already reflects it — taking it
  // off again would subtract it from the wrong year.
  assert.equal(b.contributed - before.contributed, 1500);
  assert.equal(before.remaining - b.remaining, 1500, 'February’s 4,000 is not taken off this year’s room');
  assert.ok(b.caveats.some((c) => /not taken off the room above/.test(c)), 'and the card says why');

  db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
  clear();
});

test('a TFSA withdrawal is room that returns in January, not room you have now', () => {
  // Read before and after again: the demo's TFSA has been paying in C$200 a month
  // for over a year, and none of that is this test's business. What is this test's
  // business is that 5,000 in and 3,000 out moves the room left by 5,000, not by
  // the 2,000 net — the whole point of the January reset.
  Reg.saveConfig({ startingRoom: { tfsa: { amount: 10000, asOf: `${YEAR}-01-01` } } });
  const before = bucket(Reg.registeredStatus(), 'tfsa');

  const item = db.prepare(`SELECT id FROM items WHERE institution_name LIKE 'RBC%'`).get();
  const id = db.prepare(`
    INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current)
    VALUES (?, 'test_tfsa_linked', 'RBC TFSA', 'investment', 'tfsa', 'CAD', 6000)`)
    .run(item.id).lastInsertRowid;
  const ins = db.prepare(`INSERT INTO investment_transactions (id, account_id, date, type, subtype, amount, name, currency)
    VALUES (?, ?, ?, 'cash', ?, ?, ?, 'CAD')`);
  ins.run('t-tfsa-in', id, `${YEAR}-02-01`, 'contribution', -5000, 'Contribution');
  ins.run('t-tfsa-out', id, `${YEAR}-05-01`, 'withdrawal', 3000, 'Withdrawal');

  const b = bucket(Reg.registeredStatus(), 'tfsa');
  assert.equal(b.accounts.find((a) => a.accountId === id).withdrawnThisYear, 3000);
  assert.equal(b.withdrawnThisYear - before.withdrawnThisYear, 3000);
  assert.equal(b.roomReturnsOn, `${YEAR + 1}-01-01`);
  assert.equal(before.remaining - b.remaining, 5000, 'the 3,000 taken out is NOT available again this year');
  assert.ok(b.caveats.some((c) => /January 1 of the following year/.test(c) && /1% a month/.test(c)),
    'the most expensive rule in the file is stated on every TFSA card');

  db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
  clear();
});

test('the published figures carry the year they were checked for', () => {
  const st = Reg.registeredStatus();
  assert.equal(st.currency, 'CAD');
  assert.ok(st.limitsVerifiedThrough >= 2026);
  assert.equal(st.limitsVerified, YEAR <= st.limitsVerifiedThrough);
  if (YEAR === 2026) {
    assert.equal(st.tfsaAnnualLimit, 7000);
    assert.equal(st.rrspDollarMax, 33810);
  }
  assert.equal(st.rrspRate, 0.18);
  // A year past what has been verified is said out loud rather than guessed at.
  const ahead = Reg.saveConfig({ year: st.limitsVerifiedThrough + 1 });
  const future = Reg.registeredStatus();
  assert.equal(future.limitsVerified, false);
  assert.ok(future.buckets.every((b) => b.caveats.some((c) => /last checked for/.test(c))));
  assert.equal(ahead.year, st.limitsVerifiedThrough + 1);
  Reg.saveConfig({ year: YEAR });
});

test('no CAD registered accounts is an empty state, not an empty grid', () => {
  // Someone with no TFSA and no RRSP is a real user, and the demo can no longer
  // stand in for them — it seeds both. So the state is built rather than found:
  // every CAD account this module would claim is removed inside a transaction,
  // the empty state is read, and the transaction is rolled back. Nothing here
  // survives the test, which matters because node:test runs the whole file in one
  // process against one database.
  const registered = db.prepare(`SELECT id, name, subtype FROM accounts WHERE type = 'investment' AND currency = 'CAD'`)
    .all().filter((a) => Reg.bucketFor(a.subtype, a.name));
  assert.ok(registered.length > 0, 'there is something to clear, or this proves nothing');

  db.exec('BEGIN');
  try {
    const drop = db.prepare('DELETE FROM accounts WHERE id = ?');
    for (const a of registered) drop.run(a.id);

    const st = Reg.registeredStatus();
    assert.equal(st.tracked, 0);
    assert.deepEqual(st.buckets, [], 'nothing to show means nothing is drawn');
    assert.deepEqual(st.accounts, []);
    // The demo's USD Roth, HSA and brokerage are all still there and all ignored.
    assert.ok(db.prepare(`SELECT COUNT(*) AS n FROM accounts WHERE type = 'investment'`).get().n > 0);
  } finally {
    db.exec('ROLLBACK');
  }

  // And the accounts are back, so the file leaves the database as it found it.
  assert.equal(Reg.registeredStatus().tracked, registered.length);
});
