// Regression tests for the insight generators that speak for the newer modules:
// manual assets, the debt plan, Canadian registered room and the money flow.
//
// Same setup as analysis.test.mjs — a freshly seeded demo database in a temp
// directory, no network, no Plaid keys, and the real ledger in data/ never
// opened. The demo seed is the fixture wherever it can be; where it can't (there
// are no hand-added assets in it, and none of its debts carry a rate) each test
// builds exactly what it needs through the same module APIs the UI uses, and
// takes it back out again so the next test starts where this one did.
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
const I = await import('../server/insights.js');
const M = await import('../server/manual.js');
const D = await import('../server/debt.js');
const Reg = await import('../server/registered.js');
const db = (await import('../server/db.js')).default;

seedDemo();

process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const gen = (opts = {}) => I.generateInsights(opts).insights;
const of = (kind, opts = {}) => gen(opts).filter((i) => i.kind === kind);
const accountId = (name) => db.prepare('SELECT id FROM accounts WHERE name = ?').get(name).id;
const daysAgo = (n) => A.addDays(A.today(), -n);
const year = Number(A.today().slice(0, 4));

// Contributions and withdrawals the demo doesn't seed. Plaid credits cash with a
// NEGATIVE amount for money going in, which is the convention registered.js reads.
const invTx = (id, account, date, amount, subtype = 'contribution', name = 'Contribution') =>
  db.prepare(`INSERT OR REPLACE INTO investment_transactions
    (id, account_id, security_id, date, type, subtype, quantity, price, amount, fees, name, currency)
    VALUES (?, ?, NULL, ?, 'cash', ?, NULL, NULL, ?, 0, ?, 'CAD')`).run(id, account, date, subtype, amount, name);
const dropTx = (id) => db.prepare('DELETE FROM investment_transactions WHERE id = ?').run(id);
const clearRoom = () => Reg.saveConfig({ year, startingRoom: { tfsa: null, rrsp: null, fhsa: null } });

test('the new generators say nothing on data that cannot back them', () => {
  // No rate on any demo debt, no hand-added assets, and no CRA figure entered:
  // three modules with nothing true to say, and the only thing said is the one
  // that needs no data at all — that the rates are missing.
  assert.equal(of('debt_cost').length, 0, 'no APR anywhere means no claim about what debt costs');
  assert.equal(of('stale_valuation').length, 0);
  assert.equal(of('registered_room').length, 0, 'a TFSA ceiling is not room, and room nobody entered is not known');

  const missing = of('debt_no_rate');
  assert.ok(missing.length > 0, 'a debt with a balance and no rate is worth saying once');
  for (const m of missing) {
    assert.equal(m.severity, 'info');
    assert.equal(m.link.page, 'Wealth');
    assert.equal(m.link.params.tab, 'debt');
  }
  // Every new insight is still a well-formed one.
  for (const i of gen()) {
    assert.ok(i.title && i.detail && i.currency);
    assert.doesNotMatch(i.detail, /\d{4}-\d{2}-\d{2}/, `insight ${i.id} leaks an ISO date into prose`);
    assert.doesNotMatch(`${i.title} ${i.detail}`, /NaN|undefined|Infinity|null/);
  }
});

test('the missing-rate prompt ignores loose change, and one dismissal is final', (t) => {
  const small = M.createManual({ name: 'Dentist payment plan', kind: 'loan', currency: 'USD', value: 180 });
  t.after(() => { I.undismissAll(); M.deleteManual(small.id); });
  const named = of('debt_no_rate').flatMap((i) => `${i.title} ${i.detail}`).join(' ');
  assert.ok(!named.includes('Dentist'), 'a $180 balance is not worth asking anyone about');

  const one = of('debt_no_rate').find((i) => i.currency === 'USD');
  assert.ok(one, 'the demo card has a balance and no rate');
  // The id deliberately carries no month, so dismissing it dismisses it for good
  // rather than bringing it back in four weeks.
  assert.doesNotMatch(one.id, /\d{4}-\d{2}$/);
  I.dismissInsight(one.id);
  assert.equal(of('debt_no_rate').some((i) => i.id === one.id), false);
  assert.equal(I.generateInsights({ asOf: A.addDays(A.today(), 40) }).insights.some((i) => i.id === one.id), false,
    'a month later it must still be quiet');

});

test('a card that only ever gets its minimum is named by the year it clears, not by the day it costs', (t) => {
  // $4,200 at 19.99% against a $78 minimum: the payment is barely above the
  // interest, so the balance takes over eleven years to go.
  const card = M.createManual({
    name: 'Department store card', kind: 'credit', currency: 'USD',
    value: 4200, apr: 19.99, minimum_payment: 78,
  });
  t.after(() => M.deleteManual(card.id));

  const found = of('debt_cost').filter((i) => i.currency === 'USD');
  assert.equal(found.length, 1, 'the payoff date and the daily cost are one finding, never two cards');
  const [i] = found;
  assert.equal(i.severity, 'watch');
  assert.match(i.title, /^At the minimum, Department store card isn't paid off until 20\d\d$/);
  assert.ok(Number(i.title.slice(-4)) - year >= 10, 'only worth saying when the date is genuinely far away');
  assert.match(i.detail, /\$4,200 at 19\.99%/);
  assert.match(i.detail, /twice the minimum — \$156 a month/, 'the way out belongs in the same sentence as the trap');
  assert.equal(i.link.params.tab, 'debt');

  // A rate the person can't be told, because nobody has told FinStore.
  D.setTerms(card.id, { apr: null });
  assert.equal(of('debt_cost').filter((x) => x.currency === 'USD').length, 0, 'no rate, no claim');
});

test('a card that is paid off every month is not carrying debt, whatever its balance says', (t) => {
  // The demo pays roughly $1,725 a month against a $1,842 card — a statement
  // balance that turns over, not a debt. Putting a rate on it must not produce a
  // sentence about what it costs, because it costs nothing.
  const chase = accountId('Chase Sapphire Preferred');
  t.after(() => D.setTerms(chase, { apr: null, minimum_payment: null }));
  D.setTerms(chase, { apr: 22.99, minimum_payment: 40 });
  const carried = D.debtAccounts('USD').find((a) => a.id === chase);
  assert.ok(carried.observedPayment > carried.balance * 0.75, 'the demo pays this card down every month');
  assert.equal(of('debt_cost').filter((i) => i.currency === 'USD').length, 0);
});

test('what the debt costs a day is only said once it is worth a day of anyone\'s attention', (t) => {
  const loc = accountId('RBC Student Line of Credit');
  t.after(() => D.setTerms(loc, { apr: null, minimum_payment: null }));
  D.setTerms(loc, { apr: 8.45, minimum_payment: 145 });
  // C$5,200 at 8.45% is C$37 a month. True, and not a headline.
  assert.equal(of('debt_cost').filter((i) => i.currency === 'CAD').length, 0);

  const mortgage = M.createManual({
    name: 'Test mortgage', kind: 'mortgage', currency: 'CAD',
    value: 300000, apr: 4.5, minimum_payment: 1800,
  });
  t.after(() => M.deleteManual(mortgage.id));
  const found = of('debt_cost').filter((i) => i.currency === 'CAD');
  assert.equal(found.length, 1);
  const [i] = found;
  assert.equal(i.severity, 'info', 'a mortgage at prime is worth knowing, not worth worrying about');
  assert.match(i.title, /^Your debt costs C\$\d+\.\d\d a day$/);
  assert.match(i.detail, /Test mortgage is C\$1,125/, 'the biggest contributor is named');
  assert.match(i.detail, /2 balances/);
  // A twenty-five year mortgage clearing in twenty-five years is the plan
  // working, so it never gets the payoff-date treatment a card would.
  assert.doesNotMatch(i.title, /At the minimum/);
});

test('a hand-entered value going stale is named with its date, by what kind of thing it is', (t) => {
  const wallet = M.createManual({ name: 'Cold wallet', kind: 'crypto', currency: 'USD', value: 9000, asOf: daysAgo(60) });
  const cottage = M.createManual({ name: 'Cottage', kind: 'property', currency: 'USD', value: 300000, asOf: daysAgo(60) });
  const coins = M.createManual({ name: 'Odd coins', kind: 'crypto', currency: 'USD', value: 400, asOf: daysAgo(60) });
  t.after(() => { for (const a of [wallet, cottage, coins]) M.deleteManual(a.id); });

  const stale = of('stale_valuation');
  assert.equal(stale.length, 1, 'two months is a lifetime for crypto and nothing at all for a house');
  assert.equal(stale[0].severity, 'info');
  assert.match(stale[0].title, /^Cold wallet hasn't been revalued since \w+ \d+, \d{4}$/);
  assert.match(stale[0].detail, /^\$9,000, entered 2 months ago and carried flat/);
  assert.equal(stale[0].link.page, 'Accounts');
  assert.equal(stale.some((i) => i.title.includes('Odd coins')), false, 'a $400 figure drifting is not news');

  // Re-valuing it today is the fix, and the finding goes when the fix lands.
  M.updateManual(wallet.id, { value: 9400, asOf: A.today() });
  assert.equal(of('stale_valuation').length, 0);

  // ...and a house nobody has looked at in over a year is a different matter.
  const chalet = M.createManual({ name: 'Chalet', kind: 'property', currency: 'USD', value: 280000, asOf: daysAgo(400) });
  t.after(() => M.deleteManual(chalet.id));
  const old = of('stale_valuation');
  assert.equal(old.length, 1);
  assert.match(old[0].title, /^Chalet hasn't been revalued/);
  assert.match(old[0].detail, /13 months ago/);
  assert.match(old[0].detail, /Worth a fresh look once a year/);
});

test('an over-contributed TFSA is the loudest thing the CRA rules can produce', (t) => {
  t.after(() => { clearRoom(); dropTx('t_tfsa_big'); });
  invTx('t_tfsa_big', accountId('Wealthsimple TFSA'), `${year}-01-15`, -20000, 'contribution', 'TFSA contribution');
  // An entered CRA figure moves the window contributions are counted over, so
  // the room is set against what the year actually shows once it's in place.
  Reg.saveConfig({ year, startingRoom: { tfsa: { amount: 0, asOf: `${year}-01-01` } } });
  const before = Reg.registeredStatus().buckets.find((b) => b.key === 'tfsa');
  Reg.saveConfig({ year, startingRoom: { tfsa: { amount: A.round2(before.contributed - 7000), asOf: `${year}-01-01` } } });

  const [i] = of('registered_room').filter((x) => x.id.includes('tfsa'));
  assert.ok(i, 'over the line is the one figure here worth interrupting someone for');
  assert.equal(i.severity, 'alert');
  assert.equal(i.currency, 'CAD');
  assert.match(i.title, /^TFSA is over its \d{4} room by C\$7,000$/);
  assert.match(i.detail, /1% of the excess every month/);
  assert.match(i.detail, /C\$70 a month/, 'the penalty is stated as the number it actually is');
  assert.deepEqual(i.link, { page: 'Plan', params: { tab: 'room' } }, 'contribution room lives on Plan');

  // Nothing about a deadline: TFSA room accumulates, and telling anyone to spend
  // it before December 31 would be telling them something false.
  for (const x of of('registered_room')) assert.doesNotMatch(x.detail, /carry into|by December 31/);

  clearRoom();
  assert.equal(of('registered_room').length, 0, 'without a figure from the CRA there is nothing to be over');
});

test('the RRSP keeps its cushion, and its deadline is about the deduction rather than the room', (t) => {
  t.after(() => { clearRoom(); dropTx('t_rrsp'); });
  const rrsp = accountId('Wealthsimple RRSP');
  invTx('t_rrsp', rrsp, `${year}-05-10`, -4000, 'contribution', 'RRSP contribution');
  Reg.saveConfig({ year, startingRoom: { rrsp: { amount: 0, asOf: `${year}-01-01` } } });
  const before = Reg.registeredStatus().buckets.find((b) => b.key === 'rrsp');
  // Five hundred over — inside the C$2,000 the CRA lets go unpenalised.
  Reg.saveConfig({ year, startingRoom: { rrsp: { amount: A.round2(before.contributed - 500), asOf: `${year}-01-01` } } });

  const over = of('registered_room').find((x) => x.id.includes('rrsp'));
  assert.equal(over.severity, 'watch', 'inside the cushion is not an emergency');
  assert.match(over.detail, /permitted cushion|inside the C\$2,000 cushion/);
  assert.doesNotMatch(over.detail, /1% a month on the rest/);

  // With room left and the 60-day deadline in sight, the finding is the date the
  // deduction stops being available — not an expiry, because room carries forward.
  Reg.saveConfig({ year, startingRoom: { rrsp: { amount: A.round2(before.contributed + 5000), asOf: `${year}-01-01` } } });
  const asOf = A.addDays(Reg.rrspDeadline(year + 1), -40);
  const [soon] = of('registered_room', { asOf }).filter((x) => x.id.includes('rrsp'));
  assert.ok(soon, 'forty days out is worth saying');
  assert.match(soon.title, /^40 days to put anything against your \d{4} taxes$/);
  assert.match(soon.detail, /C\$5,000 of RRSP room left/);
  assert.match(soon.detail, /room itself carries forward/, 'room does not expire, and the card must not say it does');
  // ...and it is silent for most of the year.
  assert.equal(of('registered_room', { asOf: `${year}-06-01` }).length, 0);
});

test('the FHSA is the one bucket where room really is lost, and only the part above the carry-forward', (t) => {
  const fhsa = M.createManual({
    name: 'Questrade FHSA', kind: 'investment', subtype: 'fhsa', currency: 'CAD', value: 2000,
  });
  t.after(() => { clearRoom(); dropTx('t_fhsa'); M.deleteManual(fhsa.id); });
  invTx('t_fhsa', fhsa.id, `${year}-02-01`, -2000, 'contribution', 'FHSA contribution');
  Reg.saveConfig({ year, startingRoom: { fhsa: { amount: 16000, asOf: `${year}-01-01` } } });

  const [i] = of('registered_room', { asOf: `${year}-11-20` }).filter((x) => x.id.includes('fhsa'));
  assert.ok(i);
  assert.equal(i.severity, 'watch');
  assert.match(i.title, /^C\$6,000 of FHSA room won't carry into \d{4}$/, 'C$14,000 left, C$8,000 of which carries');
  assert.match(i.detail, /Only one year of unused FHSA room carries forward/);
  assert.match(i.detail, /TFSA room stacks; this does not/);
  // Nothing in the spring: a deadline eleven months out is not a finding.
  assert.equal(of('registered_room', { asOf: `${year}-01-20` }).length, 0);
});

// Phase 2.6: idle cash and cash drag were evergreen — true every week, and the
// cards already say what sits in cash. They are no longer findings.
test('evergreen findings that restate a card are not produced', () => {
  const kinds = new Set(gen().map((i) => i.kind));
  for (const k of ['idle_cash', 'cash_drag', 'savings_rate', 'net_worth', 'pay_cycle', 'subscription_total', 'large_charge', 'refunds', 'budget_setup']) {
    assert.equal(kinds.has(k), false, `${k} is a card, not a finding`);
  }
});

test('the ranked list stays a list, and every new finding is dismissable like the old ones', (t) => {
  const card = M.createManual({ name: 'Store card', kind: 'credit', currency: 'USD', value: 4200, apr: 19.99, minimum_payment: 78 });
  const wallet = M.createManual({ name: 'Cold wallet', kind: 'crypto', currency: 'USD', value: 9000, asOf: daysAgo(90) });
  t.after(() => { I.undismissAll(); M.deleteManual(card.id); M.deleteManual(wallet.id); });

  const all = gen();
  const ids = new Set(all.map((i) => i.id));
  assert.equal(ids.size, all.length, 'ids must stay unique — dismissal and React keys depend on it');
  // Five new cards firing at once would drown the ones that matter.
  assert.ok(all.filter((i) => i.severity === 'alert').length <= 2);

  for (const kind of ['debt_cost', 'stale_valuation', 'debt_no_rate']) {
    const found = all.find((i) => i.kind === kind);
    assert.ok(found, `${kind} should be in the list`);
    assert.ok(SEVERITIES.has(found.severity));
    I.dismissInsight(found.id);
    assert.equal(gen().some((i) => i.id === found.id), false, `${kind} must respect a dismissal`);
    assert.ok(I.generateInsights({ includeDismissed: true }).insights.some((i) => i.id === found.id));
  }
});

const SEVERITIES = new Set(['alert', 'watch', 'good', 'info']);
