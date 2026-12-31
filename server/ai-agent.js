import crypto from 'crypto';
import { TOOLS, toolByName, ledgerContext, linkFor } from './ai-tools.js';
import { scrubber } from './ai-redact.js';

// Ask FinStore, as an agent.
//
// FinStore doesn't run the loop — Claude Code does. FinStore hosts the tools:
// each question gets a run with a one-off token, and the agent is handed an MCP
// address that only works while that run is alive:
//
//   Ask panel ──POST /api/ai/agent──▶ startRun ──cli-bridge──▶ claude -p
//                                                                │  tools/list, tools/call …
//   Ask panel ◀─GET /api/ai/agent/:id── run.steps ◀── POST /api/ai/mcp/:token
//
// Hosting the tools here rather than in a separate process means they run
// against whichever ledger is open right now (demo, sandbox or production),
// every result goes through the same scrubber as everything else, and every
// call lands in the AI log next to the question that caused it.

export const MAX_TOOL_CALLS = 12;
const MAX_RESULT_CHARS = 12000;
const RUN_TTL_MS = 60 * 60 * 1000;
const PROTOCOL = '2025-06-18';

const runs = new Map();

function prune() {
  const cutoff = Date.now() - RUN_TTL_MS;
  for (const [id, r] of runs) if (r.startedAt < cutoff && r.status !== 'running') runs.delete(id);
}

export function systemPrompt() {
  return `You are the assistant inside FinStore, a personal finance app that runs on the user's own computer. Answer their question by calling FinStore's tools, then reply.

How to work:
- Every number in your answer must come from a tool result. Never estimate, assume or invent a figure; simple arithmetic on returned numbers is fine.
- Call at least one tool before every answer, follow-ups included. An answer that read no data is not shown to the user.
- Money in different currencies is never added together. Report each currency's total separately.
- Plan the fewest calls that answer the question, and look before you narrow: resolve merchant names with find_merchants before filtering by them, and check a total before drilling into its parts.
- Prefer aggregates (spending, compare_periods, income, recurring …). Use list_transactions only when specific charges matter.
- Accounts are never named to you. Each has a reference like A3, listed below with its kind and bank; an account the user names reaches you as e.g. "credit card A3", and a card's last digits as its reference. For one account's balance, limit, utilisation, APR, last sync or holdings use the accounts tool; to narrow spending, list_transactions, compare_periods, income, net_worth_history or investment_performance to accounts, pass their references. If the question names an account only by kind and several fit, answer for each of them and say which you counted.
- Resolve relative dates ("since June", "last month", "this year") against today's date below. If the question is ambiguous, pick the most reasonable reading and say which one you used.
- A tool that answers with an error is telling you an argument was wrong (an unknown category, currency or account, a malformed date). Fix the argument and call it again; don't answer from a call that failed.
- If bank_data_stale is true, or a result says its data is stale, say how current the figures are.
- If the tools can't answer it, say so plainly and say what's missing. You have at most ${MAX_TOOL_CALLS} tool calls.

How to answer (the panel renders the formatting below and nothing else):
- Lead with the answer in a sentence or two. **Bold** the key amounts. No headings; a **bold** line on its own can introduce a group.
- Short comparisons go in a "- " list, with "  - " for one level of detail.
- A series or ranking of 4 or more rows (months, categories, merchants, accounts) goes in a markdown table instead: the label first, then one column per currency or measure with the currency in its header ("Month | USD | CAD"). The panel draws the table as a chart and offers it as a CSV download, so don't repeat its numbers in prose. A total row, if any, comes last and is labelled "Total".
- Anything the user asked you to write for someone else (a letter, an email, a note, a summary to share) goes in a block quote, every line starting "> ", with [brackets] around what they must fill in. The panel shows it as a draft with a Copy button. Your own comments stay outside it.
- Write every amount with its currency: $ for USD, C$ for CAD, the code for any other (EUR 12.50).
- Say what the numbers cover (period, currency). Amounts are positive for money spent; a negative category total means refunds exceeded charges.
- Keep it to what the person needs, not everything the tools returned. Each lookup is linked under the answer to the FinStore page with the full detail (every matching transaction, the net worth chart …), so when a list was cut short, say how many there are in all and that the full list is linked below.
- Don't recommend specific investments or products.
- Personal details (names, email addresses, phone numbers, street addresses, card or account numbers) are never yours to fill in, whatever you may know from elsewhere: the tools don't hold them, so a draft leaves them as [brackets].

Ledger: ${JSON.stringify(ledgerContext())}`;
}

// An answer that read nothing can only have come from the model's own head, so
// it is never shown. It is refused once with this nudge; if the second answer
// still read nothing, the panel says so instead of showing it.
export const NO_TOOL_NUDGE = 'That answer read no data from FinStore. Answer again, and call at least one of FinStore\'s tools first: every figure must come from a tool result. If the tools can\'t answer it, call the closest one and say what is missing.';
export const UNVERIFIED = 'Couldn\'t verify — no data was read.';
// Failures worth one more try when they happen before any tool ran.
const RETRYABLE = new Set([502]);

/**
 * Starts an agent run and returns it immediately; `complete` does the long call.
 * `complete({ messages, mcpUrl, signal })` resolves with the final answer text.
 */
export function startRun({ question, history = [], context = null, model, baseUrl, complete }) {
  prune();
  const id = crypto.randomUUID();
  const token = crypto.randomBytes(24).toString('hex');
  const controller = new AbortController();
  const run = {
    id, token, question, model, status: 'running', steps: [], answer: null, error: null,
    startedAt: Date.now(), finishedAt: null, toolCalls: 0, dataCalls: 0, attempts: 0, verified: null, controller,
  };
  runs.set(id, run);

  const messages = agentMessages({ question, history, context });
  const ask = (msgs) => {
    run.attempts++;
    return complete({ messages: msgs, mcpUrl: `${baseUrl}/api/ai/mcp/${token}`, signal: controller.signal, runId: id });
  };

  (async () => {
    let answer;
    try {
      answer = await ask(messages);
    } catch (e) {
      // The bridge failing before the agent touched a tool (a CLI that
      // crashed on start, a dropped connection) costs nothing to try once
      // more. After a tool call it would, so then the error stands.
      if (controller.signal.aborted || run.toolCalls > 0 || !RETRYABLE.has(e.status)) throw e;
      answer = await ask(messages);
    }
    // "Verified" means the answer read data: a call that failed or was
    // refused ("give at least two characters") doesn't count.
    if (run.dataCalls === 0 && !controller.signal.aborted) {
      answer = await ask([...messages, { role: 'assistant', content: String(answer) }, { role: 'user', content: NO_TOOL_NUDGE }]);
    }
    if (controller.signal.aborted) {
      run.status = 'cancelled';
      return;
    }
    run.verified = run.dataCalls > 0;
    run.answer = run.verified ? withoutContacts(answer, question) : null;
    run.status = 'done';
  })()
    .catch((e) => {
      run.status = controller.signal.aborted ? 'cancelled' : 'error';
      run.error = e.message;
    })
    .finally(() => { run.token = null; run.finishedAt = Date.now(); });
  return run;
}

// The agent runs inside someone's Claude account, and that account's own
// details (its email, for one) can be in the model's context. A letter drafted
// from FinStore's data has no business filling them in: an address the person
// didn't type into the question becomes a blank for them to fill.
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}/gi;
export function withoutContacts(text, question = '') {
  const asked = String(question).toLowerCase();
  return String(text ?? '').replace(EMAIL, (m) => (asked.includes(m.toLowerCase()) ? m : '[your email]'));
}

// The pages a run's lookups can be seen on, most specific first (a filtered
// transaction list before a whole page), without repeats.
function runLinks(steps) {
  const seen = new Set();
  const out = [];
  for (const s of steps) {
    if (!s.link) continue;
    const key = JSON.stringify([s.link.page, s.link.params || {}]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s.link);
  }
  // The agent paging through a long list (Jan–Apr, then all year) asks for
  // the same rows twice; the page shows them all at once, so the wider range
  // is the one link.
  const sameFilter = (a, b) => JSON.stringify({ ...a.params, from: 0, to: 0 }) === JSON.stringify({ ...b.params, from: 0, to: 0 });
  const within = (a, b) => a !== b && a.page === 'Transactions' && b.page === 'Transactions' && sameFilter(a, b)
    && a.params.from >= b.params.from && a.params.to <= b.params.to;
  return out.filter((l) => !out.some((o) => within(l, o))).sort((a, b) => (b.page === 'Transactions') - (a.page === 'Transactions')).slice(0, 4);
}

// Earlier turns go back as plain question/answer pairs — never their tool
// results. A follow-up that needs numbers asks the tools again.
//
// `context` says which page the person asked from ("Spending · October 2026"),
// so "this month" or "here" has a referent. It rides on the question as a
// note, not as an instruction, and is already cleaned by askContext().
export function agentMessages({ question, history = [], context = null }) {
  const turns = (Array.isArray(history) ? history : [])
    .filter((t) => t && typeof t.question === 'string' && typeof t.answer === 'string')
    .slice(-4)
    .flatMap((t) => [{ role: 'user', content: t.question.slice(0, 500) }, { role: 'assistant', content: t.answer.slice(0, 2000) }]);
  const content = context ? `${question}\n\n(Asked while looking at FinStore's ${context} page.)` : question;
  return [{ role: 'system', content: systemPrompt() }, ...turns, { role: 'user', content }];
}

const CONTEXT_MAX = 80;
// The page names the app sends (web/src/aicontext.js) are letters, digits,
// spaces and " · " / "&": anything else (controls, bidi overrides, quotes,
// punctuation that could pass for an instruction) becomes a space.
const CONTEXT_OK = /[^\p{L}\p{N} ·&'-]+/gu;
/** The page a question was asked from: one short line of plain text, or null. */
export function askContext(v) {
  if (v == null || v === '') return null;
  if (typeof v !== 'string') throw Object.assign(new Error('context is a short line of text.'), { status: 400 });
  const line = v.replace(CONTEXT_OK, ' ').replace(/\s+/g, ' ').trim();
  // Cut by characters, not UTF-16 units, so nothing ends half a character.
  return Array.from(line).slice(0, CONTEXT_MAX).join('').trim() || null;
}

export function publicRun(id) {
  const r = runs.get(id);
  if (!r) return null;
  return {
    id: r.id, status: r.status, model: r.model, question: r.question,
    steps: r.steps.map(({ label, tool, ms, ok }) => ({ label, tool, ms, ok })),
    answer: r.answer, error: r.error,
    links: r.status === 'done' && r.verified ? runLinks(r.steps) : [],
    // false: no tool was called, even after the nudge; the answer is withheld.
    verified: r.verified, ...(r.verified === false ? { notice: UNVERIFIED } : {}),
    attempts: r.attempts,
    elapsedMs: (r.finishedAt || Date.now()) - r.startedAt,
  };
}

export function cancelRun(id) {
  const r = runs.get(id);
  if (r?.status === 'running') r.controller.abort();
  return Boolean(r);
}

// ---------- the MCP endpoint ----------
//
// Streamable HTTP, answered with plain JSON (no server-initiated messages, so
// no event stream is needed). Only the methods a tool server must support.

const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
const rpcResult = (id, result) => ({ jsonrpc: '2.0', id, result });

/**
 * Handles one JSON-RPC message for the run holding `token`. Returns the
 * response object, or null for notifications. `log(entry)` records tool calls.
 */
export function handleMcp(token, msg, log = () => {}) {
  const run = [...runs.values()].find((r) => r.token && r.token === token);
  if (!run) return { status: 404, body: rpcError(msg?.id ?? null, -32001, 'No active FinStore run for this address.') };
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return { status: 400, body: rpcError(msg?.id ?? null, -32600, 'Invalid request') };
  }
  if (msg.id === undefined || msg.id === null) return { status: 202, body: null }; // notification

  switch (msg.method) {
    case 'initialize':
      return {
        status: 200,
        body: rpcResult(msg.id, {
          protocolVersion: msg.params?.protocolVersion || PROTOCOL,
          capabilities: { tools: {} },
          serverInfo: { name: 'finstore', version: '1.0.0' },
          instructions: 'Read-only tools over the user\'s personal finance ledger. Totals and short lists only. Accounts are referred to as A<number>; a tool that answers with an error wants its arguments fixed.',
        }),
      };
    case 'ping':
      return { status: 200, body: rpcResult(msg.id, {}) };
    case 'tools/list':
      return {
        status: 200,
        body: rpcResult(msg.id, {
          tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: { readOnlyHint: true } })),
        }),
      };
    case 'tools/call':
      return { status: 200, body: rpcResult(msg.id, callTool(run, msg.params || {}, log)) };
    default:
      return { status: 200, body: rpcError(msg.id, -32601, `Method not found: ${msg.method}`) };
  }
}

function callTool(run, { name, arguments: args = {} }, log) {
  const tool = toolByName(name);
  const text = (s, isError = false) => ({ content: [{ type: 'text', text: s }], ...(isError ? { isError: true } : {}) });
  if (!tool) return text(`Unknown tool "${name}".`, true);
  if (run.toolCalls >= MAX_TOOL_CALLS) {
    return text(`Tool limit reached (${MAX_TOOL_CALLS} calls). Answer now with what you have, and say what you couldn't check.`, true);
  }
  run.toolCalls++;

  const started = Date.now();
  let result;
  let ok = true;
  try {
    result = tool.run(args && typeof args === 'object' ? args : {});
  } catch (e) {
    ok = false;
    result = { error: `The tool failed: ${e.message}` };
  }
  // A tool that refused its arguments ({ error }) read nothing: it doesn't
  // count as data, and it goes back flagged as an error so the agent fixes
  // the call instead of answering from it.
  const refused = ok && Boolean(result && typeof result === 'object' && 'error' in result);
  if (ok && !refused) run.dataCalls++;
  // Same scrubber as every outgoing message, over the result's values only
  // (never its keys or codes); then a size cap, so one wide grouping can't
  // flood the context (or the log).
  let out = JSON.stringify(scrubber().value(result));
  if (out.length > MAX_RESULT_CHARS) out = `${out.slice(0, MAX_RESULT_CHARS)}… [truncated — narrow the filters or the period]`;

  let label;
  try { label = tool.describe(args || {}); } catch { label = name; }
  const ms = Date.now() - started;
  run.steps.push({ tool: name, label, ms, ok: ok && !refused, link: ok && !refused ? linkFor(name, args) : null });
  log({ runId: run.id, tool: name, args, result: out, ok: ok && !refused, ms });
  return text(out, !ok || refused);
}
