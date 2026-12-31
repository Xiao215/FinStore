// The app-shell endpoints behind the five-page layout: the setup checklist on
// Home and snoozing a finding. Same setup as the other suites — a freshly seeded
// demo database in a temp directory, no network, no Plaid keys.
//
//   npm test

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-shell-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';

const { seedDemo } = await import('../server/demo.js');
const C = await import('../server/checklist.js');
const I = await import('../server/insights.js');
const A = await import('../server/analytics.js');
const db = (await import('../server/db.js')).default;

seedDemo();

process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

test('the checklist reads completion from the data, not from a tick', () => {
  const before = C.checklist().items.find((i) => i.key === 'budgets');
  assert.equal(before.done, db.prepare('SELECT COUNT(*) AS n FROM budgets').get().n > 0);

  const cur = A.primaryCurrency();
  db.prepare('INSERT INTO budgets (category, currency, amount) VALUES (?, ?, ?)').run('FOOD_AND_DRINK', cur, 400);
  try {
    assert.equal(C.checklist().items.find((i) => i.key === 'budgets').done, true);
  } finally {
    db.prepare('DELETE FROM budgets WHERE category = ? AND currency = ? AND amount = 400').run('FOOD_AND_DRINK', cur);
  }
});

test('a debt with a balance and no rate is an item that cannot be skipped', () => {
  const card = db.prepare(`SELECT id, apr FROM accounts WHERE type = 'credit' AND balance_current > 0 LIMIT 1`).get();
  assert.ok(card, 'the demo has a card carrying a balance');
  db.prepare('UPDATE accounts SET apr = NULL WHERE id = ?').run(card.id);
  try {
    const apr = C.checklist().items.find((i) => i.key === 'apr');
    assert.equal(apr.done, false);
    assert.equal(apr.skippable, false);
    assert.deepEqual(apr.action, { page: 'Wealth', params: { tab: 'debt' } });
  } finally {
    db.prepare('UPDATE accounts SET apr = ? WHERE id = ?').run(card.apr, card.id);
  }
});

test('skipping an item takes it out of the remaining count and back again', () => {
  const start = C.checklist();
  const target = start.items.find((i) => i.skippable && !i.done);
  assert.ok(target, 'the demo leaves at least one optional item open');
  C.skipChecklistItem(target.key, true);
  const after = C.checklist();
  assert.equal(after.remaining, start.remaining - 1);
  assert.equal(after.items.find((i) => i.key === target.key).skipped, true);
  C.skipChecklistItem(target.key, false);
  assert.equal(C.checklist().remaining, start.remaining);
});

test('a snoozed finding is gone until the date, then comes back', () => {
  const asOf = A.today();
  const first = I.generateInsights({ asOf }).insights[0];
  assert.ok(first, 'the demo produces findings');
  I.snoozeInsight(first.id, 7, asOf);
  try {
    const now = I.generateInsights({ asOf });
    assert.ok(!now.insights.some((i) => i.id === first.id));
    assert.equal(now.counts.snoozed, 1);
    const later = I.generateInsights({ asOf: A.addDays(asOf, 8) });
    // Findings are recomputed for the later date, so the same id only returns
    // if it's still true then; what must not happen is the snooze still hiding it.
    assert.equal(later.counts.snoozed, 0);
  } finally {
    I.undismissAll();
  }
});

test('snooze refuses a nonsense length with a 400', () => {
  assert.throws(() => I.snoozeInsight('x', 0), (e) => e.status === 400);
  assert.throws(() => I.snoozeInsight('x', 'soon'), (e) => e.status === 400);
});

test('rent paid on the 1st does not project into a ten-times month on the 3rd', async () => {
  const B = await import('../server/budgets.js');
  const cur = A.primaryCurrency();
  const month = A.shiftMonth(A.monthOf(A.today()), -1);
  const asOf = `${month}-03`;
  const st = B.budgetStatus({ month, currency: cur, asOf });
  const rent = st.categories.find((c) => c.category === 'RENT_AND_UTILITIES');
  assert.ok(rent && rent.spent > 0, 'the demo pays rent in the month');
  const usual = rent.medianMonth ?? rent.spent;
  // The old burn-rate projection was spent ÷ (3/days-in-month) — about ten
  // times a normal month. Spent + "what usually comes after the 3rd" stays near
  // a normal month.
  assert.ok(rent.projected < usual * 2.5, `projected ${rent.projected} vs a usual month of ${usual}`);
  assert.ok(rent.projected >= rent.spent, 'never less than what is already spent');
});
