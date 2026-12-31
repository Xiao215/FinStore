import React, { useEffect, useState } from 'react';
import { api, fmtMoneyExact, round2 } from './api.js';
import { Tabs, Loading, ErrorState, Empty } from './ui.jsx';
import { InvestmentPerformance, TargetAllocation } from './performance.jsx';
import PortfolioDepth from './portfolio.jsx';

// Wealth → Investments, in four cards: performance (one headline gain), the
// holdings, allocation against target, and concentration. Each account's own
// history and positions live on its account page, one click from the table.

const pct = (n) => `${n >= 10 ? Math.round(n) : n.toFixed(1)}%`;
const signed = (n, cur) => `${n >= 0 ? '+' : '−'}${fmtMoneyExact(Math.abs(n), cur)}`;

const GROUPS = [
  { key: 'account', label: 'Account' },
  { key: 'class', label: 'Asset class' },
  { key: 'position', label: 'Position' },
];

// One line per holding, or per security across accounts, or per class.
function HoldingsTable({ rows, accounts, currency, onOpenAccount }) {
  const [group, setGroup] = useState('account');
  const total = round2(accounts.reduce((s, a) => s + a.value, 0));
  const share = (v) => (total ? (v / total) * 100 : 0);
  const gainOf = (xs) => {
    const known = xs.filter((r) => r.cost_basis != null);
    return known.length ? round2(known.reduce((s, r) => s + r.value - r.cost_basis, 0)) : null;
  };
  const labelOf = (r) => r.ticker || r.security_name;

  let sections;
  if (group === 'account') {
    sections = accounts.map((a) => {
      const mine = rows.filter((r) => r.account_id === a.id);
      return {
        key: `a${a.id}`,
        title: a.name,
        sub: a.institution_name,
        onOpen: () => onOpenAccount(a.id),
        value: a.value,
        lines: mine.length
          ? mine.map((r) => ({ key: `${r.account_id}-${r.security_id}`, label: labelOf(r), sub: r.ticker ? r.security_name : r.asset_class_label, value: r.value, gain: gainOf([r]) }))
          : [{ key: `a${a.id}-bal`, label: 'Balance you enter', sub: 'no positions behind it', value: a.value, gain: null }],
      };
    });
  } else if (group === 'class') {
    const by = new Map();
    for (const r of rows) {
      const k = r.asset_class || 'unknown';
      if (!by.has(k)) by.set(k, { key: k, title: r.asset_class_label, rows: [] });
      by.get(k).rows.push(r);
    }
    const balanceOnly = accounts.filter((a) => !a.holdingsCount);
    sections = [...by.values()].map((s) => ({
      ...s,
      value: round2(s.rows.reduce((t, r) => t + r.value, 0)),
      lines: s.rows.map((r) => ({ key: `${r.account_id}-${r.security_id}`, label: labelOf(r), sub: r.account_name, value: r.value, gain: gainOf([r]) })),
    }));
    if (balanceOnly.length) {
      sections.push({
        key: 'balance-only', title: 'Balances you enter', value: round2(balanceOnly.reduce((t, a) => t + a.value, 0)),
        lines: balanceOnly.map((a) => ({ key: `b${a.id}`, label: a.name, sub: 'no positions behind it', value: a.value, gain: null })),
      });
    }
    sections.sort((a, b) => b.value - a.value);
  } else {
    const by = new Map();
    for (const r of rows) {
      const k = r.security_id;
      if (!by.has(k)) by.set(k, { label: labelOf(r), rows: [] });
      by.get(k).rows.push(r);
    }
    const lines = [...by.entries()].map(([k, p]) => ({
      key: k,
      label: p.label,
      sub: [...new Set(p.rows.map((r) => r.account_name))].join(' · ') + (p.rows[0].employer_stock ? ' · employer stock' : ''),
      value: round2(p.rows.reduce((t, r) => t + r.value, 0)),
      gain: gainOf(p.rows),
    })).sort((a, b) => b.value - a.value);
    sections = [{ key: 'all', title: null, value: null, lines }];
  }

  return (
    <div className="card">
      <div className="row spread" style={{ marginBottom: 8, flexWrap: 'wrap', gap: 8 }}>
        <h3 style={{ marginBottom: 0 }}>Holdings</h3>
        <Tabs value={group} onChange={setGroup} options={GROUPS} />
      </div>
      <div style={{ overflowX: 'auto' }}>
        <table className="tx hold-table">
          <thead>
            <tr><th>{group === 'position' ? 'Position' : 'Holding'}</th><th className="num">Value</th><th className="num">Share</th><th className="num">Gain vs cost</th></tr>
          </thead>
          <tbody>
            {sections.map((s) => (
              <React.Fragment key={s.key}>
                {s.title && (
                  <tr className="hold-group">
                    <td>
                      {s.onOpen
                        ? <button className="link-btn" onClick={s.onOpen}><b>{s.title}</b> →</button>
                        : <b>{s.title}</b>}
                      {s.sub && <span className="sub">{s.sub}</span>}
                    </td>
                    <td className="num"><b>{fmtMoneyExact(s.value, currency)}</b></td>
                    <td className="num"><b>{pct(share(s.value))}</b></td>
                    <td />
                  </tr>
                )}
                {s.lines.map((l) => (
                  <tr key={l.key}>
                    <td style={s.title ? { paddingLeft: 18 } : undefined}>
                      {l.label}
                      {l.sub && <div className="sub" style={{ marginLeft: 0 }}>{l.sub}</div>}
                    </td>
                    <td className="num">{fmtMoneyExact(l.value, currency)}</td>
                    <td className="num sub">{pct(share(l.value))}</td>
                    <td className={`num ${l.gain == null ? 'sub' : l.gain >= 0 ? 'pos-text' : 'neg-text'}`}>{l.gain == null ? '—' : signed(l.gain, currency)}</td>
                  </tr>
                ))}
              </React.Fragment>
            ))}
          </tbody>
          <tfoot>
            <tr><td><b>Total</b></td><td className="num"><b>{fmtMoneyExact(total, currency)}</b></td><td /><td /></tr>
          </tfoot>
        </table>
      </div>
    </div>
  );
}

export default function Investments({ refreshKey, currency, multi = false, onOpenAccount }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    setError(null);
    api('/investments').then(setData).catch(setError);
  }, [refreshKey, retry]);
  if (error) return <div className="card"><ErrorState what="Your investments" error={error} onRetry={() => setRetry((n) => n + 1)} /></div>;
  if (!data) return <Loading what="your investments" />;
  if (!data.accounts.length) {
    return <div className="card"><Empty>No investment accounts yet. Link a brokerage or add one by hand under Accounts.</Empty></div>;
  }

  // One currency at a time, like every other page: adding CAD to USD at 1:1 is
  // a confidently wrong number. The app-wide currency, unless nothing is
  // invested in it; then the currency that holds the most.
  const held = new Map();
  for (const a of data.accounts) held.set(a.currency, (held.get(a.currency) || 0) + a.value);
  const currencies = [...held].sort((x, y) => y[1] - x[1]).map(([c]) => c);
  const cur = currencies.includes(currency) ? currency : currencies[0];
  const accounts = data.accounts.filter((a) => a.currency === cur);
  const rows = data.rows.filter((r) => r.currency === cur);

  return (
    <>
      {multi && cur !== currency && <p className="hint" style={{ marginBottom: 12 }}>Nothing invested in {currency}; showing {cur}.</p>}
      <InvestmentPerformance currency={cur} refreshKey={refreshKey} />
      <HoldingsTable rows={rows} accounts={accounts} currency={cur} onOpenAccount={onOpenAccount} />
      <TargetAllocation currency={cur} multi={multi} refreshKey={refreshKey} />
      <PortfolioDepth currency={cur} refreshKey={refreshKey} />
    </>
  );
}
