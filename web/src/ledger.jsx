import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api, fmtMoneyExact, catPath } from './api.js';
import { useCategoryOptions } from './categories.jsx';
import Select from './select.jsx';
import { fmtDateShort, Loading, Empty, ErrorState, Info } from './ui.jsx';
import { useReviewSuggestions, ReviewSuggestion, REVIEW_BATCH_MAX } from './ai.jsx';

// Editing the ledger: what a row is (its kind), its name, a note, leaving it
// out, splitting it — and the review queue, the rows FinStore wasn't sure of.
// The server decides everything (server/classify.js, server/ledger.js); these
// only ask and send.

export const KIND_LABELS = {
  spend: 'Spending', income: 'Income', transfer: 'Transfer', card_payment: 'Card payment',
  refund: 'Refund', reimbursement: 'Paid back', investment: 'Investing', ignore: 'Ignored',
};
const KIND_HINTS = {
  spend: 'Money gone: counts in spending and budgets.',
  income: 'Pay and the like: counts as money in.',
  transfer: 'Between your own accounts: counts as neither.',
  card_payment: 'Paying a card: the purchases already counted.',
  refund: 'Money back from a shop: nets against its category.',
  reimbursement: 'A person paying you back: neither income nor spending.',
  investment: 'Into or out of an investment account.',
  ignore: 'Not counted anywhere.',
};
export const kindOptions = Object.entries(KIND_LABELS).map(([value, label]) => ({ value, label }));

export const txLabel = (t) => t.display_name || t.merchant || t.name;

// The chip a row shows when it isn't plain spending — the one fact that
// explains why a row is or isn't in a total.
export function KindChip({ t }) {
  if (t.excluded) return <span className="chip kind-chip muted" title="Left out of every total">left out</span>;
  if (!t.kind || t.kind === 'spend') return null;
  const why = t.kind_source === 'user' ? 'You marked this' : t.kind_source === 'rule' ? 'A rule marks this' : 'FinStore reads this';
  return <span className={`chip kind-chip kind-${t.kind}`} title={`${why} as ${KIND_LABELS[t.kind]}. ${KIND_HINTS[t.kind] || ''}`}>{KIND_LABELS[t.kind]}</span>;
}

function useAction(onDone) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const run = useCallback(async (fn) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
      onDone?.();
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }, [onDone]);
  return { busy, err, run };
}

function SplitEditor({ tx, onDone, onCancel }) {
  const total = Math.abs(tx.amount);
  const options = useCategoryOptions({ current: tx.subcategory || tx.category || 'OTHER' });
  const [parts, setParts] = useState([
    { amount: '', category: tx.subcategory || tx.category || 'OTHER' },
    { amount: '', category: tx.subcategory || tx.category || 'OTHER' },
  ]);
  const { busy, err, run } = useAction(onDone);
  const filled = parts.reduce((s, p) => s + (Number(p.amount) || 0), 0);
  const left = Math.round((total - filled) * 100) / 100;
  const set = (i, patch) => setParts(parts.map((p, j) => (i === j ? { ...p, ...patch } : p)));
  return (
    <div className="tx-split">
      {parts.map((p, i) => (
        <div className="row" key={i} style={{ gap: 8, marginBottom: 6 }}>
          <input type="number" min="0" step="0.01" placeholder="0.00" aria-label={`Part ${i + 1} amount`}
            value={p.amount} onChange={(e) => set(i, { amount: e.target.value })} style={{ width: 110 }} />
          <Select value={p.category} onChange={(v) => set(i, { category: v })} minWidth={170} options={options} />
          {parts.length > 2 && <button className="link-btn" onClick={() => setParts(parts.filter((_, j) => j !== i))}>remove</button>}
        </div>
      ))}
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        {parts.length < 10 && <button className="link-btn" onClick={() => setParts([...parts, { amount: left > 0 ? String(left) : '', category: tx.subcategory || tx.category || 'OTHER' }])}>add a part</button>}
        <span className="hint">{left === 0 ? 'Adds up.' : left > 0 ? `${fmtMoneyExact(left, tx.currency)} left to place` : `${fmtMoneyExact(-left, tx.currency)} too much`}</span>
      </div>
      <div className="row" style={{ gap: 8, marginTop: 8 }}>
        <button className="btn primary" disabled={busy || left !== 0 || !parts.every((p) => Number(p.amount) >= 0.01)}
          onClick={() => run(() => api(`/transactions/${encodeURIComponent(tx.id)}/split`, { method: 'POST', body: { parts: parts.map((p) => ({ amount: Number(p.amount), category: p.category })) } }))}>
          Split
        </button>
        <button className="link-btn" onClick={onCancel}>cancel</button>
      </div>
      {err && <p className="hint bad">{err}</p>}
    </div>
  );
}

// Everything about one row, opened from its name.
export function TxEditor({ tx, onDone, onClose }) {
  const [kind, setKind] = useState(tx.kind || 'spend');
  const [name, setName] = useState(tx.display_name || '');
  const [note, setNote] = useState(tx.note || '');
  const [splitting, setSplitting] = useState(false);
  const { busy, err, run } = useAction(onDone);
  const id = encodeURIComponent(tx.id);
  const isPart = !!tx.split_of;
  const isSplit = !!tx.excluded && !isPart && tx.has_parts;
  const patch = (body) => run(() => api(`/transactions/${id}`, { method: 'PATCH', body }));

  if (splitting) return <SplitEditor tx={tx} onDone={onDone} onCancel={() => setSplitting(false)} />;
  return (
    <div className="tx-editor">
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <span className="hint" style={{ minWidth: 64 }}>This is</span>
        <Select value={kind} onChange={setKind} minWidth={150} options={kindOptions} />
        <button className="btn small primary" disabled={busy} onClick={() => patch({ kind, scope: 'merchant' })}>Every time from here</button>
        <button className="btn small" disabled={busy} onClick={() => patch({ kind })}>Just this one</button>
        {tx.kind_source === 'user' && <button className="link-btn" disabled={busy} onClick={() => patch({ kind: 'auto' })}>let FinStore decide</button>}
      </div>
      <p className="hint" style={{ margin: '2px 0 8px 72px' }}>{KIND_HINTS[kind]}</p>

      <div className="row" style={{ gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
        <span className="hint" style={{ minWidth: 64 }}>Call it</span>
        <input type="text" value={name} maxLength={80} placeholder={tx.merchant || tx.name} onChange={(e) => setName(e.target.value)} style={{ minWidth: 200 }} />
        <button className="btn small" disabled={busy || name === (tx.display_name || '')}
          onClick={() => run(() => api(`/transactions/${id}/rename`, { method: 'POST', body: { name, scope: 'merchant' } }))}>
          {name ? 'Rename everywhere' : 'Use the bank’s name'}
        </button>
      </div>

      <div className="row" style={{ gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
        <span className="hint" style={{ minWidth: 64 }}>Note</span>
        <input type="text" value={note} maxLength={500} placeholder="Anything to remember" onChange={(e) => setNote(e.target.value)} style={{ flex: 1, minWidth: 200 }} />
        <button className="btn small" disabled={busy || note === (tx.note || '')} onClick={() => patch({ note: note || null })}>Save note</button>
      </div>

      <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
        {!isPart && !isSplit && (
          <button className="link-btn" disabled={busy} onClick={() => patch({ excluded: !tx.excluded })}>
            {tx.excluded ? 'Count it again' : 'Leave it out of every total'}
          </button>
        )}
        {!isPart && !tx.pending && !tx.excluded && <button className="link-btn" onClick={() => setSplitting(true)}>Split it</button>}
        {isSplit && <button className="link-btn" disabled={busy} onClick={() => run(() => api(`/transactions/${id}/split`, { method: 'DELETE' }))}>Undo the split</button>}
        {String(tx.id).startsWith('manual-') && (
          <button className="link-btn bad" disabled={busy} onClick={() => run(() => api(`/transactions/${id}`, { method: 'DELETE' }))}>Delete</button>
        )}
        <span style={{ flex: 1 }} />
        <button className="link-btn" onClick={onClose}>close</button>
      </div>
      {isPart && <p className="hint">Part of a split charge. Undo the split from the original row.</p>}
      {err && <p className="hint bad">{err}</p>}
    </div>
  );
}

// ---------- review queue ----------
// One row at a time with the keyboard, or by clicking: what FinStore wasn't
// sure of, newest first. Each answer can be "every time from here", which
// becomes a rule and empties the queue of that merchant for good.
const KEYS = [
  ['Enter', 'looks right', 'ok'],
  ['s', 'spending', 'spend'],
  ['t', 'transfer', 'transfer'],
  ['i', 'income', 'income'],
  ['b', 'paid back', 'reimbursement'],
  ['c', 'card payment', 'card_payment'],
  ['x', 'leave out', 'exclude'],
];
// A split that no longer adds up is answered by fixing the split, not by a kind.
const keysFor = (t) => (t?.review_reason === 'split_mismatch' ? [] : KEYS);

export function ReviewQueue({ onChanged, refreshKey, onOpen = null }) {
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  const [focus, setFocus] = useState(0);
  const [always, setAlways] = useState(false);
  const [reload, setReload] = useState(0);
  const { busy, err, run } = useAction(() => { setReload((n) => n + 1); onChanged?.(); });
  const list = useRef(null);
  // AI suggestions (off unless switched on in Settings → AI). A suggestion is
  // only shown; accepting it is the same two edits a person makes by hand.
  const ai = useReviewSuggestions();

  useEffect(() => {
    api('/review-queue').then((d) => { setData(d); setFailed(false); }).catch(() => setFailed(true));
  }, [reload, refreshKey]);
  useEffect(() => { if (data && focus >= data.rows.length) setFocus(Math.max(0, data.rows.length - 1)); }, [data, focus]);

  const decide = useCallback((t, action) => {
    const id = encodeURIComponent(t.id);
    if (action === 'exclude') return run(() => api(`/transactions/${id}`, { method: 'PATCH', body: { excluded: true, kind: 'ok' } }));
    return run(() => api(`/transactions/${id}`, { method: 'PATCH', body: { kind: action, scope: always && action !== 'ok' ? 'merchant' : 'one' } }));
  }, [always, run]);

  const canSuggest = (t) => ai.on && keysFor(t).length > 0 && !ai.byId[t.id];
  const accept = useCallback((t, s) => run(async () => {
    const id = encodeURIComponent(t.id);
    if (s.category !== (t.subcategory || t.category)) {
      await api(`/transactions/${id}/category`, { method: 'POST', body: { category: s.category, scope: 'one' } });
    }
    await api(`/transactions/${id}`, { method: 'PATCH', body: { kind: s.kind, scope: 'one' } });
    ai.dismiss(t.id);
  }), [run, ai]);

  const onKey = (e) => {
    if (!data?.rows.length || busy || e.target.tagName === 'INPUT' || e.metaKey || e.ctrlKey || e.altKey) return;
    const t = data.rows[focus];
    if (e.key === 'ArrowDown' || e.key === 'j') { setFocus(Math.min(focus + 1, data.rows.length - 1)); e.preventDefault(); return; }
    if (e.key === 'ArrowUp' || e.key === 'k') { setFocus(Math.max(focus - 1, 0)); e.preventDefault(); return; }
    if (e.key === 'a') { setAlways(!always); e.preventDefault(); return; }
    if (e.key === 'o' && onOpen && t) { onOpen(t); e.preventDefault(); return; }
    if (e.key === 'g' && t && canSuggest(t)) { ai.suggest([t.id]); e.preventDefault(); return; }
    const hit = keysFor(t).find(([k]) => k === e.key);
    if (hit) { decide(t, hit[2]); e.preventDefault(); }
  };

  if (failed) return <div className="card"><ErrorState what="The review queue" onRetry={() => setReload((n) => n + 1)} /></div>;
  if (!data) return <div className="card"><Loading /></div>;
  if (!data.rows.length) {
    return (
      <div className="card">
        <Empty>
          Nothing to review.{' '}
          <Info>Payments to people, transfers with no other side, vague categories and first visits to a merchant land here.</Info>
        </Empty>
      </div>
    );
  }
  const suggestable = data.rows.filter(canSuggest).slice(0, REVIEW_BATCH_MAX);
  return (
    <div className="card review-queue" tabIndex={0} ref={list} onKeyDown={onKey} aria-label="Review queue">
      <div className="row spread" style={{ flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
        <h3 style={{ margin: 0 }}>{data.total} to look at</h3>
        <span className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
          {ai.on && suggestable.length > 0 && (
            <button className="btn small" disabled={busy} onClick={() => ai.suggest(suggestable.map((t) => t.id))}>
              Suggest for {suggestable.length === 1 ? 'this one' : `these ${suggestable.length}`}
            </button>
          )}
          <label className="hint" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <input type="checkbox" checked={always} onChange={(e) => setAlways(e.target.checked)} />
            apply to every row from the same merchant (a)
          </label>
        </span>
      </div>
      <p className="hint" style={{ marginBottom: 10 }}>
        Click a row or use ↑/↓, then {KEYS.map(([k, label]) => <span key={k}><kbd>{k}</kbd> {label} </span>)}
        {ai.on && <span><kbd>g</kbd> suggest </span>}
        {ai.on && (
          <Info label="About suggestions">
            The AI sees each row's description (people's names taken out), amount, direction and kind of
            account, plus your categories. It suggests; nothing changes until you accept. Up to {REVIEW_BATCH_MAX} rows at a time.
          </Info>
        )}
      </p>
      {ai.error && <p className="hint bad" role="alert">{ai.error}</p>}
      {data.rows.map((t, i) => (
        <div key={t.id} className={`review-row${i === focus ? ' focus' : ''}`} onClick={() => { setFocus(i); list.current?.focus(); }}>
          <div className="tx-line">
            <span className="tx-main">
              <span className="name ellipsis" title={t.name}>{t.label}</span>
              <span className="sub">{fmtDateShort(t.date)} · {t.account_label} · {data.reasons[t.review_reason] || t.review_reason}</span>
            </span>
            <span className="chip">{KIND_LABELS[t.kind] || t.kind}</span>
            <span className={`num tx-amt${t.amount < 0 ? ' pos' : ''}`}>{t.amount < 0 ? `+${fmtMoneyExact(-t.amount, t.currency)}` : fmtMoneyExact(t.amount, t.currency)}</span>
          </div>
          {i === focus && !keysFor(t).length && (
            <p className="hint" style={{ padding: '0 0 10px' }}>
              The bank changed this charge's amount after you split it. Find it under All transactions to split it again or undo the split.
            </p>
          )}
          {i === focus && keysFor(t).length > 0 && (
            <div className="row" style={{ gap: 6, flexWrap: 'wrap', padding: '0 0 10px' }}>
              {KEYS.map(([k, label, action]) => (
                <button key={k} className={`btn small${action === 'ok' ? ' primary' : ''}`} disabled={busy} onClick={(e) => { e.stopPropagation(); decide(t, action); }}>{label}</button>
              ))}
              {canSuggest(t) && <button className="link-btn" onClick={(e) => { e.stopPropagation(); ai.suggest([t.id]); }}>suggest (g)</button>}
              {onOpen && <button className="link-btn" onClick={(e) => { e.stopPropagation(); onOpen(t); }}>more (o)</button>}
            </div>
          )}
          <ReviewSuggestion
            s={ai.byId[t.id]} busy={busy}
            kindLabel={(k) => KIND_LABELS[k] || k}
            onAccept={() => accept(t, ai.byId[t.id])}
            onDismiss={() => ai.dismiss(t.id)}
          />
          {i === focus && !keysFor(t).length && onOpen && (
            <div style={{ padding: '0 0 10px' }}>
              <button className="link-btn" onClick={(e) => { e.stopPropagation(); onOpen(t); }}>Open it (o)</button>
            </div>
          )}
        </div>
      ))}
      {err && <p className="hint bad">{err}</p>}
      {ai.modal}
    </div>
  );
}

// ---------- adding one by hand ----------
export function AddTransaction({ accounts, onDone }) {
  const [open, setOpen] = useState(false);
  const options = useCategoryOptions();
  const [form, setForm] = useState({ account_id: '', date: '', name: '', amount: '', direction: 'out', category: '' });
  const { busy, err, run } = useAction(() => { setOpen(false); setForm({ ...form, name: '', amount: '' }); onDone?.(); });
  if (!accounts.length) return null;
  if (!open) return <button className="btn small" onClick={() => setOpen(true)}>Add one by hand</button>;
  const set = (k) => (v) => setForm({ ...form, [k]: v?.target ? v.target.value : v });
  return (
    <div className="card tx-add">
      <h3>
        Add a transaction{' '}
        <Info>For cash and accounts you added yourself. Bank-fed accounts bring their own rows.</Info>
      </h3>
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <Select value={form.account_id} onChange={set('account_id')} minWidth={170}
          options={[{ value: '', label: 'Which account?' }, ...accounts]} />
        <input type="date" value={form.date} onChange={set('date')} aria-label="Date" />
        <input type="text" value={form.name} placeholder="What it was" maxLength={120} onChange={set('name')} />
        <div className="seg">
          {[['out', 'Spent'], ['in', 'Received']].map(([v, l]) => (
            <button key={v} className={form.direction === v ? 'active' : ''} onClick={() => set('direction')(v)}>{l}</button>
          ))}
        </div>
        <input type="number" min="0" step="0.01" value={form.amount} placeholder="0.00" onChange={set('amount')} style={{ width: 110 }} aria-label="Amount" />
        <Select value={form.category} onChange={set('category')} minWidth={160}
          options={[{ value: '', label: 'Category' }, ...options]} />
      </div>
      <div className="row" style={{ gap: 8, marginTop: 10 }}>
        <button className="btn primary" disabled={busy || !form.account_id || !form.date || !form.name || !form.amount}
          onClick={() => run(() => api('/transactions', { method: 'POST', body: { ...form, account_id: Number(form.account_id), amount: Number(form.amount), category: form.category || null } }))}>
          Add
        </button>
        <button className="link-btn" onClick={() => setOpen(false)}>cancel</button>
      </div>
      {err && <p className="hint bad">{err}</p>}
    </div>
  );
}

// What a rule does, in a sentence: "Starbucks, over $5, money out → Food & drink, called Coffee".
// Thresholds are written exactly, in the currency of the rule's account, else
// of the rows it matches (GET /api/rules), else `fallback` (the home currency).
export function describeRule(r, accountName = () => null, accountCurrency = () => null, fallback = 'USD') {
  const cur = (r.account_id != null && accountCurrency(r.account_id)) || r.currency || fallback;
  const amt = (n) => fmtMoneyExact(n, cur);
  const when = [];
  if (r.amount_min != null && r.amount_max != null) when.push(`${amt(r.amount_min)}–${amt(r.amount_max)}`);
  else if (r.amount_min != null) when.push(`${amt(r.amount_min)} or more`);
  else if (r.amount_max != null) when.push(`up to ${amt(r.amount_max)}`);
  if (r.direction) when.push(r.direction === 'out' ? 'money out' : 'money in');
  if (r.account_id != null) when.push(`on ${accountName(r.account_id) || 'one account'}`);
  const does = [];
  if (r.category) does.push(catPath(r.category));
  if (r.set_kind) does.push(KIND_LABELS[r.set_kind] || r.set_kind);
  if (r.set_name) does.push(`called “${r.set_name}”`);
  const scope = r.match_type === 'merchant' ? 'every charge' : 'one transaction';
  return `${scope}${when.length ? `, ${when.join(', ')}` : ''} → ${does.join(', ')}`;
}
