import React, { useEffect, useState } from 'react';
import { api, fmtCompact } from './api.js';
import { Chip } from './ui.jsx';
import Select from './select.jsx';

// The securities master, editable: what FinStore takes each holding to be.
//
// Every figure on the look-through view and in target allocation rests on
// this table — a fund's class, its region, what it charges, which market it
// holds — so it is shown plainly, one row per security, and each cell can be
// corrected where it stands. A correction is the person's word and outlives
// every sync; "reset" hands the row back to the seeds or the feed. The server
// (server/securities.js) validates; this file only sends what was changed.

const SOURCE_LABEL = { seeded: 'FinStore’s list', plaid: 'from its type', user: 'set by you' };

function RatioInput({ value, onCommit }) {
  const [draft, setDraft] = useState(value ?? '');
  useEffect(() => { setDraft(value ?? ''); }, [value]);
  const commit = () => {
    const v = String(draft).trim();
    const next = v === '' ? null : Number(v);
    if (next === value || (v !== '' && !Number.isFinite(next))) { setDraft(value ?? ''); return; }
    onCommit(next);
  };
  return (
    <input type="text" inputMode="decimal" value={draft} placeholder="—" style={{ width: 64, textAlign: 'right' }}
      aria-label="Expense ratio, percent a year"
      onChange={(e) => setDraft(e.target.value)} onBlur={commit}
      onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }} />
  );
}

export default function SecuritiesEditor({ onChanged }) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(null);

  const load = () => api('/securities').then(setData).catch((e) => setErr(e.message));
  useEffect(() => { load(); }, []);

  if (!data) return err ? <div className="card"><h3>Securities</h3><p className="hint" style={{ color: 'var(--bad-text)' }}>{err}</p></div> : null;
  if (!data.securities.length) return null;

  const save = async (key, patch) => {
    setBusy(key);
    setErr(null);
    try {
      await api(`/securities/${encodeURIComponent(key)}`, { method: 'PUT', body: patch });
      await load();
      onChanged?.();
    } catch (e) { setErr(e.message); } finally { setBusy(null); }
  };
  const reset = async (key) => {
    setBusy(key);
    setErr(null);
    try {
      await api(`/securities/${encodeURIComponent(key)}`, { method: 'DELETE' });
      await load();
      onChanged?.();
    } catch (e) { setErr(e.message); } finally { setBusy(null); }
  };

  const classOpts = [{ value: null, label: 'Not classified' }, ...data.classes.map((c) => ({ value: c.key, label: c.label }))];
  const regionOpts = [{ value: null, label: '—' }, ...data.regions.map((r) => ({ value: r.key, label: r.label }))];
  const ltOpts = [{ value: null, label: 'None' }, ...data.lookThrough.map((g) => ({ value: g.key, label: g.label }))];

  return (
    <div className="card">
      <div className="row spread">
        <h3>Securities</h3>
        {data.unclassified > 0
          ? <Chip tone="down">{data.unclassified} of {data.held} not classified</Chip>
          : <Chip tone="up">all {data.held} classified</Chip>}
      </div>
      <p className="hint" style={{ marginBottom: 10 }}>Your changes are used everywhere and outlive every sync.</p>
      <div style={{ overflowX: 'auto' }}>
        <table className="tx">
          <thead>
            <tr>
              <th>Security</th><th>Class</th><th>Region</th>
              <th style={{ textAlign: 'right' }}>Fee %/yr</th><th>Holds</th><th>Employer</th><th>Source</th>
            </tr>
          </thead>
          <tbody>
            {data.securities.map((s) => (
              <tr key={s.key} style={busy === s.key ? { opacity: 0.6 } : null}>
                <td>
                  <b>{s.ticker || s.name || s.key}</b>
                  {s.ticker && s.name && <div className="sub">{s.name}</div>}
                  <div className="sub">{Object.entries(s.held).map(([c, v]) => fmtCompact(v, c)).join(' · ')}</div>
                </td>
                <td><Select value={s.assetClass} minWidth={150} options={classOpts} onChange={(v) => save(s.key, { assetClass: v })} /></td>
                <td><Select value={s.region} minWidth={110} options={regionOpts} onChange={(v) => save(s.key, { region: v })} /></td>
                <td className="num"><RatioInput value={s.expenseRatio} onCommit={(v) => save(s.key, { expenseRatio: v })} /></td>
                <td><Select value={s.lookThrough} minWidth={150} options={ltOpts} onChange={(v) => save(s.key, { lookThrough: v })} /></td>
                <td>
                  <input type="checkbox" checked={s.employerStock} aria-label={`${s.ticker || s.name} is my employer's stock`}
                    onChange={(e) => save(s.key, { employerStock: e.target.checked })} />
                </td>
                <td>
                  <span className="sub">{SOURCE_LABEL[s.source] || s.source}</span>
                  {s.source === 'user' && <button className="link-btn" onClick={() => reset(s.key)}> reset</button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {err && <p className="hint" style={{ color: 'var(--bad-text)' }}>{err}</p>}
    </div>
  );
}
