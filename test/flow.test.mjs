// Regression tests for the money-flow diagram.
//
// A Sankey is a claim about arithmetic before it is a picture: if the ribbons
// leaving a node don't sum to the node, or the sources don't sum to the sinks,
// the diagram is lying in a way nobody can see. These tests assert that in cents
// against the seeded demo ledger, plus the one fact the whole thing exists to
// surface — a month that spent more than it earned.
//
//   npm test
//
// No network, no Plaid keys, and the real ledger in data/ is never opened.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-flow-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';

const { seedDemo } = await import('../server/demo.js');
const A = await import('../server/analytics.js');
const { moneyFlow } = await import('../server/flow.js');
const db = (await import('../server/db.js')).default;

seedDemo();

process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const cents = (n) => Math.round(n * 100);
const months = (n) => A.lastWholeMonths(n).concat(A.monthOf(A.today()));

// The invariant every consumer of this module is allowed to rely on.
function assertBalanced(f, where) {
  const nodes = new Map(f.nodes.map((n) => [n.id, n]));
  for (const l of f.links) {
    assert.ok(nodes.has(l.source), `${where}: link from unknown node ${l.source}`);
    assert.ok(nodes.has(l.target), `${where}: link to unknown node ${l.target}`);
    assert.ok(l.value > 0, `${where}: a zero-width ribbon is not a flow`);
  }
  const out = new Map();
  const into = new Map();
  for (const l of f.links) {
    out.set(l.source, (out.get(l.source) || 0) + cents(l.value));
    into.set(l.target, (into.get(l.target) || 0) + cents(l.value));
  }
  for (const n of f.nodes) {
    if (n.column < 2) {
      assert.equal(out.get(n.id) || 0, cents(n.value),
        `${where}: ${n.id} sends out something other than its own value`);
    }
    if (n.column > 0) {
      assert.equal(into.get(n.id) || 0, cents(n.value),
        `${where}: ${n.id} receives something other than its own value`);
    }
  }
  const col = (c) => f.nodes.filter((n) => n.column === c).reduce((s, n) => s + cents(n.value), 0);
  assert.equal(col(0), cents(f.total), `${where}: the sources must sum to the total`);
  assert.equal(col(1), cents(f.total), `${where}: the destinations must sum to the total`);
  assert.equal(col(2), cents(f.total), `${where}: the leaves must sum to the total`);
}

test('a month of flow balances at every node and in every column', () => {
  const f = moneyFlow({ currency: 'USD', month: A.shiftMonth(A.monthOf(A.today()), -1) });
  assert.equal(f.available, true);
  assertBalanced(f, 'USD last month');

  // Three columns, in the order the diagram draws them.
  assert.deepEqual([...new Set(f.nodes.map((n) => n.column))].sort(), [0, 1, 2]);
  assert.ok(f.nodes.some((n) => n.id === 'in:salary' && n.tone === 'income'), 'wages should be named as pay');
  assert.ok(f.nodes.some((n) => n.id === 'to:committed'), 'rent and the subscriptions are a commitment');
  assert.ok(f.nodes.some((n) => n.id === 'to:everyday'));
  assert.ok(f.notes.committedMerchants >= 3, 'the demo plants plenty of repeating charges');
  assert.equal(cents(f.notes.committed + f.notes.everyday), cents(f.notes.spend));
});

test('every month the demo has, in both currencies, ties out', () => {
  for (const currency of A.activeCurrencies()) {
    for (const month of months(11)) {
      const f = moneyFlow({ currency, month });
      if (!f.available) {
        assert.ok(f.reason, `${currency} ${month}: refusing to draw needs a reason`);
        continue;
      }
      assertBalanced(f, `${currency} ${month}`);
      // Node ids are React keys and gradient ids on the other side of the wire.
      const ids = new Set(f.nodes.map((n) => n.id));
      assert.equal(ids.size, f.nodes.length, `${currency} ${month}: duplicate node id`);
      assert.ok(f.nodes.every((n) => ['income', 'committed', 'everyday', 'kept', 'shortfall'].includes(n.tone)));
      // No branch may sprout more leaves than a legend can hold.
      for (const branch of ['committed', 'everyday', 'kept']) {
        const leaves = f.nodes.filter((n) => n.column === 2 && n.id.startsWith(`leaf:${branch}:`));
        assert.ok(leaves.length <= 7, `${currency} ${month}: ${branch} has ${leaves.length} leaves`);
      }
    }
  }
});

test('a month that spent more than it earned says where the difference came from', () => {
  const month = A.shiftMonth(A.monthOf(A.today()), -1);
  const acct = db.prepare(`SELECT id FROM accounts WHERE type = 'credit' AND currency = 'USD' LIMIT 1`).get();
  const before = moneyFlow({ currency: 'USD', month });
  // One charge larger than the whole month's income — the shape of a tuition
  // bill or a new roof, and the case where "you kept 34%" would be a fiction.
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, pending)
    VALUES ('t-flow-big', ?, ?, 'Roof replacement', 'Test Roofing', ?, 'USD', 'HOME_IMPROVEMENT', 0)`)
    .run(acct.id, `${month}-14`, before.notes.income + 500);

  const f = moneyFlow({ currency: 'USD', month });
  assertBalanced(f, 'USD shortfall month');
  const savings = f.nodes.find((n) => n.id === 'in:shortfall');
  assert.ok(savings, 'the shortfall must appear as a source, or the diagram cannot balance');
  assert.equal(savings.label, 'From savings');
  assert.equal(savings.tone, 'shortfall');
  assert.equal(cents(savings.value), cents(f.notes.spend - f.notes.income));
  assert.equal(f.notes.fromSavings, true);
  assert.equal(f.notes.kept, 0, 'nothing was kept in a month that overspent');
  assert.equal(f.nodes.some((n) => n.id === 'to:kept'), false, 'and there is no ribbon for it');

  db.prepare(`DELETE FROM transactions WHERE id = 't-flow-big'`).run();
});

// Phase 4 cut "Invested" / "Stayed in cash": contributions were never
// reconciled against the cash balances, so the split could say money sat in
// chequing after it had left. What was kept is one leaf until that exists.
test('what was kept is one leaf, with no claim about where it sat', () => {
  const month = A.shiftMonth(A.monthOf(A.today()), -1);
  const f = moneyFlow({ currency: 'USD', month });
  assertBalanced(f, 'USD kept month');
  const kept = f.nodes.find((n) => n.id === 'to:kept');
  assert.ok(kept, 'the demo keeps money most months');
  const leaves = f.nodes.filter((n) => n.column === 2 && n.tone === 'kept');
  assert.deepEqual(leaves.map((n) => n.id), ['leaf:kept:all']);
  assert.equal(cents(leaves[0].value), cents(kept.value));
  assert.equal(f.nodes.some((n) => /stayed in cash/i.test(n.label)), false);
  for (const k of ['invested', 'inCash', 'contributions', 'investedCapped']) assert.equal(k in f.notes, false, k);
});

test('a category that ends the month in credit never becomes a negative ribbon', () => {
  const month = A.shiftMonth(A.monthOf(A.today()), -1);
  const acct = db.prepare(`SELECT id FROM accounts WHERE type = 'credit' AND currency = 'USD' LIMIT 1`).get();
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category, pending)
    VALUES ('t-flow-credit', ?, ?, 'Refunded flight', 'Test Airline', -400, 'USD', 'MEDICAL', 0)`)
    .run(acct.id, `${month}-06`);

  const f = moneyFlow({ currency: 'USD', month });
  assertBalanced(f, 'USD credited month');
  assert.ok(f.notes.spend > 0, 'a refund inside a normal month does not empty it');
  assert.ok(f.nodes.every((n) => n.value > 0), 'no node may be drawn at or below zero');
  assert.ok(f.notes.credited.some((c) => c.category === 'MEDICAL'), 'the credit is reported, not silently dropped');

  db.prepare(`DELETE FROM transactions WHERE id = 't-flow-credit'`).run();
});

test('a month with nothing in it refuses to draw rather than inventing a shape', () => {
  const f = moneyFlow({ currency: 'USD', month: '2001-04' });
  assert.equal(f.available, false);
  assert.match(f.reason, /nothing recorded/);
  assert.equal(f.nodes, undefined, 'an unavailable flow has no nodes to render');
});
