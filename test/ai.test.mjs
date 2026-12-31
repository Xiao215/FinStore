// The AI layer: what it sends, what it refuses to send, and what it does with
// the answers.
//
// Runs against a freshly seeded demo database and a fake OpenAI-compatible
// server on localhost that records every request, so the tests can read exactly
// what would have left the machine. For Ask, the fake behaves like an agent:
// it calls FinStore's MCP tool server over HTTP before answering, the way
// Claude Code does. No network, no model, no limits used.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-ai-test-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';

const { seedDemo } = await import('../server/demo.js');
const { default: db } = await import('../server/db.js');
const AI = await import('../server/ai.js');
const { today } = await import('../server/analytics.js');
const Tools = await import('../server/ai-tools.js');
const Agent = await import('../server/ai-agent.js');
const { safeMerchant } = await import('../server/ai-redact.js');
seedDemo();

// ---------- fake model ----------
const requests = [];
let reply = () => 'ok';
const model = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', async () => {
    // FinStore's reachability probe (GET /models) before Ask: any answer will do.
    if (req.method === 'GET') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"data":[]}'); }
    const json = JSON.parse(body);
    requests.push({ ...json, auth: req.headers.authorization });
    let content;
    try { content = await reply(json, req, res); } catch (e) { content = e; }
    if (res.destroyed) return;
    if (content instanceof Error) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: content.message } }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: typeof content === 'string' ? content : JSON.stringify(content) } }] }));
  });
});
// The fake model and FinStore's client share this process. On a slow machine
// (the Pi builds and tests every deploy) a long test blocks the event loop past
// the server's 5 s keep-alive, and the next POST lands on a socket it already
// closed (ECONNRESET). In production cli-bridge is another process.
model.keepAliveTimeout = 60_000;
await new Promise((r) => model.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${model.address().port}/v1`;

// ---------- FinStore's own API, for the routes and the MCP endpoint ----------
const app = express();
app.use(express.json());
const api = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const API = `http://127.0.0.1:${api.address().port}`;
AI.registerAiRoutes(app, { port: api.address().port });
test.after(() => { model.close(); api.close(); });

const call = (p, opts = {}) => fetch(API + p, {
  method: opts.method || 'GET',
  headers: { 'Content-Type': 'application/json' },
  ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
}).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

const sent = (r) => JSON.stringify(r.messages);
const accountNames = db.prepare('SELECT name, official_name, mask FROM accounts').all()
  .flatMap((a) => [a.name, a.official_name, a.mask]).filter((s) => s && s.length > 3);
const payroll = db.prepare(`SELECT DISTINCT COALESCE(merchant, name) AS m FROM transactions WHERE category = 'INCOME'`).all().map((r) => r.m);
const assertNoLeaks = (text, what) => {
  for (const name of [...accountNames, ...payroll]) assert.ok(!text.includes(name), `${what} leaked "${name}"`);
  assert.doesNotMatch(text, /demo_tx_|access-|plaid_account/i, `${what} leaked an id`);
};

// An agent that does what Claude Code does: initialize, list tools, call some.
async function mcp(url, method, params, id = 1) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}
const toolResult = (r) => JSON.parse(r.body.result.content[0].text);
const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
};

// ---------- config ----------

test('off by default: nothing is sent until AI is switched on', async () => {
  assert.equal(AI.aiConfig().enabled, false);
  const r = await call('/api/ai/agent', { method: 'POST', body: { question: 'how much on food?' } });
  assert.equal(r.status, 403);
  assert.equal(requests.length, 0);
});

test('config: Sonnet 5.5 by default, Opus 5.5 for depth, never Haiku; key never returned', () => {
  assert.throws(() => AI.saveAiConfig({ baseUrl: 'ftp://nope' }), /http/);
  const cfg = AI.saveAiConfig({ enabled: true, baseUrl: `${BASE}/`, apiKey: 'secret-key' });
  assert.equal(cfg.baseUrl, BASE); // trailing slash trimmed
  assert.equal(cfg.model, 'claude-sonnet-5-5');
  assert.equal(cfg.askModel, 'claude-sonnet-5-5');
  assert.equal(cfg.deepModel, 'claude-opus-5-5');
  assert.equal(cfg.hasKey, true);
  assert.ok(!JSON.stringify(cfg).includes('secret-key'));
  assert.equal(AI.saveAiConfig({ model: 'haiku' }).model, 'claude-sonnet-5-5'); // an old setting is upgraded
  assert.equal(AI.saveAiConfig({ askModel: 'claude-opus-5-5' }).askModel, 'claude-opus-5-5');
  AI.saveAiConfig({ model: 'claude-sonnet-5-5', askModel: 'claude-sonnet-5-5' });
  assert.deepEqual(AI.saveAiConfig({ acknowledge: 'ask' }).acknowledged, ['ask']);
  assert.deepEqual(AI.saveAiConfig({ acknowledge: 'bogus' }).acknowledged, ['ask']);
  assert.deepEqual(AI.saveAiConfig({ resetAcknowledged: true }).acknowledged, []);
});

// ---------- tools ----------

test('tools: every tool runs on the demo ledger and leaks no account, employer or id', () => {
  const args = {
    find_merchants: { query: 'uber' },
    spending: { from: '2025-10-01', group_by: 'merchant' },
    compare_periods: { first: { from: '2026-07-01', to: '2026-07-31' }, second: { from: '2026-08-01', to: '2026-08-31' }, group_by: 'category' },
    list_transactions: { from: '2026-01-01', sort: 'largest' },
    income: { from: '2025-10-01', group_by: 'kind' },
    balances: {}, net_worth_history: { from: '2026-01-01' }, recurring: {}, budgets: {},
    cash_forecast: {}, insights: {}, portfolio: {},
    accounts: {}, investment_performance: { period: 'all' }, goals: {}, contribution_room: {},
    savings_rate: { from: '2026-01-01' },
  };
  assert.deepEqual(Tools.TOOLS.map((t) => t.name).sort(), Object.keys(args).sort());
  for (const t of Tools.TOOLS) {
    const out = t.run(args[t.name]);
    const json = JSON.stringify(out);
    assert.ok(json.length > 20, `${t.name} returned almost nothing: ${json}`);
    assert.ok(!('error' in out), `${t.name}: ${out.error}`);
    for (const name of payroll) assert.ok(!json.includes(name), `${t.name} leaked employer "${name}"`);
    assert.doesNotMatch(json, /demo_tx_|"account_?(id|name)?"\s*:/i, `${t.name} leaked an id or account field`);
    assert.equal(typeof t.describe(args[t.name]), 'string');
  }
});

test('tools: spending totals match the ledger exactly, and groups carry codes the agent can reuse', () => {
  const sp = Tools.toolByName('spending');
  const out = sp.run({ from: '2026-01-01', to: '2026-06-30', category: 'FOOD_AND_DRINK', group_by: 'month' });
  const expected = db.prepare(`
    SELECT ROUND(SUM(amount), 2) AS t, COUNT(*) AS n FROM transactions
    WHERE pending = 0 AND category = 'FOOD_AND_DRINK' AND currency = 'USD' AND date BETWEEN '2026-01-01' AND '2026-06-30'`).get();
  assert.equal(out.total, expected.t);
  assert.equal(out.transactions, expected.n);
  assert.deepEqual(out.groups.map((g) => g.key), ['2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06']);
  const byCat = sp.run({ from: '2026-01-01', group_by: 'category' });
  assert.ok(byCat.groups.some((g) => g.key === 'FOOD_AND_DRINK'), 'category groups are codes');
  const wd = sp.run({ from: '2025-10-01', group_by: 'weekday' });
  assert.ok(wd.groups.length <= 7 && wd.groups.every((g) => /day$/.test(g.key)));
});

test('tools: a wrong argument is refused with what is accepted, never silently dropped', () => {
  const sp = Tools.toolByName('spending');
  // A category, currency, account or date that doesn't exist would answer a
  // different question ("groceries" becoming "everything"), so each is an error.
  assert.match(sp.run({ from: '2026-01-01', category: "FOOD'; DROP TABLE x" }).error, /Unknown spending category/);
  assert.match(sp.run({ from: '2026-01-01', currency: 'XYZ' }).error, /No accounts are in "XYZ".*USD/);
  assert.match(sp.run({ from: 'yesterday' }).error, /YYYY-MM-DD/);
  assert.match(sp.run({ from: '2026-02-30' }).error, /YYYY-MM-DD/, 'not a calendar date');
  assert.match(sp.run({ from: '2026-06-01', to: '2026-01-01' }).error, /ends .* before it starts/);
  assert.match(sp.run({ from: '2026-01-01', accounts: ['A99999'] }).error, /Unknown account "A99999"/);
  assert.match(Tools.toolByName('investment_performance').run({ period: '5y' }).error, /period/);
  assert.match(Tools.toolByName('budgets').run({ month: 'May' }).error, /YYYY-MM/);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'transactions'`).get().n, 1);

  // Left out, each falls back to something sensible and the result says so.
  const out = sp.run({ merchants: 'x', category: 'food & drink', currency: 'usd' });
  assert.equal(out.currency, 'USD');
  assert.match(out.from, /^\d{4}-\d{2}-01$/);
  assert.ok(out.to >= out.from);
  assert.equal(out.category, 'FOOD_AND_DRINK', 'a label or a lower-case code is the category');
  assert.equal(out.merchants, undefined); // one character: ignored
  // Arguments that aren't an object at all are no arguments.
  assert.equal(Tools.toolByName('balances').run(null).currencies.length > 0, true);
});

test('tools: find_merchants resolves messy names and hides people', () => {
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, amount, currency, category) VALUES
    ('t_p2p_find', 1, date('now'), 'Zelle payment to Uberto Rossi', 40, 'USD', 'TRANSFER_OUT')`).run();
  const out = Tools.toolByName('find_merchants').run({ query: 'uber' });
  assert.ok(out.merchants.length > 0);
  assert.ok(out.merchants.every((m) => /uber/i.test(m.merchant) && m.charges > 0 && m.usual_category));
  assert.equal(out.person_to_person_payments_matched, 1);
  assert.ok(!JSON.stringify(out).includes('Rossi'));
});

test('tools: list_transactions is capped and carries only date, merchant, amount, category', () => {
  const out = Tools.toolByName('list_transactions').run({ from: '2025-01-01', limit: 500 });
  assert.equal(out.shown, 20);
  assert.ok(out.matching > 20);
  assert.deepEqual(Object.keys(out.transactions[0]).sort(), ['amount', 'category', 'date', 'merchant']);
});

test('tools: compare_periods does the subtraction itself', () => {
  const out = Tools.toolByName('compare_periods').run({ first: { from: '2026-07-01', to: '2026-07-31' }, second: { from: '2026-08-01', to: '2026-08-31' }, group_by: 'category' });
  assert.equal(out.change, Math.round((out.second.total - out.first.total) * 100) / 100);
  for (const g of out.groups) assert.equal(g.change, Math.round((g.second - g.first) * 100) / 100);
});

test('person-to-person payments are anonymised', () => {
  assert.equal(safeMerchant('Zelle payment from Jane Doe'), 'Person-to-person payment');
  assert.equal(safeMerchant('INTERAC e-Transfer to J SMITH'), 'Person-to-person payment');
  assert.equal(safeMerchant('Sweetgreen'), 'Sweetgreen');
});

// ---------- the MCP tool server ----------

test('mcp: an address only works while its run is alive', async () => {
  const r = await mcp(`${API}/api/ai/mcp/not-a-token`, 'tools/list', {});
  assert.equal(r.status, 404);
});

test('mcp: protocol basics, scrubbed results, and a hard cap on tool calls', async () => {
  let finish;
  const run = Agent.startRun({ question: 'q', model: 'm', baseUrl: API, complete: () => new Promise((r) => { finish = r; }) });
  const url = `${API}/api/ai/mcp/${run.token}`;

  const init = await mcp(url, 'initialize', { protocolVersion: '2025-11-25', capabilities: {} });
  assert.equal(init.body.result.serverInfo.name, 'finstore');
  assert.equal(init.body.result.protocolVersion, '2025-11-25');
  const note = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
  assert.equal(note.status, 202);
  assert.equal((await fetch(url)).status, 405);

  const list = await mcp(url, 'tools/list', {});
  assert.equal(list.body.result.tools.length, Tools.TOOLS.length);
  assert.ok(list.body.result.tools.every((t) => t.inputSchema.type === 'object' && t.annotations.readOnlyHint));
  assert.equal((await mcp(url, 'resources/list', {})).body.error.code, -32601);

  // Insight text names accounts; the tool server must not pass them on.
  const insights = await mcp(url, 'tools/call', { name: 'insights', arguments: {} });
  assertNoLeaks(insights.body.result.content[0].text, 'insights tool');

  const unknown = await mcp(url, 'tools/call', { name: 'drop_tables', arguments: {} });
  assert.equal(unknown.body.result.isError, true);

  for (let i = 1; i < Agent.MAX_TOOL_CALLS; i++) await mcp(url, 'tools/call', { name: 'balances', arguments: {} });
  const over = await mcp(url, 'tools/call', { name: 'balances', arguments: {} });
  assert.equal(over.body.result.isError, true);
  assert.match(over.body.result.content[0].text, /Tool limit reached/);
  assert.equal(Agent.publicRun(run.id).steps.length, Agent.MAX_TOOL_CALLS);

  finish('done');
  await until(() => Agent.publicRun(run.id).status === 'done');
  assert.equal((await mcp(url, 'tools/list', {})).status, 404, 'the address dies with the run');
});

// ---------- Ask, end to end ----------

test('ask: dry run previews the agent\'s instructions and question; nothing is sent', async () => {
  const before = requests.length;
  const r = await call('/api/ai/agent', { method: 'POST', body: { question: 'How much on food since July?', dryRun: true } });
  assert.equal(requests.length, before);
  const { preview } = r.body;
  assert.equal(preview.model, 'claude-sonnet-5-5');
  assert.match(preview.messages[0].content, /Every number in your answer must come from a tool result/);
  assert.match(preview.messages[0].content, /"main_currency":"USD"/);
  assert.equal(preview.messages.at(-1).content, 'How much on food since July?');
});

test('ask: the agent calls FinStore\'s tools over MCP, the panel sees each step, the log ties it together', async () => {
  requests.length = 0;
  reply = async (body) => {
    const url = body.mcp_servers?.[0]?.url;
    await mcp(url, 'initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    const found = toolResult(await mcp(url, 'tools/call', { name: 'find_merchants', arguments: { query: 'sweetgreen' } }, 2));
    const spent = toolResult(await mcp(url, 'tools/call', {
      name: 'spending', arguments: { from: '2026-07-01', merchants: [found.merchants[0].merchant], group_by: 'month' },
    }, 3));
    return `You spent **$${spent.total}** at ${found.merchants[0].merchant} since July.`;
  };

  const start = await call('/api/ai/agent', { method: 'POST', body: { question: 'How much at Sweetgreen since July?' } });
  assert.equal(start.status, 200);
  const run = await until(async () => { const r = (await call(`/api/ai/agent/${start.body.id}`)).body; return r.status !== 'running' && r; });
  assert.equal(run.status, 'done', run.error);

  const expected = db.prepare(`SELECT ROUND(SUM(amount), 2) AS t FROM transactions WHERE pending = 0 AND merchant = 'Sweetgreen' AND currency = 'USD' AND date >= '2026-07-01'`).get().t;
  assert.equal(run.answer, `You spent **$${expected}** at Sweetgreen since July.`);
  assert.deepEqual(run.steps.map((s) => s.tool), ['find_merchants', 'spending']);
  assert.match(run.steps[1].label, /Spending · “Sweetgreen” · 2026-07-01 → .* · by month/);

  const req = requests[0];
  assert.equal(req.model, 'claude-sonnet-5-5');
  assert.equal(req.max_turns, Agent.MAX_TOOL_CALLS + 4);
  assert.match(req.mcp_servers[0].url, /^http:\/\/127\.0\.0\.1:\d+\/api\/ai\/mcp\/[0-9a-f]{48}$/);
  assert.equal(req.auth, 'Bearer secret-key');
  assertNoLeaks(sent(req), 'agent request');

  const log = AI.aiLog({ limit: 10 }).filter((l) => l.run_id === run.id);
  assert.deepEqual(log.map((l) => l.feature).sort(), ['ask', 'ask:tool', 'ask:tool']);
  assert.ok(log.every((l) => l.ok === 1));
});

test('ask: the answer comes with the pages its lookups can be seen on', async () => {
  reply = async (body) => {
    const url = body.mcp_servers[0].url;
    await mcp(url, 'tools/call', { name: 'list_transactions', arguments: { from: '2026-08-01', to: '2026-10-31', merchants: ['Starbucks'] } }, 2);
    await mcp(url, 'tools/call', { name: 'net_worth_history', arguments: { from: '2026-01-01' } }, 3);
    // Paging through the same list: the narrower range adds no link.
    await mcp(url, 'tools/call', { name: 'list_transactions', arguments: { from: '2026-08-01', to: '2026-09-15', merchants: ['Starbucks'] } }, 5);
    // A refused call points nowhere.
    await mcp(url, 'tools/call', { name: 'spending', arguments: { from: 'last week' } }, 4);
    return 'You bought **22** coffees; the full list is linked below.';
  };
  const start = await call('/api/ai/agent', { method: 'POST', body: { question: 'My coffee purchases since August?' } });
  const run = await until(async () => { const r = (await call(`/api/ai/agent/${start.body.id}`)).body; return r.status !== 'running' && r; });
  assert.equal(run.status, 'done', run.error);
  assert.equal(run.answer, 'You bought **22** coffees; the full list is linked below.');
  // Most specific first: every matching row in Transactions, then the chart.
  assert.deepEqual(run.links, [
    { page: 'Transactions', params: { from: '2026-08-01', to: '2026-10-31', currency: 'USD', q: 'Starbucks' }, label: 'Starbucks · USD · Aug 1 – Oct 31, 2026' },
    { page: 'Wealth', params: { tab: 'networth' }, label: 'Net worth' },
  ]);
  // Links never reach the model: the steps it's shown carry none.
  assert.ok(run.steps.every((st) => !('link' in st)));
});

test('ask: links follow the arguments the agent used, and a filter the page cannot show gets no link', () => {
  const l = (name, a) => Tools.linkFor(name, a);
  const food = l('spending', { from: '2026-10-01', category: 'FOOD_AND_DRINK', accounts: ['A3'] });
  assert.equal(food.page, 'Transactions');
  assert.deepEqual(food.params, { from: '2026-10-01', to: food.params.to, currency: 'USD', category: 'FOOD_AND_DRINK', account_id: 3 });
  assert.deepEqual(l('spending', { from: '2026-10-01' }), { page: 'Month', label: 'Month' });
  assert.equal(l('list_transactions', { from: '2026-10-01', merchants: ['Uber', 'Lyft'] }), null); // one search term only
  assert.equal(l('list_transactions', { from: 'yesterday' }), null); // a refused argument: nowhere to go
  assert.deepEqual(l('net_worth_history', { account: 'A2' }).params, { tab: 'networth', account: 2 });
  assert.deepEqual(l('contribution_room', {}).params, { tab: 'room' });
  assert.equal(l('find_merchants', { query: 'uber' }), null);
  assert.equal(Tools.rangeLabel('2025-11-17', '2026-11-16'), 'Nov 17, 2025 – Nov 16, 2026');
  assert.equal(l('nope', {}), null);
  assert.equal(l('__proto__', {}), null);
});

test('ask: an email address the person didn\'t type never fills a draft', () => {
  const w = Agent.withoutContacts;
  assert.equal(w('> You can reach me at someone.else@example.co.uk.', 'Write a dispute letter'), '> You can reach me at [your email].');
  assert.equal(w('Reply to me@mine.org as asked.', 'Sign it with me@mine.org'), 'Reply to me@mine.org as asked.');
  assert.equal(w('No addresses here: **$5** @ 3%.'), 'No addresses here: **$5** @ 3%.');
});

test('savings_rate: the rate Home shows, not income less spending over income', async () => {
  const { savingsRate } = await import('../server/savingsrate.js');
  const out = Tools.toolByName('savings_rate').run({ from: '2026-01-01', to: '2026-06-30' });
  const home = savingsRate({ currency: 'USD', from: '2026-01-01', to: '2026-06-30' });
  assert.equal(out.rate_pct, home.rate);
  assert.equal(out.saved, home.saved);
  assert.ok(Array.isArray(out.parts) && out.parts.length >= 1);
  assert.match(Tools.toolByName('savings_rate').run({ from: '2026-13-01' }).error, /YYYY-MM-DD/);
});

test('ask: follow-ups carry earlier answers, not earlier tool data; "go deeper" uses Opus', async () => {
  requests.length = 0;
  reply = async (body) => {
    await mcp(body.mcp_servers[0].url, 'tools/call', { name: 'balances', arguments: {} });
    return 'Deeper answer.';
  };
  const history = [{ question: 'How much on food in August?', answer: 'You spent **$612.40** on food in August.' }];
  const start = await call('/api/ai/agent', { method: 'POST', body: { question: 'And in July?', history, deep: true } });
  assert.equal(start.body.model, 'claude-opus-5-5');
  await until(async () => (await call(`/api/ai/agent/${start.body.id}`)).body.status === 'done');
  const msgs = requests[0].messages;
  assert.deepEqual(msgs.slice(1).map((m) => m.role), ['user', 'assistant', 'user']);
  assert.equal(msgs[2].content, history[0].answer);
  assert.equal(requests[0].model, 'claude-opus-5-5');
});

test('ask: closing the panel stops the run', async () => {
  // Answer only once FinStore hangs up. `res` close is the connection going
  // away; `req` close fires as soon as the body has been read, which answered
  // at once and let the run finish before it could be cancelled.
  reply = (body, req, res) => new Promise((resolve) => res.on('close', () => resolve('too late')));
  requests.length = 0;
  const start = await call('/api/ai/agent', { method: 'POST', body: { question: 'slow one' } });
  await until(() => requests.length && Agent.publicRun(start.body.id)?.status === 'running');
  assert.equal((await call(`/api/ai/agent/${start.body.id}`, { method: 'DELETE' })).body.cancelled, true);
  const run = await until(async () => { const r = (await call(`/api/ai/agent/${start.body.id}`)).body; return r.status !== 'running' && r; });
  assert.equal(run.status, 'cancelled');
});

test('outgoing scrub: account names and masks never leave, even inside a question', async () => {
  const r = await call('/api/ai/agent', { method: 'POST', body: { question: 'Is my Chase Sapphire Preferred ••4242 close to its limit? And CHASE TOTAL CHECKING?', dryRun: true } });
  const q = r.body.preview.messages.at(-1).content;
  assert.doesNotMatch(q, /Sapphire|Total Checking|4242/i);
  // Each name becomes the account's reference, so the agent can still tell
  // which account the question is about.
  assert.match(q, /credit card A\d+/);
  assert.match(q, /chequing account A\d+/);
});

// ---------- categories & story ----------

test('categories: only vague, un-ruled, non-P2P merchants; names and categories only', async () => {
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, amount, currency, category) VALUES
    ('t_p2p', 1, date('now'), 'Zelle payment to Jane Doe', 40, 'USD', 'GENERAL_SERVICES')`).run();
  const candidates = AI.categoryCandidates();
  assert.ok(candidates.length > 0);
  assert.ok(candidates.every((c) => ['OTHER', 'GENERAL_MERCHANDISE', 'GENERAL_SERVICES'].includes(c.current)));
  assert.ok(!candidates.some((c) => /zelle/i.test(c.label)));

  requests.length = 0;
  const icloud = candidates.findIndex((c) => c.label === 'iCloud+');
  const amazon = candidates.findIndex((c) => c.label === 'Amazon');
  reply = () => ({
    suggestions: [
      { id: icloud, category: 'ENTERTAINMENT', confidence: 'high', reason: 'Apple subscription' },
      { id: amazon, category: 'GENERAL_MERCHANDISE', confidence: 'high' }, // no change: dropped
      { id: 999, category: 'TRAVEL', confidence: 'high' },                 // unknown id: dropped
      { id: icloud, category: 'TRAVEL', confidence: 'low' },               // duplicate: dropped
    ],
  });
  const { suggestions, reviewed } = await AI.suggestCategories();
  assert.equal(reviewed, candidates.length);
  assert.deepEqual(suggestions.map((s) => [s.label, s.suggested]), [['iCloud+', 'ENTERTAINMENT']]);

  // What was sent: merchant names and current categories — no amounts, dates or accounts.
  const payload = JSON.parse(requests[0].messages[1].content);
  assert.deepEqual(Object.keys(payload[0]).sort(), ['current', 'id', 'merchant']);
  assert.doesNotMatch(requests[0].messages[1].content, /\d{4}-\d{2}-\d{2}|\d+\.\d{2}/);
  assert.ok(requests[0].response_format.json_schema.schema.properties.suggestions);

  // Applying makes an ordinary, removable merchant rule.
  const applied = AI.applyCategorySuggestions([{ key: suggestions[0].key, label: 'iCloud+', category: 'ENTERTAINMENT' }, { key: 'x', category: 'NOT_A_CATEGORY' }]);
  assert.equal(applied.rules, 1);
  assert.ok(applied.updated >= 1);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM transactions WHERE merchant = 'iCloud+' AND category <> 'ENTERTAINMENT'`).get().n, 0);
  assert.ok(!AI.categoryCandidates().some((c) => c.label === 'iCloud+'), 'a ruled merchant is never offered again');
});

// ---------- story ----------

test('story: off by default; once switched on, written from the month review, cached, and marked stale when the month changes', async () => {
  assert.equal(AI.aiConfig().features.story, false);
  await assert.rejects(AI.writeStory({}), (e) => e.status === 403 && /month in words is off/.test(e.message));
  AI.saveAiConfig({ features: { story: true } });
  requests.length = 0;
  // The server's own day (local time), not UTC: in the evening west of
  // Greenwich, UTC is already tomorrow — a row dated then falls outside the
  // month review, and on the last of the month the UTC month is next month.
  const todayIso = today();
  const month = todayIso.slice(0, 7);
  assert.equal(AI.cachedStory({ month, currency: 'USD' }).story, null);
  reply = () => 'A calm month so far.';
  const { story } = await AI.writeStory({ month, currency: 'USD' });
  assert.equal(story.text, 'A calm month so far.');

  const input = JSON.parse(requests[0].messages[1].content);
  assert.equal(input.month, month);
  assert.ok('spent' in input && 'categories' in input && Array.isArray(input.findings));
  for (const name of accountNames) assert.ok(!requests[0].messages[1].content.includes(name), `account name "${name}" leaked`);

  assert.equal(AI.cachedStory({ month, currency: 'USD' }).story.stale, false);
  db.prepare(`INSERT INTO transactions (id, account_id, date, name, merchant, amount, currency, category) VALUES
    ('t_new', 3, ?, 'Big Dinner', 'Big Dinner', 250, 'USD', 'FOOD_AND_DRINK')`).run(todayIso);
  assert.equal(AI.cachedStory({ month, currency: 'USD' }).story.stale, true);
});

// ---------- errors & log ----------

test('errors carry a status, and every request — failed or not — is logged', async () => {
  reply = () => new Error('You have hit your usage limit');
  await assert.rejects(AI.writeStory({}), (e) => e.status === 429 && /usage limit/.test(e.message));

  AI.saveAiConfig({ baseUrl: 'http://127.0.0.1:1/v1' });
  await assert.rejects(AI.writeStory({}), (e) => e.status === 503 && /cli-bridge/.test(e.message));
  AI.saveAiConfig({ baseUrl: BASE });

  const log = AI.aiLog();
  assert.ok(log.length >= 6);
  assert.equal(log[0].ok, 0);
  assert.match(log[0].response, /^ERROR: Can't reach/);
  assert.ok(log.every((l) => JSON.parse(l.request).length >= 1));
  assert.ok(AI.clearAiLog().deleted >= 6);
  assert.equal(AI.aiLog().length, 0);
});
