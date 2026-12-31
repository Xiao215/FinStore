import React, { useEffect, useState } from 'react';
import { api, fmtMoney } from './api.js';
import { NetWorthChart, AssetsDebtsChart, ForecastChart, ChartLegend, Windowed, usePalette, seriesFor } from './charts.jsx';
import { InstLogo, typeIcon, IconPlus } from './icons.jsx';
import { Chip, Loading, ErrorState, Empty, fmtDate, Info, useMoneyTitle } from './ui.jsx';

// Wealth → Net worth: what you own and owe, account by account, and how it got
// here. The account list comes first; each row opens that account's own page
// (account.jsx). History and the projection follow.

const fmtMonthYear = (d) => new Date(d + 'T12:00:00').toLocaleDateString('en-US', { month: 'long', year: 'numeric' });

const SUBTYPE_LABELS = {
  hsa: 'HSA', roth: 'Roth IRA', ira: 'IRA', rrsp: 'RRSP', tfsa: 'TFSA',
  fhsa: 'FHSA', resp: 'RESP', rdsp: 'RDSP', '401k': '401(k)', '403b': '403(b)',
  '457b': '457(b)', cd: 'CD', gic: 'GIC',
};
const fmtSubtype = (s) => (s ? SUBTYPE_LABELS[String(s).toLowerCase()] || s : null);

// Spread buckets evenly across the 10-step liquidity ramp (--bkt-1..--bkt-10)
// so a 3- or 4-bucket bar uses clearly distinguishable shades rather than
// clustering at steps 1–4.
const bucketStep = (i, len) => (len <= 1 ? 6 : Math.round(1 + (i * 9) / (len - 1)));


// Straight-line extrapolation of the recent trend, and said to be exactly that.
function Projection({ p }) {
  const { currency } = p;
  const growing = p.perMonth > 0;
  return (
    <div className="card">
      <div className="row spread" style={{ alignItems: 'baseline' }}>
        <h3 style={{ marginBottom: 0 }}>
          Projection
          <Info>{`A straight line fitted to the last ${p.trendDays} days, markets included: not a prediction. An account linked or added in that time counts only for how it has moved since.`}</Info>
        </h3>
        <Chip tone="muted" title={`Fitted to the ${p.trendDays} days since ${fmtDate(p.from)}`}>
          <span className="money">{growing ? '+' : '−'}{fmtMoney(Math.abs(p.perMonth), currency, 0)}</span>/month
        </Chip>
      </div>
      <ForecastChart series={p.series} currency={currency} asOf={p.asOf} height={230} />
      {p.milestones.length > 0 && (
        <div className="milestones">
          {p.milestones.map((m, i) => (
            <div className="milestone" key={`${m.kind}-${m.value}-${i}`}>
              <span className="ms-value">{fmtMoney(m.value, currency, 0)}</span>
              <span className="ms-when">
                {m.date ? fmtMonthYear(m.date) : 'not at this pace'}
                {m.kind === 'goal' && m.targetDate ? ` · goal: ${fmtMonthYear(m.targetDate)}` : ''}
              </span>
              {m.kind === 'goal' && <span className="ms-tag">goal</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// The history for one currency: the complete picture from the day every
// investment account is tracked, the longer cash-only line reconstructed from
// transactions, and assets against debts.
function History({ h, cur }) {
  const pal = usePalette();
  if (!h) return null;
  // Complete picture only from the date every investment account is tracked —
  // summing a 90-day cash history with day-one investments fabricates a cliff.
  const clipped = h.coverageDate ? h.net.filter((d) => d.date >= h.coverageDate) : h.net;
  const showEx = (h.exInvest?.length || 0) > 1 && h.coverageDate && h.exInvest.length > clipped.length;
  const adSeries = clipped.length > 1 ? clipped : (h.exInvest || []);
  return (
    <>
      <div className="card">
        <h3>
          History
          {h.manualFrom && clipped.length > 1 && (
            <Info>{`The step around ${fmtDate(h.manualFrom)} is where something you added by hand started being counted, not a day money arrived. Backdate its valuation to move it.`}</Info>
          )}
        </h3>
        {clipped.length > 1
          ? <Windowed data={clipped}>{(d) => <NetWorthChart data={d} currency={cur} height={220} />}</Windowed>
          : <Empty>Tracked from {h.coverageDate ? fmtDate(h.coverageDate) : 'your first sync'}: one point so far. Each sync adds one.</Empty>}
      </div>

      {showEx && (
        <div className="card">
          <h3>Cash, cards and loans<Info>Reconstructed backwards from transactions: a close estimate, not bank-reported.</Info></h3>
          <Windowed data={h.exInvest}>{(d) => <NetWorthChart data={d} currency={cur} height={200} />}</Windowed>
        </div>
      )}

      {adSeries.length > 1 && (
        <div className="card">
          <h3>Assets and debts{clipped.length > 1 ? null : <Info>Investments aren't tracked this far back, so they're left out.</Info>}</h3>
          <Windowed data={adSeries}>{(d) => <AssetsDebtsChart data={d} currency={cur} height={200} />}</Windowed>
          <ChartLegend items={[
            { label: 'Assets', color: pal.s1, line: true },
            { label: 'Debts', color: pal.s2, line: true },
          ]} />
        </div>
      )}
    </>
  );
}

// A small-but-real slice rounds to "0%", which reads as broken rather than tiny.
const pctOfAssets = (total, assets) => {
  if (!assets) return '0%';
  const pct = (total / assets) * 100;
  return pct > 0 && pct < 0.5 ? '<1%' : `${Math.round(pct)}%`;
};

// Item status in words; the raw value is a code.
const STATUS_WORDS = { reauth: 'sign in again', retrying: 'retrying', error: 'not syncing', disconnected: 'disconnected' };

function AccountList({ data, onOpen, onNavigate }) {
  return (
    <div className="card">
      <div className="row spread" style={{ alignItems: 'baseline' }}>
        <h3 style={{ marginBottom: 0 }}>Accounts</h3>
        <button className="btn small" onClick={() => onNavigate({ page: 'Accounts', params: { tab: 'sources' } })}>
          <IconPlus size={12} style={{ verticalAlign: '-2px', marginRight: 4 }} />Add an account
        </button>
      </div>
      {!data.institutions.length && <Empty>No accounts yet.</Empty>}
      {data.institutions.map((inst) => (
        <div key={inst.name}>
          <div className="inst-head">
            <InstLogo name={inst.name} logo={inst.accounts[0]?.logo} color={inst.accounts[0]?.primary_color} size={26} />
            <span className="inst-name">{inst.name}</span>
            {inst.status && inst.status !== 'ok' && (
              <span className={`badge ${inst.status === 'retrying' || inst.status === 'disconnected' ? 'warn' : 'err'}`}>
                {STATUS_WORDS[inst.status] || 'not syncing'}
              </span>
            )}
          </div>
          {inst.accounts.map((a) => {
            const TypeIcon = typeIcon(a.type, a.subtype, a.manual_kind);
            const out = a.include_in_net_worth === 0;
            const debt = a.type === 'credit' || a.type === 'loan';
            return (
              <button className="acct-row row-btn" key={a.id} onClick={() => onOpen(a.id)} style={out ? { opacity: 0.6 } : undefined}>
                <span className="row" style={{ gap: 10, minWidth: 0 }}>
                  <span className="type-glyph"><TypeIcon size={15} /></span>
                  <span>
                    <span className="name">{a.alias || a.name}</span>
                    <span className="sub">{[
                      a.mask ? `···${a.mask}` : null,
                      a.manual_kind ? 'added by you' : fmtSubtype(a.subtype),
                      a.closed_at ? 'closed' : null,
                      out ? 'not counted' : null,
                    ].filter(Boolean).join(' · ')}</span>
                  </span>
                </span>
                <span className={`amt${debt ? ' debt' : ''}`}>
                  {fmtMoney(debt ? -a.balance_current : a.balance_current, a.currency)}
                </span>
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
}

export default function NetWorth({ refreshKey, currency: home, multi = false, onNavigate, onOpenAccount }) {
  const tip = useMoneyTitle();
  const [data, setData] = useState(null);
  const [history, setHistory] = useState(null);
  const [projection, setProjection] = useState(null);
  const [fx, setFx] = useState(null);
  const [error, setError] = useState(null);
  const [retry, setRetry] = useState(0);
  const pal = usePalette();

  useEffect(() => {
    let live = true;
    setError(null);
    api('/overview').then((d) => { if (live) setData(d); }).catch((e) => { if (live) setError(e); });
    api('/networth/history').then((h) => { if (live) setHistory(h); }).catch(() => { if (live) setHistory({}); });
    return () => { live = false; };
  }, [refreshKey, retry]);
  useEffect(() => {
    let live = true;
    setProjection(null);
    api(`/networth/projection?currency=${home}`).then((p) => { if (live) setProjection(p); }).catch(() => {});
    return () => { live = false; };
  }, [home, refreshKey]);

  // Rates into the home currency, for the "all together" line. Only asked for
  // with more than one currency held, and only for someone who works in more
  // than one (features.multiCurrency).
  const held = data ? data.currencies.length : 0;
  useEffect(() => {
    if (!multi || held < 2) { setFx(null); return undefined; }
    let live = true;
    api(`/fx?to=${encodeURIComponent(home)}`).then((r) => { if (live) setFx(r); }).catch(() => { if (live) setFx(null); });
    return () => { live = false; };
  }, [home, held, multi, refreshKey]);

  if (error) return <div className="card"><ErrorState what="Your accounts" error={error} onRetry={() => setRetry((n) => n + 1)} /></div>;
  if (!data) return <Loading what="your accounts" />;

  // Home currency first: it's the one you think in, and the other is context.
  // Without multi-currency, the home currency alone (or the one held, if the
  // home one isn't).
  const sorted = [...data.currencies].sort((a, b) => (a.currency === home ? -1 : b.currency === home ? 1 : 0));
  const currencies = multi ? sorted : sorted.slice(0, 1);
  // Every currency held, converted into the home one — only when there is a
  // rate for each, or the sum would quietly leave one out.
  const others = currencies.filter((c) => c.currency !== home);
  const combined = others.length && fx && fx.to === home && others.every((c) => fx.rates[c.currency] != null)
    ? currencies.reduce((s, c) => s + (c.currency === home ? c.net : c.net * fx.rates[c.currency]), 0)
    : null;
  const rateText = (r) => (r >= 100 ? r.toFixed(0) : r.toFixed(r >= 1 ? 2 : 4));

  // Reads that only make sense across the whole picture, in the home currency.
  const primary = currencies[0];
  const reads = [];
  if (primary) {
    const cur = primary.currency;
    const spend = data.monthlySpend?.[cur];
    if (spend > 0) {
      reads.push({
        label: 'Cash runway',
        value: `${(primary.cash / spend).toFixed(1)} months`,
        sub: `${fmtMoney(primary.cash, cur)} ÷ ${fmtMoney(spend, cur)} a month`,
      });
    }
    // Three states of money, not two: a condo is neither cash nor invested.
    const invested = primary.investments || 0;
    const illiquid = primary.illiquid || 0;
    if (invested > 0 && primary.assets > 0) {
      const pct = (v) => Math.round((v / primary.assets) * 100);
      reads.push({
        label: illiquid > 0 ? 'Invested · cash · other' : 'Invested · cash',
        value: illiquid > 0
          ? `${pct(invested)}% / ${pct(primary.cash)}% / ${pct(illiquid)}%`
          : `${pct(invested)}% / ${pct(primary.cash)}%`,
        sub: `${fmtMoney(invested, cur)} invested · ${fmtMoney(primary.cash, cur)} cash`,
      });
    }
  }

  return (
    <>
      <div className="grid2">
        {currencies.map((c) => {
          const buckets = c.buckets || [];
          return (
            <div className="card" key={c.currency}>
              <div className="row spread">
                <span className="stat-label">{currencies.length > 1 ? `${c.currency} net worth` : 'Net worth'}</span>
                <span className="swatch" style={{ width: 10, height: 10, borderRadius: 3, background: pal[seriesFor(c.currency)], display: 'inline-block' }} />
              </div>
              <div className="stat-value hero">{fmtMoney(c.net, c.currency)}</div>
              {c.left_out > 0 && <div className="hint">{c.left_out} account{c.left_out === 1 ? '' : 's'} not counted</div>}
              {buckets.length > 0 && (
                <div className="comp-bar">
                  {buckets.map((b, i) => (
                    <div key={b.key} className="seg-fill" title={tip(`${b.label} · ${fmtMoney(b.total, c.currency)} · ${pctOfAssets(b.total, c.assets)}`) ?? b.label}
                      style={{ flexGrow: b.total, background: `var(--bkt-${bucketStep(i, buckets.length)})` }} />
                  ))}
                </div>
              )}
              <div className="row" style={{ gap: 12, flexWrap: 'wrap', marginTop: 8 }}>
                {buckets.map((b, i) => (
                  <span key={b.key} className="row hint" style={{ gap: 5 }}>
                    <span className="swatch" style={{ width: 8, height: 8, borderRadius: 2, background: `var(--bkt-${bucketStep(i, buckets.length)})`, display: 'inline-block' }} />
                    {b.label} <span className="money">{fmtMoney(b.total, c.currency)}</span>
                  </span>
                ))}
                {c.debts > 0 && (
                  <span className="row hint neg-text" style={{ gap: 5 }}>
                    <span className="swatch" style={{ width: 8, height: 8, borderRadius: 2, background: 'var(--bad-text)', display: 'inline-block' }} />
                    Debt <span className="money">{fmtMoney(-c.debts, c.currency)}</span>
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {combined != null && (
        <div className="page-sub" style={{ marginTop: -6 }}>
          All together ≈ <span className="money">{fmtMoney(combined, home)}</span>
          <Info>{`At ${others.map((c) => `${rateText(fx.rates[c.currency])} ${home}/${c.currency}`).join(', ')}${fx.date ? `, rates of ${fx.date}` : ''}.`}</Info>
        </div>
      )}

      <AccountList data={data} onOpen={onOpenAccount} onNavigate={onNavigate} />

      <History h={history?.[home]} cur={home} />
      {projection?.available && <Projection p={projection} />}

      {reads.length > 0 && (
        <div className="grid2">
          {reads.map((it) => (
            <div className="card stat-card" key={it.label}>
              <div className="stat-label">{it.label}</div>
              <div className="stat-value">{it.value}</div>
              <div className="stat-delta">{it.sub}</div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
