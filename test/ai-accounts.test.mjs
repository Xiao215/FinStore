// The agent and accounts: telling them apart without ever naming them.
//
// Accounts reach the model only as FinStore's own references (A3), a name in
// the question becomes the reference, and every spending-shaped tool can be
// narrowed to one account. Also here: the newer tools (goals, investment
// returns, contribution room), and how a run survives the bridge misbehaving.
// Same harness as ai.test.mjs: a seeded demo ledger and a fake model on
// localhost that calls FinStore's MCP endpoint the way Claude Code does.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-ai-accounts-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';

const { seedDemo } = await import('../server/demo.js');
const { default: db } = await import('../server/db.js');
const AI = await import('../server/ai.js');
const Tools = await import('../server/ai-tools.js');
const Agent = await import('../server/ai-agent.js');
const { scrubber, outgoing } = await import('../server/ai-redact.js');
const { createGoal } = await import('../server/goals.js');
seedDemo();

const run = (name, args = {}) => Tools.toolByName(name).run(args);
const acct = (name) => db.prepare('SELECT * FROM accounts WHERE name = ?').get(name);
const accountNames = db.prepare('SELECT name, official_name FROM accounts').all()
  .flatMap((a) => [a.name, a.official_name]).filter((s) => s && s.length > 3);
const payroll = db.prepare(`SELECT DISTINCT COALESCE(merchant, name) AS m FROM transactions WHERE category = 'INCOME'`).all().map((r) => r.m);
const noNames = (json, what) => {
  for (const n of [...accountNames, ...payroll]) assert.ok(!json.includes(n), `${what} leaked "${n}"`);
};

// ---------- fake model (cli-bridge) ----------
let reply = () => 'ok';
let requests = 0;
const model = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', async () => {
    if (req.method === 'GET') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"data":[]}'); }
    requests++;
    const out = await reply(JSON.parse(body));
    if (out && typeof out === 'object' && out.status) {
      res.writeHead(out.status, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: out.error }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: out } }] }));
  });
});
model.keepAliveTimeout = 60_000;
await new Promise((r) => model.listen(0, '127.0.0.1', r));
const app = express();
app.use(express.json());
const api = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const API = `http://127.0.0.1:${api.address().port}`;
AI.registerAiRoutes(app, { port: api.address().port });
AI.saveAiConfig({ enabled: true, baseUrl: `http://127.0.0.1:${model.address().port}/v1` });
test.after(() => { model.close(); api.close(); });

const call = (p, opts = {}) => fetch(API + p, {
  method: opts.method || 'GET',
  headers: { 'Content-Type': 'application/json' },
  ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
}).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
const mcp = async (url, method, params, id = 1) => {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) });
  return r.json();
};
const finished = async (id, ms = 5000) => {
  const end = Date.now() + ms;
  for (;;) {
    const r = (await call(`/api/ai/agent/${id}`)).body;
    if (r.status !== 'running') return r;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((res) => setTimeout(res, 20));
  }
};

// ---------- the accounts tool ----------

test('accounts: one row per open account, by reference, with the bank\'s figures and no names', () => {
  const out = run('accounts');
  const open = db.prepare('SELECT COUNT(*) AS n FROM accounts WHERE closed_at IS NULL').get().n;
  assert.equal(out.accounts.length, open);
  noNames(JSON.stringify(out), 'accounts tool');

  const sapphire = acct('Chase Sapphire Preferred');
  const row = out.accounts.find((a) => a.ref === `A${sapphire.id}`);
  assert.equal(row.label, `credit card A${sapphire.id}`);
  assert.equal(row.institution, 'Chase');
  assert.equal(row.owed, sapphire.balance_current, 'a card shows what is owed');
  assert.equal(row.credit_limit, sapphire.credit_limit);
  assert.equal(row.utilization_pct, Math.round((sapphire.balance_current / sapphire.credit_limit) * 10000) / 100);
  assert.ok(!('balance' in row));

  const chequing = out.accounts.find((a) => a.ref === `A${acct('Chase Total Checking').id}`);
  assert.equal(chequing.balance, acct('Chase Total Checking').balance_current);
  assert.match(chequing.last_synced, /^\d{4}-\d{2}-\d{2}$/);

  assert.ok(run('accounts', { kind: 'investment' }).accounts.every((a) => a.type === 'investment'));
  assert.match(run('accounts', { kind: 'bonds' }).error, /kind/);
});

test('accounts: one investment account shows its own holdings; closed accounts only when asked', () => {
  const tfsa = acct('Wealthsimple TFSA');
  const out = run('accounts', { accounts: [`A${tfsa.id}`] });
  assert.equal(out.accounts.length, 1);
  assert.ok(out.holdings.length > 0 && out.holdings.every((h) => h.value != null && h.currency));
  const held = db.prepare('SELECT ROUND(SUM(value), 2) AS v FROM holdings WHERE account_id = ?').get(tfsa.id).v;
  assert.equal(Math.round(out.holdings.reduce((s, h) => s + h.value, 0) * 100) / 100, held);

  db.prepare(`UPDATE accounts SET closed_at = '2026-01-15' WHERE id = ?`).run(acct('Wealthsimple Personal').id);
  try {
    assert.ok(!run('accounts').accounts.some((a) => a.closed_on));
    assert.equal(run('accounts', { include_closed: true }).accounts.filter((a) => a.closed_on).length, 1);
  } finally {
    db.prepare(`UPDATE accounts SET closed_at = NULL WHERE id = ?`).run(acct('Wealthsimple Personal').id);
  }
});

// ---------- narrowing to accounts ----------

test('spending, compare and income narrow to an account, and match the ledger exactly', () => {
  const card = acct('Chase Sapphire Preferred');
  const out = run('spending', { from: '2026-01-01', to: '2026-06-30', accounts: [`A${card.id}`] });
  const expected = db.prepare(`
    SELECT ROUND(SUM(amount), 2) AS t, COUNT(*) AS n FROM transactions
    WHERE pending = 0 AND excluded = 0 AND (kind IN ('spend', 'refund') OR kind IS NULL)
      AND account_id = ? AND date BETWEEN '2026-01-01' AND '2026-06-30'`).get(card.id);
  assert.equal(out.total, expected.t);
  assert.equal(out.transactions, expected.n);
  assert.deepEqual(out.accounts, [`A${card.id}`]);
  assert.equal(out.currency, 'USD', 'the account\'s own currency');
  assert.equal(out.other_currencies_not_added, undefined, 'one account is one currency');

  // The label as the scrubber writes it works as well as the bare reference.
  assert.equal(run('spending', { from: '2026-01-01', to: '2026-06-30', accounts: [`credit card A${card.id}`] }).total, expected.t);

  // A CAD card: its currency comes with it, no need to name it.
  const visa = acct('RBC ION+ Visa');
  assert.equal(run('spending', { from: '2026-01-01', accounts: [`A${visa.id}`] }).currency, 'CAD');
  assert.match(run('spending', { from: '2026-01-01', accounts: [`A${visa.id}`, `A${card.id}`] }).error, /different currencies/);

  const byAccount = run('spending', { from: '2026-01-01', group_by: 'account' });
  assert.ok(byAccount.groups.some((g) => g.key === `credit card A${card.id}`));
  assert.equal(Math.round(byAccount.groups.reduce((s, g) => s + g.total, 0) * 100) / 100, byAccount.total);

  const cmp = run('compare_periods', { first: { from: '2026-07-01', to: '2026-07-31' }, second: { from: '2026-08-01', to: '2026-08-31' }, accounts: [`A${card.id}`] });
  assert.deepEqual(cmp.accounts, [`A${card.id}`]);
  assert.equal(cmp.change, Math.round((cmp.second.total - cmp.first.total) * 100) / 100);

  const chequing = acct('Chase Total Checking');
  const inc = run('income', { from: '2026-01-01', accounts: [`A${chequing.id}`] });
  assert.ok(inc.total > 0);
  assert.equal(run('income', { from: '2026-01-01', accounts: [`A${card.id}`] }).total, 0, 'no pay lands on the card');
});

test('list_transactions "all": money in and out of an account, said by kind, never by employer', () => {
  const chequing = acct('Chase Total Checking');
  const out = run('list_transactions', { from: '2025-10-01', include: 'all', accounts: [`A${chequing.id}`], limit: 20 });
  assert.ok(out.transactions.length > 0);
  noNames(JSON.stringify(out), 'list_transactions all');
  assert.ok(out.transactions.every((t) => ['in', 'out'].includes(t.direction) && t.amount >= 0));
  assert.ok(out.transactions.every((t) => t.in_account === `chequing account A${chequing.id}`));
  const pay = run('list_transactions', { from: '2025-10-01', include: 'all', accounts: [`A${chequing.id}`], sort: 'largest' })
    .transactions.find((t) => t.kind === 'income' || t.category === 'INCOME');
  assert.ok(pay, 'a paycheque is listed');
  assert.match(pay.what, /^Income: /);
  // A transfer names the account on the other side, by reference.
  const moves = run('list_transactions', { from: '2025-10-01', include: 'all', accounts: [`A${chequing.id}`], limit: 20, sort: 'largest' });
  for (const t of moves.transactions.filter((x) => x.other_side)) assert.match(t.other_side, /A\d+$/);
  // The default is unchanged: spending only, four fields.
  const spend = run('list_transactions', { from: '2026-01-01', accounts: [`A${chequing.id}`] });
  assert.deepEqual(Object.keys(spend.transactions[0]).sort(), ['amount', 'category', 'date', 'merchant']);
});

test('net_worth_history follows one account\'s balance', () => {
  const savings = acct('Chase Savings');
  const out = run('net_worth_history', { account: `A${savings.id}` });
  assert.equal(out.account_ref, `A${savings.id}`);
  assert.equal(out.measure, `savings account A${savings.id}`);
  assert.equal(out.end.value, savings.balance_current);
  const card = run('net_worth_history', { account: `A${acct('Chase Sapphire Preferred').id}` });
  assert.equal(card.values_are, 'amount owed');
});

// ---------- the scrubber hands the agent the same reference ----------

test('a name, a nickname or the last four digits in the question become the account\'s reference', () => {
  const sapphire = acct('Chase Sapphire Preferred');
  const savings = acct('Chase Savings');
  db.prepare(`UPDATE accounts SET alias = 'Rainy day fund' WHERE id = ?`).run(savings.id);
  db.prepare(`UPDATE accounts SET alias = 'Bills' WHERE id = ?`).run(acct('Chase Total Checking').id);
  try {
    const scrub = scrubber();
    assert.equal(scrub('How much is on my Chase Sapphire Preferred?'), `How much is on my credit card A${sapphire.id}?`);
    assert.equal(scrub('What did I move into my rainy day fund?'), `What did I move into my savings account A${savings.id}?`);
    assert.equal(scrub('What did my card ending in 7712 cost me?'), `What did my card A${sapphire.id} cost me?`);
    assert.equal(scrub('Do my Bills run high?'), 'Do my Bills run high?', 'a one-word nickname is too often an ordinary word');
    assert.doesNotMatch(scrub('card ••7712'), /7712/);
  } finally {
    db.prepare('UPDATE accounts SET alias = NULL WHERE id IN (?, ?)').run(savings.id, acct('Chase Total Checking').id);
  }
});

test('a name two accounts share points at neither', () => {
  const item = db.prepare('SELECT id FROM items ORDER BY id LIMIT 1').get().id;
  const add = (pid, subtype) => db.prepare(`INSERT INTO accounts (item_id, plaid_account_id, name, type, subtype, currency, balance_current)
    VALUES (?, ?, 'Everyday Account', 'depository', ?, 'USD', 1)`).run(item, pid, subtype).lastInsertRowid;
  const a = add('dup_1', 'checking');
  const b = add('dup_2', 'checking');
  try {
    assert.equal(scrubber()('Is my Everyday Account low?'), 'Is my chequing account low?');
  } finally {
    db.prepare('DELETE FROM accounts WHERE id IN (?, ?)').run(a, b);
  }
});

test('the agent\'s instructions list accounts by reference, kind and bank — no names, no balances', () => {
  const sys = outgoing(Agent.agentMessages({ question: 'q' }))[0].content;
  const sapphire = acct('Chase Sapphire Preferred');
  assert.match(sys, new RegExp(`"A${sapphire.id}: credit card, Chase, USD"`));
  assert.match(sys, /use the accounts tool/);
  noNames(sys, 'system prompt');
  assert.ok(!sys.includes(String(sapphire.balance_current)));
});

// ---------- the newer tools ----------

test('goals, investment returns and contribution room answer from FinStore\'s own figures', () => {
  assert.deepEqual(run('goals').goals, []);
  createGoal({ name: 'Six months of rent', kind: 'cash', target: 30000, currency: 'USD' });
  const goals = run('goals').goals;
  assert.equal(goals.length, 1);
  assert.equal(goals[0].name, 'Six months of rent');
  const cash = db.prepare(`SELECT ROUND(SUM(balance_current), 2) AS c FROM accounts WHERE type = 'depository' AND currency = 'USD'`).get().c;
  assert.equal(goals[0].current, cash);
  assert.equal(goals[0].remaining, Math.round((30000 - cash) * 100) / 100);

  const perf = run('investment_performance', { period: 'ytd' });
  assert.equal(perf.currency, 'USD');
  assert.equal(Math.round(Math.abs(perf.end_value - perf.start_value - perf.net_contributions - perf.market_gain) * 100) / 100, 0,
    'start + money in + market = end');
  assert.ok(perf.by_account.every((r) => /A\d+$/.test(r.label)));
  noNames(JSON.stringify(perf), 'investment_performance');
  const tfsa = acct('Wealthsimple TFSA');
  const one = run('investment_performance', { period: '1y', accounts: [`A${tfsa.id}`] });
  assert.equal(one.currency, 'CAD');
  assert.equal(one.by_account.length, 1);

  const room = run('contribution_room');
  assert.ok(room.plans.some((p) => p.plan === 'TFSA'));
  // Its caveats quote account names, as insight text does; like every tool
  // result, it leaves only through the scrubber (ai-agent.js callTool).
  noNames(JSON.stringify(scrubber().value(room)), 'contribution_room');
});

// ---------- over MCP, and against the bridge ----------

test('mcp: a refused argument comes back flagged as an error and is not counted as data', async () => {
  let finish;
  const r = Agent.startRun({ question: 'q', model: 'm', baseUrl: API, complete: () => new Promise((res) => { finish = res; }) });
  const url = `${API}/api/ai/mcp/${r.token}`;
  const bad = await mcp(url, 'tools/call', { name: 'spending', arguments: { from: '2026-01-01', category: 'GROCERIES_PLS' } });
  assert.equal(bad.result.isError, true);
  assert.match(JSON.parse(bad.result.content[0].text).error, /Unknown spending category/);
  const good = await mcp(url, 'tools/call', { name: 'accounts', arguments: {} });
  assert.equal(good.result.isError, undefined);
  assert.deepEqual(Agent.publicRun(r.id).steps.map((s) => s.ok), [false, true]);
  finish('done');
  const done = await finished(r.id);
  assert.equal(done.verified, true);
});

test('ask: the bridge running out of steps says so plainly', async () => {
  reply = () => ({ status: 422, error: { message: 'Ran out of steps (max_turns 16) before finishing', type: 'max_turns_exceeded' } });
  const start = await call('/api/ai/agent', { method: 'POST', body: { question: 'Everything, every month, every account?' } });
  const out = await finished(start.body.id);
  assert.equal(out.status, 'error');
  assert.match(out.error, /ran out of steps/i);
});

test('ask: a bridge failure before any tool ran is tried once more; after a tool call it is not', async () => {
  requests = 0;
  let n = 0;
  reply = async (body) => {
    n++;
    if (n === 1) return { status: 502, error: { message: 'The claude CLI exited without a result', type: 'server_error' } };
    await mcp(body.mcp_servers[0].url, 'tools/call', { name: 'balances', arguments: {} });
    return 'Net worth is **$1**.';
  };
  let out = await finished((await call('/api/ai/agent', { method: 'POST', body: { question: 'net worth?' } })).body.id);
  assert.equal(out.status, 'done', out.error);
  assert.equal(out.attempts, 2);
  assert.equal(requests, 2);

  requests = 0;
  reply = async (body) => {
    await mcp(body.mcp_servers[0].url, 'tools/call', { name: 'balances', arguments: {} });
    return { status: 502, error: { message: 'The claude CLI exited without a result', type: 'server_error' } };
  };
  out = await finished((await call('/api/ai/agent', { method: 'POST', body: { question: 'net worth?' } })).body.id);
  assert.equal(out.status, 'error');
  assert.equal(requests, 1, 'a run that already used tools is not repeated');
});

test('ask: a signed-out bridge keeps its 503, so the panel can say what to do', async () => {
  reply = () => ({ status: 503, error: { message: 'Not logged in — run `claude` then /login on the host', type: 'authentication_error' } });
  const out = await finished((await call('/api/ai/agent', { method: 'POST', body: { question: 'net worth?' } })).body.id);
  assert.equal(out.status, 'error');
  assert.match(out.error, /\/login/);
  const t = await call('/api/ai/test', { method: 'POST' });
  assert.equal(t.status, 503);
});
