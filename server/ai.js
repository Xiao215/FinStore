import crypto from 'crypto';
import db, { getSetting, setSetting } from './db.js';
import { SPEND_FILTER, activeCurrencies, primaryCurrency, round2, today, monthOf } from './analytics.js';
import { addRule } from './rules.js';
import { merchantKey } from './recurring.js';
import { generateInsights } from './insights.js';
import { monthReview } from './review.js';
import { P2P, safeMerchant, safeLabel, SPEND_CATEGORIES, outgoing } from './ai-redact.js';
import { startRun, publicRun, cancelRun, handleMcp, agentMessages, askContext, MAX_TOOL_CALLS } from './ai-agent.js';
import { suggestReview } from './ai-review.js';
import { isPlainObject } from './validate.js';

// AI, as a language layer and nothing more.
//
// Everything else in FinStore is computed on this machine and refuses to guess,
// and the AI features keep both promises as far as an outside model allows:
//
//   - The model never sees the database and never does the arithmetic. It reads
//     the ledger only through FinStore's own read-only tools (ai-tools.js), or is
//     handed numbers FinStore already computed and asked for sentences.
//   - What it does see is the minimum for the job, with the identifying parts
//     taken out (ai-redact.js): no account names or numbers, no transaction ids,
//     no employer names, no names of the people you send money to. Bank tokens
//     never go anywhere near these files.
//   - Off by default, and every request and every tool call is written to
//     `ai_log` with exactly what was sent and what came back, so "what did
//     FinStore tell the AI" always has an answer on this machine.
//
// The model is whatever speaks the OpenAI chat API at the configured address —
// by default cli-bridge on localhost (github.com/Xiao215/cli-bridge), which runs your own Claude Code
// subscription. Claude itself runs on Anthropic's servers, so whatever a request
// carries does leave the machine; point the address at a local model (Ollama,
// http://127.0.0.1:11434/v1) for features whose data must not. (Ask needs
// cli-bridge: the agent's tool loop runs inside Claude Code, through its
// mcp_servers extension.)
//
// Hosted on the Pi, both addresses are loopback on the same machine: the model
// at 127.0.0.1:8787 (cli-bridge, run by another user; loopback TCP is open to
// every local user, and the service's RestrictAddressFamilies keeps AF_INET),
// and the agent's tool callback at 127.0.0.1:<API_PORT>, the listener that
// answers only /api/health and /api/ai/mcp/<token> when hosted (index.js,
// security.js). When nothing answers at the model's address, /api/ai/status
// says so within PROBE_MS, and Ask and review suggestions refuse at once with
// a 503 instead of waiting out the request timeout.

const DEFAULT_BASE_URL = 'http://127.0.0.1:8787/v1';
export const SONNET = 'claude-sonnet-5-5';
export const OPUS = 'claude-opus-5-5';
// Sonnet answers everyday questions and writes; Opus is the "go deeper" pass.
const DEFAULT_MODEL = SONNET;
const DEFAULT_ASK_MODEL = SONNET;
const DEEP_MODEL = OPUS;
const TIMEOUT_MS = 180_000;
const AGENT_TIMEOUT_MS = 300_000;
const LOG_KEEP = 300;
const PROBE_MS = 2500;
export const FEATURES = ['ask', 'categories', 'story', 'review'];
// Each feature has its own switch under the main one. Ask and category
// suggestions keep working as they did whenever AI is on. The month story
// stays off (its figures are not checked), and review suggestions are off
// until the person turns them on.
const FEATURE_DEFAULTS = { ask: true, categories: true, story: false, review: false };
const FEATURE_NAMES = { ask: 'Ask FinStore', categories: 'Category suggestions', story: 'The month in words', review: 'Review suggestions' };

export class AiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// ---------- config ----------

const readJson = (key, fallback) => {
  try { return JSON.parse(getSetting(key) || '') ?? fallback; } catch { return fallback; }
};

// Older settings may name a model by alias, or one no longer offered.
const modelSetting = (key, fallback) => {
  const v = getSetting(key);
  if (!v || /haiku/i.test(v)) return fallback;
  if (v === 'sonnet') return SONNET;
  if (v === 'opus') return OPUS;
  return v;
};

function featureSwitches() {
  const saved = readJson('ai_features', {});
  return Object.fromEntries(FEATURES.map((f) => [f, typeof saved?.[f] === 'boolean' ? saved[f] : FEATURE_DEFAULTS[f]]));
}

export function aiConfig() {
  return {
    enabled: getSetting('ai_enabled') === '1',
    features: featureSwitches(),
    baseUrl: getSetting('ai_base_url') || DEFAULT_BASE_URL,
    model: modelSetting('ai_model', DEFAULT_MODEL),
    askModel: modelSetting('ai_ask_model', DEFAULT_ASK_MODEL),
    deepModel: DEEP_MODEL,
    // The key is a credential: the UI learns whether one is set, never what it is.
    hasKey: Boolean(getSetting('ai_api_key')),
    acknowledged: readJson('ai_ack', []),
    defaults: { baseUrl: DEFAULT_BASE_URL, model: DEFAULT_MODEL, askModel: DEFAULT_ASK_MODEL },
  };
}

export function saveAiConfig(patch = {}) {
  if (!isPlainObject(patch)) throw new AiError(400, 'Send an object.');
  if ('enabled' in patch) {
    if (typeof patch.enabled !== 'boolean') throw new AiError(400, 'enabled is true or false.');
    setSetting('ai_enabled', patch.enabled ? '1' : '0');
  }
  if (patch.baseUrl !== undefined) {
    if (patch.baseUrl !== null && typeof patch.baseUrl !== 'string') throw new AiError(400, 'The address must be a URL.');
    const url = String(patch.baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
    let parsed;
    try { parsed = new URL(url); } catch { parsed = null; }
    if (!parsed || !/^https?:$/.test(parsed.protocol) || /\s/.test(url)) {
      throw new AiError(400, 'The address has to start with http:// or https://');
    }
    setSetting('ai_base_url', url);
  }
  if (patch.model !== undefined) {
    if (patch.model !== null && typeof patch.model !== 'string') throw new AiError(400, 'model must be text.');
    setSetting('ai_model', String(patch.model || DEFAULT_MODEL).trim());
  }
  if (patch.askModel !== undefined) {
    if (patch.askModel !== null && typeof patch.askModel !== 'string') throw new AiError(400, 'askModel must be text.');
    setSetting('ai_ask_model', String(patch.askModel || DEFAULT_ASK_MODEL).trim());
  }
  if (patch.apiKey !== undefined) {
    if (patch.apiKey !== null && typeof patch.apiKey !== 'string') throw new AiError(400, 'apiKey must be text.');
    setSetting('ai_api_key', String(patch.apiKey || '').trim());
  }
  if (patch.features !== undefined) {
    if (!isPlainObject(patch.features)) throw new AiError(400, 'features is an object of switches, like { "review": true }.');
    for (const [f, on] of Object.entries(patch.features)) {
      if (!FEATURES.includes(f)) throw new AiError(400, `Unknown AI feature "${f}".`);
      if (typeof on !== 'boolean') throw new AiError(400, `The ${f} switch is true or false.`);
    }
    setSetting('ai_features', JSON.stringify({ ...featureSwitches(), ...patch.features }));
  }
  if (patch.acknowledge && FEATURES.includes(patch.acknowledge)) {
    setSetting('ai_ack', JSON.stringify([...new Set([...readJson('ai_ack', []), patch.acknowledge])]));
  }
  if (patch.resetAcknowledged) setSetting('ai_ack', '[]');
  return aiConfig();
}

// ---------- the log ----------

// Lives here rather than in db.js's schema: it is the AI feature's own record,
// and creating it on first use keeps a FinStore that never turns AI on from
// growing a table it doesn't need. Each environment's file gets its own.
function ensureLog() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ai_log (
      id INTEGER PRIMARY KEY,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      feature TEXT NOT NULL,
      model TEXT,
      destination TEXT,
      request TEXT NOT NULL,      -- the messages, exactly as sent
      response TEXT,              -- the reply, or the error
      ok INTEGER NOT NULL,
      ms INTEGER
    )`);
  // One question to the agent is one request plus the tool calls it made; the
  // run id ties them together in the log.
  const cols = db.prepare('PRAGMA table_info(ai_log)').all().map((c) => c.name);
  if (!cols.includes('run_id')) db.exec('ALTER TABLE ai_log ADD COLUMN run_id TEXT');
}

export function aiLog({ limit = 50 } = {}) {
  ensureLog();
  const n = Math.min(Math.max(1, Math.trunc(Number(limit)) || 50), LOG_KEEP);
  return db.prepare('SELECT * FROM ai_log ORDER BY id DESC LIMIT ?').all(n);
}

export function clearAiLog() {
  ensureLog();
  return { deleted: db.prepare('DELETE FROM ai_log').run().changes };
}

function writeLog(entry) {
  ensureLog();
  db.prepare(`
    INSERT INTO ai_log (feature, model, destination, request, response, ok, ms, run_id)
    VALUES (@feature, @model, @destination, @request, @response, @ok, @ms, @run_id)`).run({ run_id: null, ...entry });
  db.prepare(`DELETE FROM ai_log WHERE id NOT IN (SELECT id FROM ai_log ORDER BY id DESC LIMIT ${LOG_KEEP})`).run();
}

// A tool result is data leaving the machine too, so it is logged like a request.
const logToolCall = ({ runId, tool, args, result, ok, ms }) => writeLog({
  feature: 'ask:tool', model: null, destination: 'agent (tool result)',
  request: JSON.stringify([{ role: 'tool call', content: `${tool}(${JSON.stringify(args)})` }]),
  response: result, ok: ok ? 1 : 0, ms, run_id: runId,
});

// ---------- talking to the model ----------

async function complete({ feature, messages, model, schema = null, extra = {}, timeoutMs = TIMEOUT_MS, signal = null, runId = null }) {
  const cfg = aiConfig();
  if (!cfg.enabled) throw new AiError(403, 'AI is turned off — switch it on in Settings first.');
  const apiKey = getSetting('ai_api_key');
  messages = outgoing(messages);
  const body = {
    model: model || cfg.model,
    messages,
    ...(schema ? { response_format: { type: 'json_schema', json_schema: { name: feature, schema } } } : {}),
    ...extra,
  };

  const started = Date.now();
  let response = null;
  let ok = false;
  try {
    let res;
    try {
      res = await fetch(`${cfg.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      if (signal?.aborted) throw new AiError(499, 'Stopped.');
      throw new AiError(503, e.name === 'TimeoutError'
        ? `The AI didn't answer within ${timeoutMs / 1000}s.`
        : `Can't reach the AI at ${cfg.baseUrl} — is cli-bridge running?`);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = data?.error?.message || `The AI server answered ${res.status}.`;
      // cli-bridge's own failures keep their meaning: 429 a usage window,
      // 503 a signed-out CLI, 504 its own timeout, 422 an agent that ran out
      // of steps (max_turns). Anything else is the server misbehaving.
      if (res.status === 422 || data?.error?.code === 'max_turns_exceeded' || data?.error?.type === 'max_turns_exceeded') {
        throw new AiError(422, 'The assistant ran out of steps before it finished. Try a narrower question, or ask it in parts.');
      }
      throw new AiError([429, 503, 504].includes(res.status) ? res.status : 502, msg);
    }
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) throw new AiError(502, 'The AI sent back an empty answer.');
    response = content;
    ok = true;
    if (!schema) return content.trim();
    try {
      // json_object-only servers sometimes wrap the JSON in a code fence.
      return JSON.parse(content.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, ''));
    } catch {
      ok = false;
      throw new AiError(502, 'The AI answered, but not in the format asked for.');
    }
  } catch (e) {
    if (response === null) response = `ERROR: ${e.message}`;
    throw e;
  } finally {
    writeLog({
      feature, model: body.model, destination: cfg.baseUrl,
      request: JSON.stringify(messages), response, ok: ok ? 1 : 0, ms: Date.now() - started, run_id: runId,
    });
  }
}

const preview = (messages, model) => {
  const cfg = aiConfig();
  return { preview: { destination: cfg.baseUrl, model: model || cfg.model, messages: outgoing(messages) } };
};

// The main switch first, then the feature's own.
function requireFeature(feature) {
  const cfg = aiConfig();
  if (!cfg.enabled) throw new AiError(403, 'AI is turned off — switch it on in Settings first.');
  if (!cfg.features[feature]) throw new AiError(403, `${FEATURE_NAMES[feature]} is off — switch it on in Settings → AI.`);
  return cfg;
}

// Whether anything answers at the model's address, in at most PROBE_MS. Any
// HTTP answer counts (cli-bridge, Ollama and hosted APIs differ on /models);
// a refused connection or silence does not. No key is sent.
export async function aiStatus({ timeoutMs = PROBE_MS } = {}) {
  const cfg = aiConfig();
  const base = { baseUrl: cfg.baseUrl, features: cfg.features };
  if (!cfg.enabled) return { state: 'off', ...base, message: 'AI is turned off.' };
  const started = Date.now();
  try {
    const res = await fetch(`${cfg.baseUrl}/models`, { signal: AbortSignal.timeout(timeoutMs) });
    await res.body?.cancel().catch(() => {});
    return { state: 'ready', ...base, ms: Date.now() - started };
  } catch (e) {
    return {
      state: 'unreachable', ...base, ms: Date.now() - started,
      message: e.name === 'TimeoutError'
        ? `Nothing answered at ${cfg.baseUrl} within ${timeoutMs / 1000}s.`
        : `Can't reach the AI at ${cfg.baseUrl} — is cli-bridge running?`,
    };
  }
}

async function requireReachable() {
  const s = await aiStatus();
  if (s.state !== 'ready') throw new AiError(503, s.message);
}

// ---------- 1. Ask FinStore (the agent) ----------
//
// The loop itself lives in Claude Code; ai-agent.js hosts the tools it calls
// and tracks each run's steps for the Ask panel. Sonnet by default; "go deeper"
// asks Opus, which plans more carefully and checks more before it answers.

export async function ask({ question, history = [], deep = false, dryRun = false, context = null }, { apiBase }) {
  question = String(question || '').trim().slice(0, 500);
  if (!question) throw new AiError(400, 'Ask a question first.');
  context = askContext(context);
  const cfg = aiConfig();
  const model = deep ? cfg.deepModel : cfg.askModel;
  if (dryRun) return preview(agentMessages({ question, history, context }), model);
  requireFeature('ask');
  // A run that could only fail after the request timeout fails now instead.
  await requireReachable();

  const run = startRun({
    question, history, context, model, baseUrl: apiBase,
    complete: ({ messages, mcpUrl, signal, runId }) => complete({
      feature: 'ask', messages, model, signal, runId, timeoutMs: AGENT_TIMEOUT_MS,
      // A few turns past the tool cap, so the agent can still write its answer
      // after being told it has used them all.
      extra: { mcp_servers: [{ name: 'finstore', url: mcpUrl }], max_turns: MAX_TOOL_CALLS + 4 },
    }),
  });
  return { id: run.id, model };
}

// ---------- 2. Category suggestions ----------
//
// Only merchants Plaid filed somewhere vague (Other, Shopping, Services, or
// nothing), never one you already corrected, and never a person-to-person
// payment. The model sees each merchant's name and current category: no
// amounts, no dates, no accounts.

const VAGUE = `('OTHER', 'GENERAL_MERCHANDISE', 'GENERAL_SERVICES')`;
const MAX_CANDIDATES = 40;

export function categoryCandidates() {
  const rows = db.prepare(`
    SELECT name, merchant, category, date FROM transactions
    WHERE ${SPEND_FILTER} AND (category IS NULL OR category IN ${VAGUE})
      AND (category_source IS NULL OR category_source NOT IN ('rule', 'reversal'))
    ORDER BY date DESC`).all();
  const ruled = new Set(db.prepare(`SELECT pattern FROM category_rules WHERE match_type = 'merchant'`).all().map((r) => r.pattern));
  const byKey = new Map();
  for (const r of rows) {
    const label = r.merchant || r.name;
    const key = merchantKey(label);
    if (!key || ruled.has(key) || P2P.test(label) || P2P.test(r.name || '')) continue;
    // Rows arrive newest first, so the first label seen is the current one.
    const c = byKey.get(key) || { key, label, count: 0, current: r.category || 'OTHER' };
    c.count++;
    byKey.set(key, c);
  }
  return [...byKey.values()].sort((a, b) => b.count - a.count).slice(0, MAX_CANDIDATES);
}

function categoryMessages(candidates) {
  const allowed = SPEND_CATEGORIES();
  return [
    {
      role: 'system',
      content: `You help a personal finance app file merchants into spending categories. The bank filed each merchant below vaguely. For each one you can confidently identify, suggest a better category from this list only: ${allowed.join(', ')}. Leave out merchants whose current category is already right and ones you can't identify. Reasons: at most 8 words.`,
    },
    {
      role: 'user',
      content: JSON.stringify(candidates.map((c, id) => ({ id, merchant: c.label, current: c.current }))),
    },
  ];
}

const categorySchema = () => ({
  type: 'object',
  properties: {
    suggestions: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          category: { type: 'string', enum: SPEND_CATEGORIES() },
          confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
          reason: { type: 'string' },
        },
        required: ['id', 'category', 'confidence'],
      },
    },
  },
  required: ['suggestions'],
});

export async function suggestCategories({ dryRun = false } = {}) {
  const candidates = categoryCandidates();
  if (!candidates.length) return { suggestions: [], reviewed: 0 };
  const messages = categoryMessages(candidates);
  if (dryRun) return preview(messages);
  requireFeature('categories');

  const resp = await complete({ feature: 'categories', messages, schema: categorySchema() });
  const suggestions = Array.isArray(resp?.suggestions) ? resp.suggestions : [];
  const allowed = new Set(SPEND_CATEGORIES());
  const seen = new Set();
  const rank = { high: 0, medium: 1, low: 2 };
  const out = [];
  for (const s of suggestions) {
    if (!s || typeof s !== 'object' || !Number.isInteger(s.id) || s.id < 0 || s.id >= candidates.length) continue;
    const c = candidates[s.id];
    if (!c || seen.has(s.id) || !allowed.has(s.category) || s.category === c.current) continue;
    seen.add(s.id);
    const confidence = Object.hasOwn(rank, s.confidence) ? s.confidence : 'medium';
    const reason = typeof s.reason === 'string' ? s.reason.trim().slice(0, 120) : '';
    out.push({ ...c, suggested: s.category, confidence, reason });
  }
  out.sort((a, b) => rank[a.confidence] - rank[b.confidence] || b.count - a.count);
  return { suggestions: out, reviewed: candidates.length };
}

// Accepted suggestions become ordinary merchant rules — the same thing clicking
// a category on the Transactions page makes, removable the same way.
export function applyCategorySuggestions(items = []) {
  if (!Array.isArray(items)) throw new AiError(400, 'items must be a list.');
  const allowed = new Set(SPEND_CATEGORIES());
  let rules = 0;
  let updated = 0;
  for (const it of items) {
    if (!it?.key || !allowed.has(it.category)) continue;
    const r = addRule({ match_type: 'merchant', pattern: String(it.key), label: it.label || it.key, category: it.category });
    rules++;
    updated += r.updated;
  }
  return { rules, updated };
}

// ---------- 3. The month, written ----------
//
// The input is the month review the Insights page already shows, trimmed to the
// numbers and labels a paragraph needs. Cached per month and currency against a
// hash of that input, so a story is only rewritten when the month changes.

function storyInput({ month, currency }) {
  const r = monthReview({ month, currency });
  const income = new Map();
  for (const s of r.incomeSources || []) income.set(s.kindLabel, round2((income.get(s.kindLabel) || 0) + s.total));
  const input = {
    month: r.month, currency: r.currency,
    partial_month: r.isCurrent ? `day ${r.daysElapsed} of ${r.daysInMonth}` : false,
    spent: r.spend, income: r.income, saved: r.saved, savings_rate_pct: r.savingsRate,
    previous_month: r.prev, spending_change_vs_previous_pct: r.spendChange,
    categories: (r.categories || []).slice(0, 8).map((c) => ({ category: c.label, total: c.total, transactions: c.n })),
    income_by_kind: [...income].map(([kind, total]) => ({ kind, total })),
    biggest_charges: (r.biggest || []).map((b) => ({ merchant: safeLabel(b.name, b.bank_name), amount: b.amount, category: b.category })),
    // `change` leaves out what accounts brought when added (or took when
    // closed), so `from` is the real start of the month, and what joined is
    // said apart: "from X" must be a figure net worth actually stood at.
    net_worth: r.netWorth ? {
      from: round2(r.netWorth.to - r.netWorth.change - r.netWorth.joined), to: r.netWorth.to,
      change_excluding_accounts_added_or_closed: r.netWorth.change,
      added_or_closed_accounts: r.netWorth.joined,
    } : null,
  };
  if (r.isCurrent) {
    // Insights describe the present, so they only belong in the current month's story.
    input.findings = generateInsights({}).insights
      .filter((i) => i.currency === currency)
      .slice(0, 6)
      .map((i) => ({ severity: i.severity, finding: i.title, detail: i.detail }));
  }
  return input;
}

function storyMessages(input) {
  return [
    {
      role: 'system',
      content: `You write the "month in review" paragraph for a personal finance app. 3-5 sentences, second person, warm and plain, like a sharp friend who read the numbers. Use only the numbers given — never invent or estimate one. If it's a partial month, say so. Lead with what matters most (spending vs income and vs last month), mention the categories or findings that explain it, and end with at most one gentle observation. No lists, no headings, no greeting.`,
    },
    { role: 'user', content: JSON.stringify(input) },
  ];
}

const storyKey = (month, currency) => `ai_story|${month}|${currency}`;
const hashOf = (obj) => crypto.createHash('sha1').update(JSON.stringify(obj)).digest('hex');

function storyArgs({ month, currency } = {}) {
  if (month != null && month !== '' && !/^\d{4}-(0[1-9]|1[0-2])$/.test(String(month))) {
    throw new AiError(400, 'month is a month like 2026-11.');
  }
  return {
    month: month ? String(month) : monthOf(today()),
    currency: activeCurrencies().includes(currency) ? currency : primaryCurrency(),
  };
}

export function cachedStory(params) {
  const { month, currency } = storyArgs(params);
  const cached = readJson(storyKey(month, currency), null);
  if (!cached) return { story: null };
  return { story: { ...cached, stale: cached.hash !== hashOf(storyInput({ month, currency })) } };
}

export async function writeStory({ dryRun = false, ...params } = {}) {
  const { month, currency } = storyArgs(params);
  const input = storyInput({ month, currency });
  const messages = storyMessages(input);
  if (dryRun) return preview(messages);
  requireFeature('story');
  const text = await complete({ feature: 'story', messages });
  const story = { text, hash: hashOf(input), at: new Date().toISOString(), model: aiConfig().model };
  setSetting(storyKey(month, currency), JSON.stringify(story));
  return { story: { ...story, stale: false } };
}

// ---------- 4. Review-queue suggestions ----------
//
// ai-review.js builds the request and checks the answer; it goes out through
// complete() like everything else, so it is scrubbed and logged the same way.
// Off until the person switches it on, previews included.

export async function reviewSuggestions(body = {}) {
  requireFeature('review');
  if (!body?.dryRun) await requireReachable();
  return suggestReview(body, { complete, preview });
}


// ---------- routes ----------

export function registerAiRoutes(app, { port }) {
  // The agent reaches FinStore's tools at this address; the API only listens on
  // 127.0.0.1.
  const apiBase = `http://127.0.0.1:${port}`;
  const route = (fn) => (req, res) => Promise.resolve().then(() => fn(req, res)).catch((e) => {
    if (!e.status) console.error('[FinStore] AI:', e);
    res.status(e.status || 500).json({ error: e.message });
  });

  app.get('/api/ai/config', route((req, res) => res.json(aiConfig())));
  app.put('/api/ai/config', route((req, res) => res.json(saveAiConfig(req.body || {}))));
  // off | unreachable | ready, in at most PROBE_MS: what the Ask panel and the
  // review queue show instead of a spinner that never ends.
  app.get('/api/ai/status', route(async (req, res) => res.json(await aiStatus())));
  app.post('/api/ai/test', route(async (req, res) => {
    const started = Date.now();
    const reply = await complete({ feature: 'test', messages: [{ role: 'user', content: 'Reply with exactly: ok' }] });
    res.json({ ok: true, reply, ms: Date.now() - started });
  }));
  app.get('/api/ai/log', route((req, res) => res.json(aiLog({ limit: req.query.limit }))));
  app.delete('/api/ai/log', route((req, res) => res.json(clearAiLog())));

  app.post('/api/ai/agent', route(async (req, res) => res.json(await ask(req.body || {}, { apiBase }))));
  app.get('/api/ai/agent/:id', route((req, res) => {
    const run = publicRun(req.params.id);
    if (!run) throw new AiError(404, 'No such question — it may have expired.');
    res.json(run);
  }));
  app.delete('/api/ai/agent/:id', route((req, res) => res.json({ cancelled: cancelRun(req.params.id) })));

  // The tool server the agent talks to. JSON-RPC, one message or a batch.
  app.post('/api/ai/mcp/:token', route((req, res) => {
    const handle = (msg) => handleMcp(req.params.token, msg, logToolCall);
    if (Array.isArray(req.body)) {
      if (!req.body.length) return res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Empty batch.' } });
      const out = req.body.map(handle);
      if (out.every((o) => o.status === 404)) return res.status(404).json(out[0].body);
      const bodies = out.map((o) => o.body).filter(Boolean);
      return bodies.length ? res.status(200).json(bodies) : res.status(202).end();
    }
    const { status, body } = handle(req.body);
    return body ? res.status(status).json(body) : res.status(status).end();
  }));
  // No server-initiated messages, so there is no event stream to open.
  app.get('/api/ai/mcp/:token', (req, res) => res.status(405).end());
  app.delete('/api/ai/mcp/:token', (req, res) => res.status(204).end());

  app.post('/api/ai/categories', route(async (req, res) => res.json(await suggestCategories(req.body || {}))));
  app.post('/api/ai/categories/apply', route((req, res) => res.json(applyCategorySuggestions(req.body?.items))));

  app.get('/api/ai/story', route((req, res) => res.json(cachedStory(req.query))));
  app.post('/api/ai/story', route(async (req, res) => res.json(await writeStory(req.body || {}))));

  // { ids: [up to 20 review-queue row ids], dryRun? } → { suggestions: [{ id, kind, category, reason }], asked, dropped }
  app.post('/api/ai/review', route(async (req, res) => res.json(await reviewSuggestions(req.body))));
}
