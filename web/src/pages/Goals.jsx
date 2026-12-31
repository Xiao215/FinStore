import React, { useEffect, useState } from 'react';
import { api, fmtMoney } from '../api.js';
import Select from '../select.jsx';
import { ProgressBar, Chip, MoneyInput, Field, Loading, ErrorState, fmtDate } from '../ui.jsx';
import { IconPlus, IconTrash, IconTarget } from '../icons.jsx';
import { useToast } from '../toast.jsx';

// Goals: a number you're aiming at, with progress read live from the accounts
// behind it. Its own page now rather than a tab beside budgets — a monthly
// ceiling and a five-year target are different horizons, and the person
// checking on a down payment isn't in the middle of a month's spending.

function GoalCard({ g, onDelete, onEdit }) {
  const { currency } = g;
  const [editing, setEditing] = useState(false);
  const tone = g.reached ? 'good' : g.deadline?.onTrack === false ? 'warn' : 'brand';
  return (
    <div className={`card goal-card${g.reached ? ' reached' : ''}`}>
      <div className="row spread" style={{ alignItems: 'flex-start' }}>
        <div style={{ minWidth: 0 }}>
          <div className="goal-name">{g.name}</div>
          <div className="sub" style={{ marginLeft: 0 }}>
            {g.label}{g.target_date ? ` · by ${fmtDate(g.target_date)}` : ''}
          </div>
        </div>
        <div className="row" style={{ gap: 6 }}>
          {g.reached && <Chip tone="up">reached</Chip>}
          {!g.reached && g.deadline?.onTrack === true && <Chip tone="up">on track</Chip>}
          {!g.reached && g.deadline?.onTrack === false && <Chip tone="down">behind</Chip>}
          <button className="icon-btn" title="Delete goal" aria-label={`Delete ${g.name}`} onClick={() => onDelete(g)}><IconTrash size={14} /></button>
        </div>
      </div>

      <div className="goal-figures">
        <span className="stat-value">{fmtMoney(g.current, currency, 0)}</span>
        <span className="of-total">
          {g.direction === 'down'
            ? (g.target > 0 ? `left · target ${fmtMoney(g.target, currency, 0)}` : 'left to clear')
            : `of ${fmtMoney(g.target, currency, 0)}`}
        </span>
      </div>
      <ProgressBar pct={g.pct} tone={tone} height={9} />

      <div className="goal-foot">
        <span className="hint">
          {g.reached
            ? 'Done — leave it here as a record, or delete it.'
            : g.direction === 'down'
              ? `started at ${fmtMoney(g.start, currency, 0)}`
              : `${fmtMoney(g.remaining, currency, 0)} to go`}
        </span>
        <span className="hint">{Math.round(g.pct)}%</span>
      </div>

      {!g.reached && (
        <div className="goal-pace">
          {g.perMonth != null && g.perMonth > 0 ? (
            <>
              Moving {fmtMoney(g.perMonth, currency, 0)} a month over the last {g.trendDays} days
              {g.projectedDate ? ` — that pace arrives ${fmtDate(g.projectedDate)}` : ' — too slow to put a date on'}.
            </>
          ) : g.kind === 'custom' ? (
            editing ? (
              <span className="row" style={{ gap: 8 }}>
                Stands at
                <MoneyInput value={g.manual_value} currency={currency} width={120}
                  onCommit={async (v) => { if (await onEdit(g, v)) setEditing(false); }} />
                <button className="link-btn" onClick={() => setEditing(false)}>cancel</button>
              </span>
            ) : (
              <>Tracked by hand. <button className="link-btn" onClick={() => setEditing(true)}>Update the amount</button> when it changes.</>
            )
          ) : (
            <>Not moving toward this one yet over the last {g.trendDays || 0} days.</>
          )}
          {g.deadline?.onTrack === false && g.deadline.requiredPerMonth != null && (
            <> Hitting {fmtDate(g.deadline.date)} needs {fmtMoney(g.deadline.requiredPerMonth, currency, 0)} a month.</>
          )}
        </div>
      )}
    </div>
  );
}

function GoalForm({ kinds, accounts, currency, onCreate, onCancel }) {
  const [f, setF] = useState({
    name: '', kind: 'cash', target: '', target_date: '',
    account_id: accounts[0] ? String(accounts[0].id) : '', manual_value: '',
  });
  const [err, setErr] = useState(null);
  const up = (k) => (v) => setF((s) => ({ ...s, [k]: v }));

  const submit = async () => {
    try {
      setErr(null);
      if (!f.name.trim()) return setErr('Give the goal a name.');
      if (f.target === '' || f.target == null || !Number.isFinite(Number(f.target))) {
        return setErr('Enter a target amount.');
      }
      if (f.kind === 'account' && !f.account_id) return setErr('Choose an account to track.');
      await onCreate({
        ...f,
        name: f.name.trim(),
        currency,
        target: Number(f.target),
        account_id: f.kind === 'account' ? Number(f.account_id) : null,
        manual_value: f.kind === 'custom' ? Number(f.manual_value || 0) : null,
        target_date: f.target_date || null,
      });
    } catch (e) { setErr(e.message); }
  };

  return (
    <div className="card">
      <h3>New goal</h3>
      <div className="form-grid">
        <Field label="What is it?">
          <input type="text" value={f.name} placeholder="Emergency fund" onChange={(e) => up('name')(e.target.value)} />
        </Field>
        <Field label="Tracked from" hint={f.kind === 'custom' ? 'Nothing FinStore can see — you keep the number current.' : 'Read live from your accounts.'}>
          <Select value={f.kind} onChange={up('kind')} minWidth={190}
            options={kinds.map((k) => ({ value: k.key, label: k.label }))} />
        </Field>
        {f.kind === 'account' && (
          <Field label="Which account">
            <Select value={f.account_id} onChange={up('account_id')} minWidth={220}
              options={accounts.map((a) => ({ value: String(a.id), label: `${a.institution_name} · ${a.name}` }))} />
          </Field>
        )}
        <Field label="Target amount" hint={f.kind === 'debt' ? 'Zero means clear it entirely.' : null}>
          <MoneyInput value={f.target} currency={currency} onCommit={(v) => up('target')(v ?? '')} width={130} />
        </Field>
        {f.kind === 'custom' && (
          <Field label="Where it stands now">
            <MoneyInput value={f.manual_value} currency={currency} onCommit={(v) => up('manual_value')(v ?? '')} width={130} />
          </Field>
        )}
        <Field label="By when" hint="Optional — adds a pace to hold you to.">
          <input type="date" value={f.target_date} onChange={(e) => up('target_date')(e.target.value)} />
        </Field>
      </div>
      {err && <p className="hint" style={{ color: 'var(--bad-text)', marginTop: 8 }}>{err}</p>}
      <div className="row" style={{ gap: 10, marginTop: 14 }}>
        <button className="btn primary" onClick={submit}>Create goal</button>
        <button className="btn" onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

function GoalList({ currency }) {
  const [data, setData] = useState(null);
  const [adding, setAdding] = useState(false);
  const [err, setErr] = useState(null);
  const toast = useToast();

  const [failed, setFailed] = useState(null);
  const load = () => api(`/goals?currency=${currency}`).then((d) => { setFailed(null); setData(d); }).catch(setFailed);
  useEffect(() => {
    let live = true;
    api(`/goals?currency=${currency}`)
      .then((d) => { if (live) { setFailed(null); setData(d); } })
      .catch((e) => { if (live) setFailed(e); });
    return () => { live = false; };
  }, [currency]);
  if (failed && !data) return <div className="card"><ErrorState what="Goals" error={failed} onRetry={load} /></div>;
  if (!data) return <Loading what="goals" />;

  const create = async (body) => {
    await api('/goals', { method: 'POST', body });
    setAdding(false);
    load();
  };
  // Deleting does it and offers it back, rather than asking first: a goal is a
  // handful of fields, so undo is just creating it again.
  const remove = async (g) => {
    try {
      await api(`/goals/${g.id}`, { method: 'DELETE' });
      load();
      toast(`Deleted "${g.name}".`, {
        undo: async () => {
          try {
            const { name, kind, target, currency: cur, target_date, account_id, manual_value, note, baseline } = g;
            await api('/goals', { method: 'POST', body: { name, kind, target, currency: cur, target_date, account_id, manual_value, note, baseline } });
            load();
          } catch (e) { toast(e.message || 'Could not restore goal.', { tone: 'bad' }); }
        },
      });
    } catch (e) {
      toast(e.message || 'Could not delete goal.', { tone: 'bad' });
    }
  };
  const edit = async (g, value) => {
    setErr(null);
    try {
      await api(`/goals/${g.id}`, { method: 'PATCH', body: { manual_value: value } });
    } catch (e) {
      setErr(e.message);
      return false;
    }
    load();
    return true;
  };

  return (
    <>
      <div className="row spread" style={{ marginBottom: 16 }}>
        <span className="hint">{data.goals.length ? 'Progress is read from your accounts.' : ''}</span>
        {!adding && <button className="btn" onClick={() => setAdding(true)}><IconPlus size={13} style={{ verticalAlign: '-2px', marginRight: 5 }} />New goal</button>}
      </div>

      {adding && <GoalForm kinds={data.kinds} accounts={data.accounts} currency={currency} onCreate={create} onCancel={() => setAdding(false)} />}

      {!data.goals.length && !adding && (
        <div className="card">
          <h3><IconTarget size={14} style={{ verticalAlign: '-2px', marginRight: 6, opacity: 0.7 }} />No goals yet</h3>
          <p className="hint">Start from one of these, built from where you stand, or write your own.</p>
          <div className="sugg-grid" style={{ marginTop: 14 }}>
            {data.suggestions.map((s) => (
              <button className="sugg clickable" key={s.kind + s.name}
                onClick={() => create({ ...s, currency }).catch((e) => toast(e.message || 'Could not create goal.', { tone: 'bad' }))}>
                {/* Built from where you stand: the name can carry a figure, and why always does. */}
                <span className={`name${/\d/.test(s.name) ? ' money' : ''}`}>{s.name}</span>
                <span className="amt">{fmtMoney(s.target, currency, 0)}</span>
                <span className="hint money">{s.why}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {err && <p className="hint" style={{ color: 'var(--bad-text)', marginBottom: 10 }}>{err}</p>}
      <div className="goal-grid">
        {data.goals.map((g) => <GoalCard key={g.id} g={g} onDelete={remove} onEdit={edit} />)}
      </div>
    </>
  );
}


// The goals themselves, for a page that has its own title (Plan → Goals).
export function GoalsSection({ currency, refreshKey }) {
  return <GoalList key={`${currency}-${refreshKey}`} currency={currency} />;
}
