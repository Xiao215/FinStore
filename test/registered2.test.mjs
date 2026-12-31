// Contribution room: the windows the totals are measured over, and what happens
// when the transaction feed does not cover them.
//
// Three things this file exists to hold down, all of them the same failure in
// different clothes — a number presented as a fact over a period FinStore cannot
// actually see:
//
//   1. A CRA room figure is a statement about January 1 of its year, not about
//      the day it was printed. A notice of assessment issued in March would
//      otherwise hide every contribution made in January and February, and room
//      already spent, reported as room still there, is what costs 1% a month.
//   2. A provider that reports 90 days of history cannot tell you what went in
//      before that. The visible total is a floor and the room left is a ceiling.
//   3. An account with no feed at all — one added by hand — is the same thing
//      with the window shut, and must never be counted as a confident zero.
//
// Same shape as the other suites: a temp database, the demo seed, no network.
// Every figure is scoped to an account this file created or measured as a delta,
// so nothing here breaks the next time the seed changes.
//
//   npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-test-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';

const { seedDemo } = await import('../server/demo.js');
const A = await import('../server/analytics.js');
const M = await import('../server/manual.js');
const Reg = await import('../server/registered.js');
const Ret = await import('../server/retirement.js');
const db = (await import('../server/db.js')).default;

seedDemo();

process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const YEAR = Number(A.today().slice(0, 4));
const bucket = (st, key) => st.buckets.find((b) => b.key === key);
const clear = () => Reg.saveConfig({ startingRoom: { tfsa: null, rrsp: null, fhsa: null, resp: null } });

// A linked CAD account with a feed, which is the case manual.js cannot produce
// and the one every window question turns on. Hung off the demo's own item so it
// looks exactly like a synced account.
const item = db.prepare(`SELECT id FROM items WHERE institution_name LIKE 'RBC%'`).get();
let seq = 0;
function linked(name, subtype, rows) {
  const id = db.prepare(`
    INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current)
    VALUES (?, ?, ?, 'investment', ?, 'CAD', 10000)`).run(item.id, `reg2_${seq++}`, name, subtype).lastInsertRowid;
  const ins = db.prepare(`INSERT INTO investment_transactions (id, account_id, date, type, subtype, amount, name, currency)
    VALUES (?, ?, ?, 'cash', ?, ?, ?, 'CAD')`);
  for (const [date, amount, sub = 'contribution'] of rows) {
    ins.run(`reg2_tx_${seq++}`, id, date, sub, -amount, 'Contribution');
  }
  return id;
}
const drop = (id) => db.prepare('DELETE FROM accounts WHERE id = ?').run(id);

test('the counting window starts on January 1 of the year the figure states, not the day it was printed', () => {
  // The window itself, before any account is involved.
  assert.equal(Reg.windowFrom('tfsa', { amount: 1, asOf: '2026-03-15' }, 2026), '2026-01-01',
    'a March notice still states room for the year, so January counts');
  assert.equal(Reg.windowFrom('rrsp', { amount: 1, asOf: '2026-04-30' }, 2026), '2026-01-01');
  assert.equal(Reg.windowFrom('fhsa', { amount: 1, asOf: '2026-06-01' }, 2026), '2026-01-01');
  assert.equal(Reg.windowFrom('tfsa', { amount: 1, asOf: '2025-01-01' }, 2026), '2025-01-01',
    'an older figure is carried from the start of ITS year, not this one');
  // The RESP is the one figure that is not a statement about a year: nobody
  // publishes RESP room, so it comes off a promoter's statement and is true on
  // the day it was produced.
  assert.equal(Reg.windowFrom('resp', { amount: 1, asOf: '2026-05-01' }, 2026), '2026-05-01');
  // And with nothing entered: the TFSA reaches back to 2009 because its room does.
  assert.equal(Reg.windowFrom('tfsa', null, 2026), '2009-01-01');
  assert.equal(Reg.windowFrom('rrsp', null, 2026), '2026-01-01');

  // Now with rows. A TFSA contribution in February, and a figure dated in March —
  // counting from the printed date would drop it, and tell someone they still
  // have room they spent three weeks earlier.
  clear();
  const id = linked('Tangerine TFSA', 'tfsa', [[`${YEAR}-02-10`, 5000], [`${YEAR}-04-10`, 1000]]);
  try {
    Reg.saveConfig({ startingRoom: { tfsa: { amount: 20000, asOf: `${YEAR}-03-15` } } });
    const b = bucket(Reg.registeredStatus(), 'tfsa');
    const acct = b.accounts.find((a) => a.accountId === id);
    assert.equal(acct.countedFrom, `${YEAR}-01-01`);
    assert.equal(acct.contributed, 6000, 'February is inside the window the figure speaks for');
    assert.equal(b.countedFrom, `${YEAR}-01-01`, 'and the card is told which window it is reading');
    assert.ok(b.caveats.some((c) => c.includes(`from January 1, ${YEAR} onwards is counted against it`)),
      'the card says what the code does, in the same sentence as the figure');
  } finally {
    drop(id);
    clear();
  }
});

test('contributions made before an RRSP notice was issued are subtracted, and the doubt is named', () => {
  // An RRSP notice is dated when it is issued. The CRA may or may not have had
  // these contributions when it worked out the figure, and no bank feed says. So
  // they are subtracted — the cheaper way to be wrong — and the amount that turns
  // on it is stated rather than quietly folded in.
  clear();
  const id = linked('Scotia iTRADE RRSP', 'rrsp', [[`${YEAR}-04-01`, 3000], [`${YEAR}-06-20`, 1000]]);
  try {
    Reg.saveConfig({ startingRoom: { rrsp: { amount: 30000, asOf: `${YEAR}-05-31` } } });
    const b = bucket(Reg.registeredStatus(), 'rrsp');
    const acct = b.accounts.find((a) => a.accountId === id);
    assert.equal(acct.contributed, 4000, 'both are counted');
    assert.equal(acct.beforeNotice, 3000, 'and April is flagged as the part the notice may already know about');
    assert.ok(b.beforeNotice >= 3000);
    assert.ok(b.caveats.some((c) => /counted twice/.test(c) && c.includes('C$')),
      'the ambiguity is stated with the amount attached, not resolved in silence');

    // A figure dated January 1 has no such window, and says nothing about one.
    Reg.saveConfig({ startingRoom: { rrsp: { amount: 30000, asOf: `${YEAR}-01-01` } } });
    const b2 = bucket(Reg.registeredStatus(), 'rrsp');
    assert.equal(b2.accounts.find((a) => a.accountId === id).beforeNotice, 0);
    assert.equal(b2.caveats.some((c) => /counted twice/.test(c)), false);
    assert.equal(b2.remaining, b.remaining, 'the room itself does not move — only the doubt about it');
  } finally {
    drop(id);
    clear();
  }
});

test('an RESP figure is read as true on its own date, because no year states it', () => {
  clear();
  const id = linked('Heritage RESP', 'resp', [[`${YEAR}-02-01`, 2000], [`${YEAR}-06-01`, 1500]]);
  try {
    Reg.saveConfig({ startingRoom: { resp: { amount: 40000, asOf: `${YEAR}-05-01` } } });
    const b = bucket(Reg.registeredStatus(), 'resp');
    const acct = b.accounts.find((a) => a.accountId === id);
    assert.equal(acct.countedFrom, `${YEAR}-05-01`);
    assert.equal(acct.contributed, 1500, 'February is already inside the statement, and is not deducted twice');
    assert.equal(b.remaining, 38500);
    assert.ok(b.caveats.some((c) => /read as your room on that date/.test(c)));
    // The feed starts before the window here, so nothing about it is a floor.
    assert.equal(acct.partialHistory, false);
    assert.equal(b.partialHistory, false);
  } finally {
    drop(id);
    clear();
  }
});

test('a feed that starts after the window makes the total a floor and the room a ceiling', () => {
  // The common case this misses otherwise: a provider reporting 90 days. There
  // are transactions, so the old "no rows at all" test never fires, and a
  // confident total gets printed over a window the feed does not cover.
  const start = A.addDays(A.today(), -90);
  const id = linked('Simplii TFSA', 'tfsa', [[start, 3000]]);
  try {
    Reg.saveConfig({ startingRoom: { tfsa: { amount: 25000, asOf: `${YEAR}-01-01` } } });
    const b = bucket(Reg.registeredStatus(), 'tfsa');
    const acct = b.accounts.find((a) => a.accountId === id);
    assert.equal(acct.partialHistory, true, 'the window opens in January and the feed does not');
    assert.equal(acct.historyFrom, start);
    assert.equal(acct.contributed, 3000, 'what IS visible still counts — hiding it would understate what is spent');
    assert.equal(acct.unknownContributions, false, 'this is not the blind case; it is the partial one');

    assert.equal(b.partialHistory, true, 'so the bucket total is a floor');
    assert.equal(b.upperBound, true, 'and the room left is a ceiling');
    // Still its own state, not folded into the no-feed one: insights.js says
    // "these accounts report no transactions" out loud, and this account does.
    assert.equal(b.contributedFloor, false);
    assert.ok(b.contributed >= 3000, 'the total is still stated — as a floor, not withheld');
    const caveat = b.caveats.find((c) => c.includes('Simplii TFSA'));
    assert.ok(caveat, 'the caveat names the account it cannot see behind');
    assert.match(caveat, /only goes back to/, 'and the date its history begins');
    assert.ok(/floor/.test(caveat) && /ceiling/.test(caveat), 'in the same words a blind account gets');

    // The demo's own TFSA has been contributing for over a year, so against a
    // January window it is fully covered — the flag has to be able to say no.
    const covered = b.accounts.filter((a) => a.accountId !== id);
    assert.ok(covered.length, 'the seed still has a TFSA of its own to compare against');
    assert.ok(covered.every((a) => a.partialHistory === false && a.historyFrom < `${YEAR}-01-01`));
  } finally {
    drop(id);
    clear();
  }

  // With the short-history account gone, the same bucket goes back to stating
  // its total as a fact — the demotion is caused by the account, not sticky.
  Reg.saveConfig({ startingRoom: { tfsa: { amount: 25000, asOf: `${YEAR}-01-01` } } });
  const after = bucket(Reg.registeredStatus(), 'tfsa');
  assert.equal(after.partialHistory, false);
  assert.equal(after.upperBound, false);
  clear();
});

test('a hand-added retirement account is a floor of zero, never a contributed zero', () => {
  const before = Ret.contributionStatus();
  const iraBefore = before.buckets.find((b) => b.key === 'ira');
  assert.ok(iraBefore, 'the demo has a Roth to sit beside');

  const roth = M.createManual({ name: 'Schwab Roth IRA', kind: 'investment', subtype: 'roth', currency: 'USD', value: 21000 });
  try {
    const st = Ret.contributionStatus();
    const row = st.accounts.find((a) => a.accountId === roth.id);
    assert.equal(row.noHistory, true, 'nothing to read means nothing is claimed');
    assert.equal(row.blindStart, null, 'and a feed with no rows has no start date to state');
    assert.equal(row.contributed, 0, 'zero is what is VISIBLE');

    const ira = st.buckets.find((b) => b.key === 'ira');
    assert.equal(ira.anyBlind, true, 'so the shared total is a floor, not the answer');
    assert.equal(ira.anyNoHistory, true);
    assert.equal(ira.total, iraBefore.total, 'and an unreadable account adds nothing to it either way');
    // The linked Roth beside it still reads as fully covered.
    const linkedRoth = ira.accounts.find((a) => a.accountId !== roth.id);
    assert.equal(linkedRoth.noHistory, false);
    assert.equal(linkedRoth.blindStart, null);

    // The way out is the one retirement.js already has: type in what FinStore
    // cannot see, and it counts.
    Ret.saveConfig({ adjustments: { [roth.id]: 4000 } });
    const adjusted = Ret.contributionStatus();
    const adjustedRow = adjusted.accounts.find((a) => a.accountId === roth.id);
    assert.equal(adjustedRow.total, 4000);
    assert.equal(adjustedRow.noHistory, true, 'still a floor — an entered figure is not a feed');
    assert.equal(adjusted.buckets.find((b) => b.key === 'ira').total, A.round2(iraBefore.total + 4000));
    Ret.saveConfig({ adjustments: { [roth.id]: 0 } });
  } finally {
    M.deleteManual(roth.id);
  }

  // And with it gone the bucket is confident again.
  const after = Ret.contributionStatus().buckets.find((b) => b.key === 'ira');
  assert.equal(after.anyNoHistory, false);
  assert.equal(after.anyBlind, false, 'the seeded Roth has reported all year');
});
