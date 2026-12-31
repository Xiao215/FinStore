import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, catLabel } from './api.js';
import Select from './select.jsx';
import { IconSpark, IconSearch, IconChevron, IconPlus, IconClose, IconEye, IconSend, IconStop } from './icons.jsx';
import { Prose, AnswerExtras, AnswerActions } from './aianswer.jsx';
import { parseUtc } from './ui.jsx';
import './ai.css';

// The AI features' half of the UI. Everything here talks to server/ai.js, which
// owns what may be sent; this file owns making that visible — the preview before
// a feature's first send, and the log of every one after.

const FEATURE_LABELS = { ask: 'Ask FinStore', 'ask:tool': 'Ask · tool result', categories: 'Category suggestions', story: 'The month in words', review: 'Review suggestions', test: 'Connection test' };

// Whether the model's address answers: off, unreachable or ready, decided by
// the server in a couple of seconds, so a missing proxy is a sentence, not a
// spinner. `null` while checking.
export function useAiStatus(enabled) {
  const [status, setStatus] = useState(null);
  const check = useCallback(() => {
    setStatus(null);
    api('/ai/status').then(setStatus).catch((e) => setStatus({ state: 'unreachable', message: e.message }));
  }, []);
  useEffect(() => { if (enabled) check(); }, [enabled, check]);
  return [status, check];
}

function Unreachable({ status, onRetry }) {
  return (
    <div className="ai-unreachable" role="alert">
      <b>AI is unreachable.</b> {status.message}{' '}
      <button className="link-btn" onClick={onRetry}>Try again</button>
    </div>
  );
}

export { Prose } from './aianswer.jsx';

export function useAiConfig() {
  const [cfg, setCfg] = useState(null);
  const refresh = useCallback(() => api('/ai/config').then(setCfg).catch(() => setCfg({ enabled: false, unavailable: true })), []);
  useEffect(() => { refresh(); }, [refresh]);
  return [cfg, refresh, setCfg];
}

const isClaudeApi = (url) => /^https?:\/\/(127\.0\.0\.1|localhost):8787\b/.test(url || '');

function destinationNote(url) {
  if (isClaudeApi(url)) {
    return 'Goes to cli-bridge on this computer, which hands it to Claude through your subscription. Claude runs on Anthropic’s servers, so this text leaves your machine.';
  }
  if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(url || '')) {
    return `Goes to ${url} on this computer. Whether it leaves from there depends on what is running at that address.`;
  }
  return `Leaves this computer for ${url}.`;
}

// Shown before a feature's first request: the exact messages, after the server's
// redaction — not a description of them.
// Portalled to <body>: the palette it often opens from is animated with a
// transform, which would otherwise become this overlay's containing block.
function SendPreview({ feature, preview, onSend, onCancel }) {
  const [remember, setRemember] = useState(true);
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); onCancel(); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onCancel]);
  return createPortal(
    <div className="ai-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onCancel(); }}>
      <div className="ai-modal" role="dialog" aria-modal="true" aria-label="What will be sent">
        <h3>What {FEATURE_LABELS[feature] || 'this'} sends</h3>
        <p className="hint">{destinationNote(preview.destination)} Model: <code>{preview.model}</code>.</p>
        {feature === 'ask' && (
          <p className="hint">
            This starts the conversation. While it works, the AI looks things up with FinStore's read-only
            tools — totals and short lists, at most 12 lookups — and each result it reads also goes to
            Claude. Every lookup is listed under the answer and kept in Settings → AI → log.
          </p>
        )}
        <div className="ai-messages">
          {preview.messages.map((m, i) => (
            m.role === 'system' ? (
              <details key={i} className="ai-msg">
                <summary>Instructions to the model</summary>
                <pre>{m.content}</pre>
              </details>
            ) : (
              <div key={i} className="ai-msg">
                <div className="ai-msg-role">{m.role === 'user' ? 'Your data / question' : m.role}</div>
                <pre>{m.content}</pre>
              </div>
            )
          ))}
        </div>
        <label className="ai-check">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
          Don't show this again for {FEATURE_LABELS[feature] || 'this feature'}
        </label>
        <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
          <button className="btn" onClick={onCancel}>Cancel</button>
          <button className="btn primary" autoFocus onClick={() => onSend(remember)}>Send</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * Runs `send` straight away once a feature has been acknowledged; before that,
 * fetches the dry-run payload and asks first. Render `modal` somewhere.
 */
function useGuard(feature, cfg, refreshCfg) {
  const [pending, setPending] = useState(null);
  const guard = useCallback(async (dryRun, send) => {
    if (cfg?.acknowledged?.includes(feature)) return send();
    const { preview } = await dryRun();
    return new Promise((resolve, reject) => setPending({ preview, resolve, reject, send }));
  }, [cfg, feature]);

  const modal = pending && (
    <SendPreview
      feature={feature}
      preview={pending.preview}
      onCancel={() => { pending.reject(Object.assign(new Error('cancelled'), { cancelled: true })); setPending(null); }}
      onSend={async (remember) => {
        const p = pending;
        setPending(null);
        if (remember) await api('/ai/config', { method: 'PUT', body: { acknowledge: feature } }).then(refreshCfg).catch(() => {});
        p.send().then(p.resolve, p.reject);
      }}
    />
  );
  return [guard, modal];
}

const MODEL_NAMES = { 'claude-sonnet-5-5': 'Sonnet 5.5', 'claude-opus-5-5': 'Opus 5.5' };
const modelName = (m) => MODEL_NAMES[m] || m;

// ---------- Ask FinStore: the assistant panel ----------
//
// A panel on the right, like a chat beside the page, so the numbers being asked
// about stay in view. One question starts an agent run on the server; the panel
// polls it, showing each lookup as it happens (what the agent looked up is the
// best evidence for whether to trust what it says). Follow-ups continue the same
// conversation, which outlives closing the panel and moving between pages:
// "New chat" is what starts over.

// Each question gets a generation number, and "Stop" and "New chat" move to the
// next one. Whatever comes back for an older generation — the run's id, still
// on its way when Stop was pressed, or a poll — is dropped, and a run that
// started anyway is stopped on the server rather than left spending.
const dropRun = (id) => api(`/ai/agent/${id}`, { method: 'DELETE' }).catch(() => {});

function useAgentRun() {
  const [run, setRun] = useState(null);
  const idRef = useRef(null);
  const genRef = useRef(0);

  useEffect(() => {
    if (!run?.id || run.status !== 'running') return undefined;
    const { id } = run;
    const t = setTimeout(() => {
      api(`/ai/agent/${id}`)
        .then((r) => { if (idRef.current === id) setRun((cur) => ({ ...cur, ...r })); })
        .catch((e) => { if (idRef.current === id) setRun((cur) => ({ ...cur, status: 'error', error: e.message })); });
    }, 700);
    return () => clearTimeout(t);
  }, [run]);

  // If the panel is ever unmounted mid-run, the run stops rather than leaving
  // Claude working (and spending your limits) on an answer nobody will read.
  useEffect(() => () => { if (idRef.current) dropRun(idRef.current); }, []);

  // A new question: its generation, for `start` and `current`.
  const begin = useCallback(() => { genRef.current += 1; return genRef.current; }, []);
  const current = useCallback((gen) => gen === genRef.current, []);
  // The server accepted the question. False (and the run stopped) if Stop or
  // New chat came first.
  const start = useCallback((info, gen) => {
    if (gen !== genRef.current) { dropRun(info.id); return false; }
    idRef.current = info.id;
    setRun({ ...info, status: 'running', steps: [] });
    return true;
  }, []);
  const finish = useCallback(() => { idRef.current = null; }, []);
  // Stop the run in flight, or the one about to start: "Stop" and "New chat".
  const cancel = useCallback(() => {
    genRef.current += 1;
    const id = idRef.current;
    idRef.current = null;
    if (id) dropRun(id);
  }, []);
  return { run, setRun, begin, current, start, finish, cancel };
}

function Steps({ steps, running }) {
  if (!steps?.length && !running) return null;
  return (
    <ol className="ai-steps" aria-live="polite">
      {steps.map((s, i) => (
        <li key={i} className={s.ok === false ? 'bad' : ''}>{s.label}</li>
      ))}
      {running && <li className="ai-thinking">{steps.length ? 'Thinking…' : 'Planning what to look up…'}</li>}
    </ol>
  );
}

// "Looked at 3 things": the lookups behind an answer, folded away once it's
// written; open while they are happening.
function Looked({ steps, running }) {
  const n = steps?.length || 0;
  if (running) {
    return (
      <div className="ai-looked live">
        <div className="ai-looked-sum"><IconSearch size={13} aria-hidden="true" /><span>{n ? `Looking things up · ${n} so far` : 'Working out what to look up'}</span></div>
        <Steps steps={steps} running />
      </div>
    );
  }
  if (!n) return null;
  return (
    <details className="ai-looked">
      <summary className="ai-looked-sum">
        <IconSearch size={13} aria-hidden="true" />
        <span>Looked at <b>{n} thing{n === 1 ? '' : 's'}</b></span>
        <IconChevron size={13} className="chev" aria-hidden="true" />
      </summary>
      <Steps steps={steps} />
    </details>
  );
}

// What the model is reminded of: the questions it answered from the ledger.
const priorTurns = (turns) => turns.filter((t) => t.verified).map(({ question, answer }) => ({ question, answer }));

// Keyboard focus stays in the panel while it's open (it's a dialog over the
// page): Tab from the last control goes to the first, and back.
const focusables = (root) => [...root.querySelectorAll('button, [href], input, select, textarea, summary, [tabindex]:not([tabindex="-1"])')]
  .filter((el) => !el.disabled && el.offsetParent !== null);
function trapTab(e, root) {
  if (e.key !== 'Tab' || !root) return;
  const items = focusables(root);
  if (!items.length) return;
  const first = items[0];
  const last = items[items.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
}

// iOS lays its keyboard over the page without resizing it, and may scroll the
// page to bring the box into view: a panel pinned to the window ends up partly
// off the top. While the keyboard is up, the panel takes the part of the screen
// that is still visible instead (`.kb` in ai.css).
const KEYBOARD_MIN = 120; // px; less than this is a browser toolbar coming or going
function useKeyboardFit(ref, open) {
  useEffect(() => {
    const vv = window.visualViewport;
    const el = ref.current;
    if (!open || !vv || !el) return undefined;
    const fit = () => {
      // Pinch-zoom also shrinks the visual viewport; that isn't a keyboard.
      const up = vv.scale < 1.05 && document.documentElement.clientHeight - vv.height > KEYBOARD_MIN;
      el.classList.toggle('kb', up);
      el.style.setProperty('--vv-top', `${vv.offsetTop}px`);
      el.style.setProperty('--vv-height', `${vv.height}px`);
    };
    fit();
    vv.addEventListener('resize', fit);
    vv.addEventListener('scroll', fit);
    return () => {
      vv.removeEventListener('resize', fit);
      vv.removeEventListener('scroll', fit);
      el.classList.remove('kb');
    };
  }, [ref, open]);
}

/**
 * The panel. Stays mounted while the app runs, so a conversation survives
 * closing it; `open` slides it in. `seed` ({ question, n }) asks a question
 * from elsewhere (the search box, a page); `context` names the page it's
 * opened over ("Spending · October 2026").
 */
export function AiPanel({ open, onClose, seed, context, onNavigate, onThread }) {
  const [cfg, refreshCfg] = useAiConfig();
  const [guard, modal] = useGuard('ask', cfg, refreshCfg);
  const [turns, setTurns] = useState([]); // finished { question, answer, model, steps, ms, verified, notice, deep }
  const [pending, setPending] = useState(null); // the question in flight
  const { run, setRun, begin, current, start: startRun, finish: finishRun, cancel: cancelRun } = useAgentRun();
  const [draft, setDraft] = useState('');
  // The page chip goes with the next question unless removed; a new page brings
  // it back.
  const [useContext, setUseContext] = useState(true);
  useEffect(() => { setUseContext(true); }, [context]);
  const askOn = Boolean(cfg?.enabled && cfg.features?.ask !== false);
  const [status, recheck] = useAiStatus(askOn);
  const panelRef = useRef(null);
  const inputRef = useRef(null);
  const bottomRef = useRef(null);
  const busy = Boolean(run && ['starting', 'running'].includes(run.status));

  // `about` overrides the page the question is about ("Go deeper" re-asks
  // about the page the first answer was about).
  const ask = useCallback((q, { deep = false, prior, about } = {}) => {
    const question = String(q || '').trim();
    if (!question || busy) return;
    const ctx = about !== undefined ? about : (useContext && context) || null;
    const gen = begin();
    setPending({ question, deep, context: ctx });
    setRun({ status: 'starting', steps: [] });
    const body = { question, history: prior ?? priorTurns(turns), deep, context: ctx || undefined };
    guard(
      () => api('/ai/agent', { method: 'POST', body: { ...body, dryRun: true } }),
      () => api('/ai/agent', { method: 'POST', body }),
    )
      .then((info) => startRun({ ...info, question, deep }, gen))
      .catch((e) => { if (current(gen)) setRun(e.cancelled ? { status: 'unsent' } : { status: 'error', error: e.message }); });
  }, [busy, guard, turns, begin, current, startRun, setRun, useContext, context]);

  // Opening: settings may have changed since (AI switched on in Settings), and
  // an unreachable model may be back.
  useEffect(() => {
    if (!open) return undefined;
    refreshCfg();
    const restore = document.activeElement;
    const t = setTimeout(() => inputRef.current?.focus(), 60);
    return () => { clearTimeout(t); if (restore instanceof HTMLElement && document.contains(restore)) restore.focus(); };
  }, [open, refreshCfg]);
  useEffect(() => { if (open && status?.state === 'unreachable') recheck(); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  // A question handed over from elsewhere (the search box): asked once the
  // settings have been re-read — AI may have been switched on since the panel
  // last looked — or left in the box if something is already being answered
  // (unless the box already holds something being typed).
  // The latest question, in flight or answered, told to the app so search can
  // offer a way back into this conversation once the panel is closed. A new
  // conversation clears it.
  const lastQuestion = pending?.question ?? turns[turns.length - 1]?.question ?? null;
  useEffect(() => { onThread?.(lastQuestion); }, [lastQuestion, onThread]);

  const seeded = useRef(0);
  const [handed, setHanded] = useState(null); // { question, n, ready }
  useEffect(() => {
    if (!seed?.n || seeded.current === seed.n) return;
    seeded.current = seed.n;
    const { n, question } = seed;
    setHanded({ question, n, ready: false });
    refreshCfg().finally(() => setHanded((h) => (h?.n === n ? { ...h, ready: true } : h)));
  }, [seed, refreshCfg]);
  useEffect(() => {
    if (!handed?.ready) return;
    setHanded(null);
    if (askOn && !busy) ask(handed.question);
    else setDraft((d) => (d.trim() ? d : handed.question));
  }, [handed, askOn, busy, ask]);

  // A finished run becomes a turn.
  useEffect(() => {
    if (run?.status !== 'done') return;
    finishRun();
    setTurns((t) => [...t, {
      question: run.question, answer: run.answer, model: run.model, steps: run.steps, deep: run.deep, ms: run.elapsedMs,
      links: run.links || [],
      verified: run.verified !== false, notice: run.notice, context: pending?.context,
    }]);
    setPending(null);
    setRun(null);
  }, [run, finishRun, setRun, pending]);

  useEffect(() => { bottomRef.current?.scrollIntoView({ block: 'end' }); }, [turns.length, run?.steps?.length, pending]);

  // Esc closes, unless the send preview is up or something on top (the search
  // box) already used the keystroke.
  // Tab with focus outside the panel (on the page body, after a click on blank
  // space) comes back into it rather than reaching the page behind.
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape' && !modal && !e.defaultPrevented) { e.preventDefault(); onClose(); return; }
      const root = panelRef.current;
      if (e.key === 'Tab' && !modal && root && !root.contains(document.activeElement)) {
        const items = focusables(root);
        const to = items.includes(inputRef.current) ? inputRef.current : items[0];
        if (to) { e.preventDefault(); to.focus(); }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, modal, onClose]);

  // When an answer ends (or is stopped), the cursor goes back to the box for
  // the follow-up, instead of being left on a button that just went away.
  const wasBusy = useRef(false);
  useEffect(() => {
    if (wasBusy.current && !busy && open) inputRef.current?.focus();
    wasBusy.current = busy;
  }, [busy, open]);

  useKeyboardFit(panelRef, open);

  // Closed, the panel is out of the tab order and hidden from screen readers.
  useEffect(() => { if (panelRef.current) panelRef.current.inert = !open; }, [open]);

  const stop = () => { cancelRun(); setRun({ status: 'cancelled' }); };
  // The page behind stays put: Tab cycles inside the panel.
  const onPanelKey = (e) => trapTab(e, panelRef.current);
  const newChat = () => {
    if (busy) cancelRun();
    setTurns([]); setPending(null); setRun(null); setDraft('');
    inputRef.current?.focus();
  };
  const send = () => { const q = draft.trim(); if (q && !busy && askOn) { setDraft(''); ask(q); } };
  const grow = (el) => { if (!el) return; el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight, 140)}px`; };
  useEffect(() => { grow(inputRef.current); }, [draft]);

  const last = turns[turns.length - 1];
  const empty = !turns.length && !pending;
  const statusLine = !cfg ? 'Checking…'
    : !cfg.enabled ? 'Off: turn AI on in Accounts & data → Preferences'
      : !askOn ? 'Ask is off in Accounts & data → Preferences'
        : !status ? 'Checking the model…'
          : status.state === 'unreachable' ? 'Can’t reach the model'
            : `Ready · ${modelName(cfg.askModel)}`;
  const dot = !cfg || !status ? '' : askOn && status.state === 'ready' ? ' on' : ' off';

  return (
    <>
      <div className={`ai-scrim${open ? ' open' : ''}`} onMouseDown={onClose} aria-hidden="true" />
      <aside ref={panelRef} className={`ai-panel${open ? ' open' : ''}`} role="dialog" aria-modal={open ? 'true' : undefined} aria-labelledby="ai-panel-title" onKeyDown={onPanelKey}>
        <header className="ai-panel-head">
          <div>
            <h3 id="ai-panel-title" className="ai-panel-title"><IconSpark size={17} aria-hidden="true" />Ask FinStore</h3>
            <p className="ai-panel-sub"><span className={`ai-live${dot}`} />{statusLine}</p>
          </div>
          <div className="ai-panel-btns">
            <button type="button" className="icon-btn" title="New chat" aria-label="New chat" onClick={newChat} disabled={empty && !busy}><IconPlus size={15} /></button>
            <button type="button" className="icon-btn" title="Close (Esc)" aria-label="Close" onClick={onClose}><IconClose size={15} /></button>
          </div>
        </header>

        <div className="ai-chat">
          {cfg && !cfg.enabled && (
            <div className="ai-note">
              <p>AI is off. Turn it on in Accounts &amp; data → Preferences to ask questions about your money in plain words.</p>
              <button className="btn" onClick={() => { onClose(); onNavigate({ page: 'Accounts', params: { tab: 'preferences' } }); }}>Open Preferences</button>
            </div>
          )}
          {cfg?.enabled && !askOn && (
            <div className="ai-note">
              <p>Ask FinStore is off. Turn it on in Accounts &amp; data → Preferences.</p>
              <button className="btn" onClick={() => { onClose(); onNavigate({ page: 'Accounts', params: { tab: 'preferences' } }); }}>Open Preferences</button>
            </div>
          )}
          {askOn && status?.state === 'unreachable' && <Unreachable status={status} onRetry={recheck} />}

          {askOn && empty && (
            <div className="ai-intro">
              <p><b>Ask anything about your money.</b> FinStore looks the numbers up in your ledger and
                Claude writes the answer. Every lookup is listed with it.</p>
            </div>
          )}

          {turns.map((t, i) => (
            <div className="ai-turn" key={i}>
              {t.context && <div className="ai-about">on {t.context}</div>}
              <div className="ai-you">{t.question}</div>
              <Looked steps={t.steps} />
              {t.verified
                ? <div className="ai-say ai-answer"><Prose text={t.answer} /></div>
                : <p className="ai-unverified">{t.notice || 'Couldn’t verify: no data was read.'} The answer isn’t shown because no number in it came from your ledger.</p>}
              {t.verified && (
                <AnswerExtras links={t.links} onNavigate={onNavigate} />
              )}
              <div className="ai-meta">
                <span>{modelName(t.model)} · {Math.max(1, Math.round(t.ms / 1000))}s</span>
                {t.verified && t.answer && <AnswerActions question={t.question} answer={t.answer} />}
                {i === turns.length - 1 && !busy && !t.deep && cfg?.deepModel && cfg.deepModel !== t.model && (
                  <button type="button" className="link-btn" title={`Ask ${modelName(cfg.deepModel)} the same question: slower, more thorough`}
                    onClick={() => ask(t.question, { deep: true, prior: priorTurns(turns.slice(0, -1)), about: t.context || null })}>
                    Go deeper with {modelName(cfg.deepModel)}
                  </button>
                )}
              </div>
            </div>
          ))}

          {pending && run && (
            <div className="ai-turn">
              {pending.context && <div className="ai-about">on {pending.context}</div>}
              <div className="ai-you">{pending.question}</div>
              {busy && <Looked steps={run.steps || []} running />}
              {run.status === 'error' && <p className="ai-error" role="alert">{run.error}</p>}
              {run.status === 'cancelled' && <p className="hint">Stopped.</p>}
              {run.status === 'unsent' && <p className="hint">Not sent.</p>}
            </div>
          )}
          <div ref={bottomRef} />
        </div>

        <form className="ai-composer" onSubmit={(e) => { e.preventDefault(); send(); }}>
          {context && useContext && askOn && (
            <div className="ai-ctx">
              <span className="ai-chip" title="Sent with your question, so “this month” or “here” means this page">
                <span>Looking at {context}</span>
                <button type="button" aria-label="Don’t send the page" onClick={() => setUseContext(false)}><IconClose size={11} /></button>
              </span>
            </div>
          )}
          <div className="ai-box">
            <label className="sr-only" htmlFor="ai-input">Message</label>
            <textarea
              id="ai-input" ref={inputRef} rows={1} value={draft} disabled={!askOn}
              placeholder={turns.length ? 'Ask a follow-up…' : 'Ask about your money…'}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }}
            />
            {busy
              ? <button key="stop" type="button" className="ai-send stop" title="Stop" aria-label="Stop" onClick={stop}><IconStop size={14} /></button>
              : <button key="send" type="submit" className="ai-send" title="Send (Enter)" aria-label="Send" disabled={!draft.trim() || !askOn}><IconSend size={15} /></button>}
          </div>
          <div className="ai-composer-foot">
            <span><IconEye size={12} aria-hidden="true" />Reads your ledger · never changes anything</span>
            {last && <span>{turns.length} question{turns.length === 1 ? '' : 's'}</span>}
          </div>
        </form>
      </aside>
      {modal}
    </>
  );
}

// Whether a palette query reads like a question rather than a name to look up.
export const looksLikeQuestion = (s) => {
  const t = s.trim();
  return t.endsWith('?')
    || /^(how|what|whats|what's|why|when|where|which|who|can|could|should|did|do|does|am|is|are|will|have|has|show|tell|compare|list)\b/i.test(t)
    || t.split(/\s+/).length >= 5;
};

// ---------- the month, written ----------

export function MonthStory({ month, currency }) {
  const [cfg, refreshCfg] = useAiConfig();
  const [guard, modal] = useGuard('story', cfg, refreshCfg);
  const [story, setStory] = useState(null);
  const [state, setState] = useState({ status: 'loading' });
  const params = { month, ...(currency ? { currency } : {}) };
  // Off unless switched on by itself: its figures are not checked.
  const on = Boolean(cfg?.enabled && cfg.features?.story);

  useEffect(() => {
    if (!on || !month) return undefined;
    let live = true;
    setStory(null);
    setState({ status: 'loading' });
    api(`/ai/story?${new URLSearchParams(params)}`)
      .then((r) => { if (live) { setStory(r.story); setState({ status: 'ready' }); } })
      .catch(() => { if (live) setState({ status: 'ready' }); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on, month, currency]);

  if (!on) return null;

  const write = () => {
    setState({ status: 'writing' });
    guard(
      () => api('/ai/story', { method: 'POST', body: { ...params, dryRun: true } }),
      () => api('/ai/story', { method: 'POST', body: params }),
    )
      .then((r) => { setStory(r.story); setState({ status: 'ready' }); })
      .catch((e) => setState(e.cancelled ? { status: 'ready' } : { status: 'error', error: e.message }));
  };

  return (
    <div className="card ai-story">
      <div className="row spread" style={{ alignItems: 'baseline' }}>
        <h3 style={{ marginBottom: 0 }}><IconSpark size={12} aria-hidden="true" /> The month, in words</h3>
        {state.status !== 'writing' && state.status !== 'loading' && (
          <button className="link-btn" onClick={write}>{story ? 'rewrite' : 'write it'}</button>
        )}
      </div>
      {state.status === 'writing' && <p className="hint ai-thinking" style={{ marginTop: 8 }}>Writing…</p>}
      {state.status === 'error' && <p className="ai-error" style={{ marginTop: 8 }}>{state.error}</p>}
      {story && state.status !== 'writing' && (
        <>
          <div className="ai-answer" style={{ marginTop: 8 }}><Prose text={story.text} /></div>
          <p className="hint">
            {story.stale ? 'Written before your latest transactions arrived — rewrite to catch up. ' : ''}
            From the numbers above; written {new Date(story.at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}.
          </p>
        </>
      )}
      {!story && state.status === 'ready' && (
        <p className="hint" style={{ marginTop: 8 }}>
          A short paragraph about this month, written from the summary above — totals, categories and
          findings, with account and employer names taken out.
        </p>
      )}
      {modal}
    </div>
  );
}

// ---------- review-queue suggestions ----------
//
// The model proposes a kind and a category for rows in the review queue, with
// a one-line reason. Nothing is applied here: the queue shows each suggestion
// and the person accepts it (through the ordinary ledger edits) or dismisses
// it. The server has already dropped anything outside the person's own lists.

export const REVIEW_BATCH_MAX = 20;

export function useReviewSuggestions() {
  const [cfg, refreshCfg] = useAiConfig();
  const [guard, modal] = useGuard('review', cfg, refreshCfg);
  // id → { status: 'asking' } | { status: 'ready', kind, category, reason } | { status: 'none' }
  const [byId, setById] = useState({});
  const [error, setError] = useState(null);
  const on = Boolean(cfg?.enabled && cfg.features?.review);

  const suggest = useCallback((ids) => {
    const batch = ids.slice(0, REVIEW_BATCH_MAX);
    if (!batch.length) return;
    setError(null);
    setById((m) => ({ ...m, ...Object.fromEntries(batch.map((id) => [id, { status: 'asking' }])) }));
    const forget = () => setById((m) => Object.fromEntries(Object.entries(m).filter(([id]) => !batch.includes(id))));
    guard(
      () => api('/ai/review', { method: 'POST', body: { ids: batch, dryRun: true } }),
      () => api('/ai/review', { method: 'POST', body: { ids: batch } }),
    )
      .then((r) => {
        const got = new Map((r.suggestions || []).map((s) => [s.id, s]));
        setById((m) => ({ ...m, ...Object.fromEntries(batch.map((id) => [id, got.has(id) ? { status: 'ready', ...got.get(id) } : { status: 'none' }])) }));
      })
      .catch((e) => { forget(); if (!e.cancelled) setError(e.message); });
  }, [guard]);

  const dismiss = useCallback((id) => setById((m) => {
    const next = { ...m };
    delete next[id];
    return next;
  }), []);

  return { on, suggest, dismiss, byId, error, modal };
}

/** One suggestion under a review-queue row. `kindLabel(kind)` names a kind. */
export function ReviewSuggestion({ s, kindLabel, busy, onAccept, onDismiss }) {
  if (!s) return null;
  if (s.status === 'asking') return <p className="ai-review-sugg hint ai-thinking">Asking for a suggestion…</p>;
  if (s.status === 'none') {
    return (
      <p className="ai-review-sugg hint">
        No suggestion for this one.{' '}
        <button className="link-btn" onClick={(e) => { e.stopPropagation(); onDismiss(); }}>ok</button>
      </p>
    );
  }
  return (
    <div className="ai-review-sugg" onClick={(e) => e.stopPropagation()}>
      <IconSpark size={12} aria-hidden="true" />
      <span className="ai-review-what">
        <b>{kindLabel(s.kind)}</b> · <b>{catLabel(s.category)}</b>
        {s.reason && <span className="hint"> — {s.reason}</span>}
      </span>
      <button className="btn small primary" disabled={busy} onClick={onAccept}>Accept</button>
      <button className="link-btn" disabled={busy} onClick={onDismiss}>dismiss</button>
    </div>
  );
}

// ---------- Settings card ----------

const MODELS = [
  { value: 'claude-sonnet-5-5', label: 'Sonnet 5.5 — quick' },
  { value: 'claude-opus-5-5', label: 'Opus 5.5 — most thorough, slower' },
];
const pick = (v) => (MODELS.some((m) => m.value === v) ? v : 'claude-sonnet-5-5');

// Each feature's own switch, under the main one.
const FEATURE_SWITCHES = [
  ['ask', 'Ask FinStore', null],
  ['review', 'Review suggestions', 'a suggested kind and category for rows in the review queue; you accept each one'],
  ['story', 'The month in words', 'its figures are not checked'],
];

function LogEntry({ e }) {
  const [open, setOpen] = useState(false);
  let messages = [];
  try { messages = JSON.parse(e.request); } catch { /* shown raw below */ }
  return (
    <div className="ai-log-entry">
      <button className="ai-log-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        <span className={`ai-dot ${e.ok ? 'ok' : 'bad'}`} aria-label={e.ok ? 'succeeded' : 'failed'} />
        <span>{FEATURE_LABELS[e.feature] || e.feature}</span>
        <span className="hint">{e.model} · {(e.ms / 1000).toFixed(1)}s</span>
        <span className="hint" style={{ marginLeft: 'auto' }}>{parseUtc(e.created_at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</span>
      </button>
      {open && (
        <div className="ai-log-body">
          <div className="ai-msg-role">Sent to {e.destination}</div>
          {messages.length ? messages.map((m, i) => <pre key={i}><b>{m.role}:</b> {m.content}</pre>) : <pre>{e.request}</pre>}
          <div className="ai-msg-role">Came back</div>
          <pre>{e.response}</pre>
        </div>
      )}
    </div>
  );
}

export function AiCard() {
  const [cfg, refresh, setCfg] = useAiConfig();
  const [log, setLog] = useState(null);
  const [showLog, setShowLog] = useState(false);
  const [baseUrl, setBaseUrl] = useState('');
  const [askModelText, setAskModelText] = useState('');
  const [modelText, setModelText] = useState('');
  const [key, setKey] = useState('');
  const [test, setTest] = useState(null);
  const [err, setErr] = useState(null);
  const [status, recheck] = useAiStatus(Boolean(cfg?.enabled));

  useEffect(() => { if (cfg?.baseUrl) setBaseUrl(cfg.baseUrl); }, [cfg?.baseUrl]);
  useEffect(() => { if (cfg?.askModel) setAskModelText(cfg.askModel); }, [cfg?.askModel]);
  useEffect(() => { if (cfg?.model) setModelText(cfg.model); }, [cfg?.model]);
  const loadLog = () => api('/ai/log?limit=50').then(setLog).catch(() => setLog([]));
  useEffect(() => { if (showLog) loadLog(); }, [showLog]);

  if (!cfg) return null;
  if (cfg.unavailable) {
    return (
      <div className="card">
        <h3>AI</h3>
        <p className="hint">AI settings couldn't load. Reload the page; if it persists, check the server log.</p>
      </div>
    );
  }

  const save = async (patch) => {
    setErr(null);
    try { setCfg(await api('/ai/config', { method: 'PUT', body: patch })); } catch (e) { setErr(e.message); }
  };
  const runTest = async () => {
    setTest({ status: 'testing' });
    try {
      const r = await api('/ai/test', { method: 'POST' });
      setTest({ status: 'ok', text: `Connected — answered in ${(r.ms / 1000).toFixed(1)}s.` });
    } catch (e) {
      setTest({ status: 'bad', text: e.message });
    }
    if (showLog) loadLog();
  };

  return (
    <div className="card">
      <h3>AI</h3>
      <div className="row" style={{ gap: 14, margin: '4px 0 12px' }}>
        <div className="seg">
          <button className={cfg.enabled ? 'active' : ''} onClick={() => save({ enabled: true })}>On</button>
          <button className={!cfg.enabled ? 'active' : ''} onClick={() => save({ enabled: false })}>Off</button>
        </div>
        <span className="hint">Ask in ⌘K · suggestions in the review queue</span>
      </div>
      <div className="ai-switches" role="group" aria-label="AI features">
        {FEATURE_SWITCHES.map(([f, label, note]) => (
          <label key={f} className="ai-check">
            <input type="checkbox" checked={!!cfg.features?.[f]} disabled={!cfg.enabled}
              onChange={(e) => save({ features: { [f]: e.target.checked } })} />
            {label}{note && <span className="hint"> — {note}</span>}
          </label>
        ))}
      </div>
      {cfg.enabled && status?.state === 'unreachable' && <Unreachable status={status} onRetry={recheck} />}

      <p className="card-lede">
        The AI never sees your database and never does the math. FinStore computes everything here, and
        sends only what a feature needs — a question, a merchant name, a month's totals — with account
        names, card numbers, employer names and the people you pay taken out. Every request is logged
        below with exactly what was sent.
      </p>
      {isClaudeApi(cfg.baseUrl) && (
        <p className="card-lede">
          With cli-bridge, requests run on your Claude subscription. Claude itself runs on Anthropic's
          servers, so what is sent does leave this computer: turn off <b>Help improve Claude</b> at{' '}
          <a href="https://claude.ai/settings/data-privacy-controls" target="_blank" rel="noreferrer">claude.ai → Settings → Privacy</a>{' '}
          so it is kept 30 days and never trained on. For nothing to leave at all, point the address at
          a local model such as Ollama (<code>http://127.0.0.1:11434/v1</code>).
        </p>
      )}

      <div className="ai-fields">
        <label>
          <span className="hint">Address (OpenAI-compatible)</span>
          <input type="text" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)}
            onBlur={() => baseUrl !== cfg.baseUrl && save({ baseUrl }).then(recheck)} />
        </label>
        <label>
          <span className="hint">Ask FinStore</span>
          {isClaudeApi(cfg.baseUrl) ? (
            <Select value={pick(cfg.askModel)} options={MODELS} minWidth={200} onChange={(askModel) => save({ askModel })} />
          ) : (
            <input type="text" value={askModelText} onChange={(e) => setAskModelText(e.target.value)}
              onBlur={() => askModelText.trim() && askModelText !== cfg.askModel && save({ askModel: askModelText.trim() })} />
          )}
        </label>
        <label>
          <span className="hint">Suggestions &amp; the month in words</span>
          {isClaudeApi(cfg.baseUrl) ? (
            <Select value={pick(cfg.model)} options={MODELS} minWidth={200} onChange={(model) => save({ model })} />
          ) : (
            <input type="text" value={modelText} onChange={(e) => setModelText(e.target.value)}
              onBlur={() => modelText.trim() && modelText !== cfg.model && save({ model: modelText.trim() })} />
          )}
        </label>
        <label>
          <span className="hint">API key {cfg.hasKey ? '(set)' : '(optional)'}</span>
          <input type="password" value={key} placeholder={cfg.hasKey ? '••••••••' : 'only if the server asks for one'}
            onChange={(e) => setKey(e.target.value)} onBlur={() => { if (key) { save({ apiKey: key }); setKey(''); } }} />
        </label>
      </div>
      <p className="hint">
        Ask works as an agent: it looks things up with FinStore's read-only tools — totals and short lists,
        at most {12} lookups a question — and every lookup is in the log below. Any answer can be re-asked
        with Opus 5.5 for a deeper pass. Ask needs cli-bridge (the tool loop runs inside Claude Code).
      </p>

      <div className="row" style={{ gap: 10, marginTop: 12, flexWrap: 'wrap' }}>
        <button className="btn" disabled={!cfg.enabled || test?.status === 'testing'} onClick={runTest}>
          {test?.status === 'testing' ? 'Testing…' : 'Test connection'}
        </button>
        {test && test.status !== 'testing' && <span className={test.status === 'ok' ? 'hint' : 'ai-error'}>{test.text}</span>}
        {cfg.acknowledged.length > 0 && (
          <button className="link-btn" onClick={() => save({ resetAcknowledged: true })}>show the “what will be sent” previews again</button>
        )}
      </div>
      {err && <p className="ai-error">{err}</p>}

      <div className="row spread" style={{ alignItems: 'baseline', marginTop: 16 }}>
        <span style={{ fontSize: 13.5 }}>Log of everything sent</span>
        <span className="row" style={{ gap: 12 }}>
          {showLog && log?.length > 0 && (
            <button className="link-btn danger" onClick={async () => {
              setErr(null);
              try { await api('/ai/log', { method: 'DELETE' }); loadLog(); }
              catch (e) { setErr(e.message); }
            }}>clear</button>
          )}
          <button className="link-btn" onClick={() => setShowLog((v) => !v)}>{showLog ? 'hide' : 'show'}</button>
        </span>
      </div>
      {showLog && (
        <div className="ai-log">
          {log === null ? <p className="hint">Loading…</p>
            : log.length === 0 ? <p className="hint">Nothing sent yet.</p>
              : log.map((e) => <LogEntry key={e.id} e={e} />)}
          <p className="hint">Kept on this computer only; the newest 300 requests.</p>
        </div>
      )}
    </div>
  );
}
