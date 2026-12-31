import React, { useEffect, useState } from 'react';
import { api, fmtMoney, fmtMoneyExact, fmtCompact, catLabel } from './api.js';
import { NetWorthChart, Windowed } from './charts.jsx';
import { InstLogo } from './icons.jsx';
import { Chip, Field, Loading, ErrorState, Empty, fmtDate, fmtDateShort, Info } from './ui.jsx';
import Select from './select.jsx';
import { useToast } from './toast.jsx';

// One account's own page (Wealth → Net worth → a row): its balance over time,
// what happened in it lately, and its settings. Everything comes from
// GET /api/accounts/:id/detail; the settings are written through the same
// PATCH /api/accounts/:id the rest of the app uses, and closing through
// PATCH /api/accounts/:id/closed.


const ROLE_LABELS = {
  spending: 'Spending', savings: 'Savings', investment: 'Investing', retirement: 'Retirement',
  credit: 'Credit card', loan: 'Loan', asset: 'Something you own',
};
const FLOW_LABELS = {
  contribution: 'Money in', withdrawal: 'Money out', internal_transfer: 'Moved inside', in_kind: 'Shares moved',
  rollover_conversion: 'Rollover', income: 'Income', fee: 'Fee', trade: 'Trade',
};

const signed = (n, cur, fmt = fmtMoney) => `${n >= 0 ? '+' : '−'}${fmt(Math.abs(n), cur)}`;

function Settings({ d, onChanged }) {
  const toast = useToast();
  const a = d.account;
  const [alias, setAlias] = useState(a.alias || '');
  const [busy, setBusy] = useState(false);
  useEffect(() => { setAlias(a.alias || ''); }, [a.alias]);

  const patch = async (body, done) => {
    setBusy(true);
    try {
      await api(`/accounts/${a.id}`, { method: 'PATCH', body });
      if (done) toast(done);
      onChanged();
    } catch (e) {
      toast(e.message || 'Could not change that.', { tone: 'bad' });
    } finally { setBusy(false); }
  };
  const setClosed = async (closed) => {
    setBusy(true);
    try {
      await api(`/accounts/${a.id}/closed`, { method: 'PATCH', body: { closed } });
      toast(closed ? `${a.label} marked closed.` : `${a.label} reopened.`, {
        undo: async () => { await api(`/accounts/${a.id}/closed`, { method: 'PATCH', body: { closed: !closed } }); onChanged(); },
      });
      onChanged();
    } catch (e) {
      toast(e.message || 'Could not change that.', { tone: 'bad' });
    } finally { setBusy(false); }
  };
  const saveAlias = () => {
    const next = alias.trim();
    if (next === (a.alias || '')) return;
    patch({ alias: next || null }, next ? `Shown as “${next}”.` : 'Nickname cleared.');
  };

  const roleOptions = [
    { value: 'auto', label: `Automatic${a.roleSource !== 'user' && a.role ? ` (${ROLE_LABELS[a.role] || a.role})` : ''}` },
    ...d.settings.roles.map((r) => ({ value: r, label: ROLE_LABELS[r] || r })),
  ];

  return (
    <div className="card">
      <h3>Settings</h3>
      <div className="form-grid">
        <Field label="Nickname">
          <input type="text" value={alias} maxLength={60} placeholder={a.name} disabled={busy}
            onChange={(e) => setAlias(e.target.value)} onBlur={saveAlias}
            onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') setAlias(a.alias || ''); }} />
        </Field>
        <Field label={<>Role<Info>What the money here is for. It decides how transfers to and from this account are read, and which totals it counts in.</Info></>}>
          <Select value={a.roleSource === 'user' ? a.role : 'auto'} minWidth={200} options={roleOptions}
            onChange={(v) => patch({ role: v }, 'Role saved.')} />
        </Field>
      </div>
      <label className="row" style={{ gap: 8, marginTop: 12 }}>
        <input type="checkbox" checked={a.includeInNetWorth} disabled={busy}
          onChange={(e) => patch({ include_in_net_worth: e.target.checked },
            e.target.checked ? `${a.label} counts in net worth again.` : `${a.label} is left out of net worth.`)} />
        <span>Count in net worth</span>
        <Info>Off is for an account you can see but isn't yours to count. It stays listed, and is left out of every total.</Info>
      </label>
      <label className="row" style={{ gap: 8, marginTop: 8 }}>
        <input type="checkbox" checked={a.closedAt != null} disabled={busy || !d.settings.canClose}
          onChange={(e) => setClosed(e.target.checked)} />
        <span>Closed{a.closedAt ? ` since ${fmtDate(a.closedAt)}` : ''}</span>
        {d.settings.closeNote && <Info>{d.settings.closeNote}</Info>}
      </label>
    </div>
  );
}

function Holdings({ d }) {
  const cur = d.account.currency;
  if (!d.holdings.length) return <div className="card"><h3>Holdings</h3><Empty>A balance you enter, with no positions behind it.</Empty></div>;
  return (
    <div className="card">
      <h3>Holdings</h3>
      <div style={{ overflowX: 'auto' }}>
        <table className="tx">
          <thead>
            <tr><th>Holding</th><th className="num">Units</th><th className="num">Value</th><th className="num">Gain vs cost</th></tr>
          </thead>
          <tbody>
            {d.holdings.map((h) => {
              const g = h.cost_basis != null ? h.value - h.cost_basis : null;
              return (
                <tr key={h.security_id}>
                  <td>
                    <b>{h.ticker || h.security_name}</b>
                    {h.ticker && <div className="sub">{h.security_name}</div>}
                    {h.unvested_value > 0 && <div className="sub">+ {fmtCompact(h.unvested_value, h.currency)} unvested, not counted</div>}
                  </td>
                  <td className="num">{h.security_type === 'cash' ? '—' : h.quantity.toLocaleString(undefined, { maximumFractionDigits: 3 })}</td>
                  <td className="num">{fmtMoneyExact(h.value, h.currency || cur)}</td>
                  <td className={`num ${g == null ? '' : g >= 0 ? 'pos-text' : 'neg-text'}`}>{g == null ? '—' : signed(g, h.currency || cur, fmtMoneyExact)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function Activity({ d }) {
  if (!d.activity?.length) return null;
  return (
    <div className="card">
      <h3>Recent activity</h3>
      {d.activity.map((r) => (
        <div className="acct-row compact" key={r.id}>
          <span>
            <span className="name">{r.name || r.ticker || FLOW_LABELS[r.flow] || r.type}</span>
            <span className="sub">{fmtDateShort(r.date)} · {FLOW_LABELS[r.flow] || r.type}{r.ticker ? ` · ${r.ticker}` : ''}</span>
          </span>
          <span className="amt">{r.amount == null ? '—' : fmtMoneyExact(-r.amount, r.currency)}</span>
        </div>
      ))}
    </div>
  );
}

function Transactions({ d, onNavigate }) {
  const a = d.account;
  return (
    <div className="card">
      <div className="row spread" style={{ alignItems: 'baseline' }}>
        <h3 style={{ marginBottom: 0 }}>Recent transactions</h3>
        {d.transactionCount > 0 && (
          <button className="link-btn" onClick={() => onNavigate({ page: 'Transactions', params: { account_id: a.id } })}>
            All {d.transactionCount} →
          </button>
        )}
      </div>
      {!d.transactions.length ? <Empty>No transactions recorded here.</Empty> : d.transactions.map((t) => (
        <div className="acct-row compact" key={t.id} style={t.excluded ? { opacity: 0.6 } : undefined}>
          <span>
            <span className="name">{t.label}</span>
            <span className="sub">{fmtDateShort(t.date)} · {catLabel(t.subcategory || t.category)}{t.pending ? ' · pending' : ''}</span>
          </span>
          <span className={`amt${t.amount < 0 ? ' pos-text' : ''}`}>{t.amount < 0 ? `+${fmtMoneyExact(-t.amount, t.currency)}` : fmtMoneyExact(t.amount, t.currency)}</span>
        </div>
      ))}
    </div>
  );
}

export default function AccountPage({ id, refreshKey, onBack, onNavigate, onDataChanged }) {
  const [d, setD] = useState(null);
  const [error, setError] = useState(null);
  const [bump, setBump] = useState(0);
  useEffect(() => {
    let live = true;
    setError(null);
    api(`/accounts/${encodeURIComponent(id)}/detail`)
      .then((r) => { if (live) setD(r); })
      .catch((e) => { if (live) setError(e); });
    return () => { live = false; };
  }, [id, refreshKey, bump]);
  // A setting moves totals on other pages; the app-wide refresh reaches them.
  const changed = () => (onDataChanged ? onDataChanged() : setBump((n) => n + 1));

  const back = <button className="btn" onClick={onBack} style={{ marginBottom: 14 }}>← Net worth</button>;
  if (error) return <>{back}<div className="card">{error.status === 404 ? <Empty>This account no longer exists.</Empty> : <ErrorState what="This account" error={error} onRetry={() => setBump((n) => n + 1)} />}</div></>;
  if (!d || String(d.account.id) !== String(id)) return <>{back}<Loading what="the account" /></>;

  const a = d.account;
  const cur = a.currency;
  const shown = (v) => (a.debt ? -v : v);
  const series = d.history.map((h) => ({ date: h.date, net: shown(h.value) }));
  const g = d.gain;

  return (
    <>
      {back}
      <div className="row" style={{ gap: 12, marginBottom: 16, alignItems: 'center' }}>
        <InstLogo name={a.institution} logo={a.logo} color={a.primaryColor} size={38} />
        <div style={{ minWidth: 0 }}>
          <div className="section-title">{a.label}</div>
          <div className="hint">{[a.institution, a.alias ? a.name : null, a.subtype, a.mask ? `···${a.mask}` : null].filter(Boolean).join(' · ')}</div>
        </div>
        <span className="row" style={{ gap: 6, marginLeft: 'auto' }}>
          {a.closedAt && <Chip tone="muted">closed</Chip>}
          {!a.includeInNetWorth && <Chip tone="muted">not counted</Chip>}
        </span>
      </div>

      <div className={g?.available ? 'grid3' : 'grid2'}>
        <div className="card stat-card">
          <div className="stat-label">{a.debt ? 'Owed' : 'Balance'}</div>
          <div className="stat-value">{fmtMoney(shown(a.balance), cur)}</div>
          {a.creditLimit ? <div className="stat-delta">limit {fmtMoney(a.creditLimit, cur)}</div> : null}
        </div>
        {g?.available && (
          <>
            <div className="card stat-card">
              <div className="stat-label">Gain since {fmtDateShort(g.accounts[0]?.joined || g.from)}
                <Info>Value now, less the value it arrived with, less the money put in since (net of withdrawals).</Info>
              </div>
              <div className={`stat-value ${g.gain >= 0 ? 'up' : 'down'}`}>{signed(g.gain, cur)}</div>
            </div>
            <div className="card stat-card">
              <div className="stat-label">Put in</div>
              <div className="stat-value">{fmtMoney(g.netContributions, cur)}</div>
              <div className="stat-delta">{fmtMoney(g.arrived, cur)} to start{g.contributed ? `, ${fmtMoney(g.contributed, cur)} since` : ''}{g.withdrawn ? `, ${fmtMoney(g.withdrawn, cur)} out` : ''}</div>
            </div>
          </>
        )}
        {!g?.available && (
          <div className="card stat-card">
            <div className="stat-label">Counted in net worth</div>
            <div className="stat-value">{a.includeInNetWorth ? 'Yes' : 'No'}</div>
          </div>
        )}
      </div>

      <div className="card">
        <h3>{a.debt ? 'Owed over time' : 'Balance over time'}</h3>
        {series.length > 1
          ? <Windowed data={series}>{(s) => <NetWorthChart data={s} currency={cur} height={220} />}</Windowed>
          : <Empty>{series.length ? `One reading so far (${fmtDate(series[0].date)}). Each sync adds a point.` : 'No balance history yet. Each sync adds a point.'}</Empty>}
      </div>

      {d.kind === 'investment'
        ? <><Holdings d={d} /><Activity d={d} /></>
        : <Transactions d={d} onNavigate={onNavigate} />}

      <Settings d={d} onChanged={changed} />
    </>
  );
}
