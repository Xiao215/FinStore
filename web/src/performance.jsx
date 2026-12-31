import React, { useEffect, useRef, useState } from 'react';
import {
  ResponsiveContainer, ComposedChart, Line, Area, XAxis, YAxis, CartesianGrid, Tooltip,
} from 'recharts';
import { api, fmtMoney, fmtCompact } from './api.js';
import { usePalette, seriesFor, ChartLegend } from './charts.jsx';
import { ProgressBar, Chip, MoneyInput, Field, Stat, Tabs, Loading, ErrorState, Empty, fmtDate, Info } from './ui.jsx';
import Select from './select.jsx';
import './performance.css';

// How the investments have done, and how far they sit from where you want them.
//
// The server (server/performance.js) owns every number and every refusal. This
// file's job is to show a refusal as plainly as a figure: "not annualised: under
// a year" in the place a rate would be is the feature working, not a gap in it.

const signedMoney = (n, currency) => `${n >= 0 ? '+' : '−'}${fmtMoney(Math.abs(n), currency)}`;
const signedPct = (n) => `${n >= 0 ? '+' : '−'}${Math.abs(n).toFixed(1)}%`;
const pct = (n) => `${Math.abs(n) >= 10 ? Math.round(n) : Number(n.toFixed(1))}%`;
const tone = (n) => (n >= 0 ? 'up' : 'down');

// api() throws the server's own message, or a bare status code when there was
// none to give (the server not running, say), which is no sentence to show anyone.
const failure = (e) => (/^\d+$/.test(String(e.message)) ? `FinStore's server didn't answer (${e.message}). Is it running?` : e.message);

// One state per in-flight request: a slow answer for the currency just left must
// not land on top of the one now on screen.
function useLatest() {
  const seq = useRef(0);
  return () => {
    const n = ++seq.current;
    return (fn) => (...args) => { if (n === seq.current) fn(...args); };
  };
}

// ---------- performance ----------

// The headline's periods (GET /api/performance/gain). The rates come from
// GET /api/performance, which has YTD, 1Y and All only.
const PERIODS = [
  { key: '1m', label: '1M' },
  { key: '3m', label: '3M' },
  { key: 'ytd', label: 'YTD' },
  { key: '1y', label: '1Y' },
  { key: 'all', label: 'All' },
];


// A return cell: the period figure always, the yearly rate only when the window
// is a year or more, and the server's reason in place of either when it refuses.
function ReturnStat({ label, r }) {
  if (!r?.available) return <Stat label={label} value="—" sub={r?.reason || 'not enough history'} />;
  const sub = r.annualised
    ? `${signedPct(r.annualisedPct)} a year, annualised`
    : (r.annualisedNote || 'not annualised');
  return <Stat label={label} value={signedPct(r.periodPct)} tone={tone(r.periodPct)} sub={r.estimate ? `${sub} · estimate` : sub} />;
}

const monthAnchors = (dates) => {
  const seen = new Map();
  for (const d of dates) if (!seen.has(d.slice(0, 7))) seen.set(d.slice(0, 7), d);
  return [...seen.values()];
};
const thin = (xs, max) => (xs.length <= max ? xs : xs.filter((_, i) => i % Math.ceil(xs.length / max) === 0));
const monthTick = (d) => {
  const dt = new Date(`${d}T12:00:00`);
  const m = dt.toLocaleString('en-US', { month: 'short' });
  return dt.getMonth() === 0 ? `${m} '${String(dt.getFullYear()).slice(2)}` : m;
};

function GrowthTip({ active, payload, currency, pal }) {
  if (!active || !payload?.length) return null;
  const p = payload[0].payload;
  const gain = p.value - p.invested;
  return (
    <div className="tooltip-card">
      <div className="tt-label">{fmtDate(p.date)}</div>
      <div className="tt-row">
        <span className="swatch" style={{ width: 8, height: 8, borderRadius: 2, background: pal[seriesFor(currency)], display: 'inline-block' }} />
        <span>Market value</span><span className="tt-val">{fmtMoney(p.value, currency)}</span>
      </div>
      <div className="tt-row">
        <span className="swatch" style={{ width: 8, height: 8, borderRadius: 2, background: pal.muted, display: 'inline-block' }} />
        <span>Money in</span><span className="tt-val">{fmtMoney(p.invested, currency)}</span>
      </div>
      <div className="tt-row" style={{ borderTop: '1px solid var(--grid)', marginTop: 4, paddingTop: 4 }}>
        <span style={{ width: 8 }} />
        <span>Market’s share</span>
        <span className="tt-val" style={{ color: gain >= 0 ? 'var(--good-text)' : 'var(--bad-text)' }}>{signedMoney(gain, currency)}</span>
      </div>
    </div>
  );
}

// Value against money in. The money-in line is a step, because deposits arrive
// on a day rather than gradually; the gap between the two lines is what the
// market added (or took), and the tooltip names it.
function ContributionsChart({ series, currency, height = 230 }) {
  const pal = usePalette();
  const color = pal[seriesFor(currency)];
  const gid = React.useId().replace(/[^a-zA-Z0-9]/g, '');
  const dates = series.map((p) => p.date);
  const span = dates.length > 1 ? (new Date(dates[dates.length - 1]) - new Date(dates[0])) / 86400000 : 0;
  const xTicks = span > 120
    ? { ticks: thin(monthAnchors(dates), 8), tickFormatter: monthTick, interval: 0 }
    : { tickFormatter: (d) => new Date(`${d}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }), minTickGap: 48 };
  const last = series.length - 1;
  const endDot = (props) => {
    const { cx, cy, index } = props;
    if (index !== last || cx == null) return null;
    return (
      <g key="end" style={{ pointerEvents: 'none' }}>
        <circle cx={cx} cy={cy} r={4} fill={color} stroke={pal.surface} strokeWidth={2} />
        <text x={cx + 9} y={cy + 4} fill={pal.ink2} fontSize={11} fontWeight={600}>{fmtCompact(series[last].value, currency)}</text>
      </g>
    );
  };
  return (
    <div>
      <ResponsiveContainer width="100%" height={height}>
        <ComposedChart data={series} margin={{ top: 8, right: 56, bottom: 0, left: 0 }}>
          <defs>
            <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity={0.2} />
              <stop offset="100%" stopColor={color} stopOpacity={0.02} />
            </linearGradient>
          </defs>
          <CartesianGrid stroke={pal.grid} vertical={false} />
          <XAxis dataKey="date" tick={{ fill: pal.muted, fontSize: 11 }} axisLine={{ stroke: pal.baseline }} tickLine={false} {...xTicks} />
          <YAxis tick={{ fill: pal.muted, fontSize: 11 }} axisLine={{ stroke: pal.baseline }} tickLine={false}
            tickFormatter={(v) => fmtCompact(v, currency)} width={56} domain={['auto', 'auto']} />
          <Tooltip content={<GrowthTip currency={currency} pal={pal} />} cursor={{ stroke: pal.baseline }} />
          <Area type="monotone" dataKey="value" stroke="none" fill={`url(#${gid})`} isAnimationActive={false} tooltipType="none" />
          <Line type="stepAfter" dataKey="invested" name="Money in" stroke={pal.muted} strokeWidth={1.5} strokeDasharray="5 4"
            dot={false} activeDot={{ r: 3, stroke: pal.surface, strokeWidth: 2 }} isAnimationActive={false} />
          <Line type="monotone" dataKey="value" name="Market value" stroke={color} strokeWidth={2}
            dot={endDot} activeDot={{ r: 4, stroke: pal.surface, strokeWidth: 2 }} isAnimationActive={false} />
        </ComposedChart>
      </ResponsiveContainer>
      <ChartLegend items={[
        { label: 'Market value', color, line: true },
        { label: 'Money in', color: pal.muted, line: true },
      ]} />
    </div>
  );
}

// Each account's share of the headline: what went in and what it gained over
// the same period, plus its own rates where the server gives them.
function AccountTable({ gain, perf, period, currency }) {
  const cell = (r) => (r?.available ? (
    <span className={r.periodPct >= 0 ? 'pos-text' : 'neg-text'}>
      {signedPct(r.periodPct)}
      {/* Over exactly a year the yearly rate is the same number twice. */}
      {r.annualised && Math.abs(r.annualisedPct - r.periodPct) >= 0.05 && <span className="sub">{signedPct(r.annualisedPct)}/yr</span>}
    </span>
  ) : <span className="sub" title={r?.reason}>—</span>);
  const rates = new Map((perf?.accounts || []).map((a) => [a.id, a]));
  const withRates = !!perf?.windows?.[period];

  return (
    <div className="perf-table-wrap">
      <table className="tx perf-table">
        <thead>
          <tr>
            <th>Account</th>
            <th className="num">Put in</th>
            <th className="num">Gain</th>
            {withRates && <th className="num">Time-weighted</th>}
            {withRates && <th className="num">Money-weighted</th>}
          </tr>
        </thead>
        <tbody>
          {gain.accounts.map((a) => {
            const r = rates.get(a.id);
            const w = r?.windows?.[period];
            return (
              <tr key={a.id}>
                <td>
                  <span className="perf-acct">{a.name}</span>
                  <span className="sub">{a.joined ? `from ${fmtDate(a.joined)}` : (r?.shelter || (r?.manual ? 'value you enter' : 'taxable'))}</span>
                </td>
                <td className="num">{fmtMoney(a.netContributions, currency)}</td>
                <td className={`num ${a.gain >= 0 ? 'pos-text' : 'neg-text'}`}>{signedMoney(a.gain, currency)}</td>
                {withRates && <td className="num">{cell(w?.available ? w.twr : w)}</td>}
                {withRates && <td className="num">{cell(w?.available ? w.mwr : w)}</td>}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

const GAIN_HOW = 'Gain is value at the end, less value at the start, less what you put in between (net of withdrawals). '
  + 'Every counted account is in it; one that arrived during the period brings its first balance as money put in, not as gain.';

/**
 * One headline: gain over the chosen period, across every counted account.
 * The two rates and the chart are secondary, and only for the periods the
 * server measures them over.
 */
export function InvestmentPerformance({ currency, refreshKey }) {
  const [period, setPeriod] = useState('1y');
  const [gain, setGain] = useState(null);
  const [perf, setPerf] = useState(null);
  const [error, setError] = useState(null);
  const [retry, setRetry] = useState(0);
  const [open, setOpen] = useState(false);
  const latestGain = useLatest();
  const latestPerf = useLatest();

  useEffect(() => {
    const only = latestGain();
    setError(null);
    api(`/performance/gain?currency=${encodeURIComponent(currency)}&period=${period}`)
      .then(only(setGain))
      .catch(only(setError));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currency, period, refreshKey, retry]);
  useEffect(() => {
    const only = latestPerf();
    setPerf(null);
    api(`/performance?currency=${encodeURIComponent(currency)}`)
      .then(only(setPerf))
      .catch(only(() => setPerf({ available: false })));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currency, refreshKey]);

  const head = (
    <div className="row spread perf-head">
      <h3 style={{ marginBottom: 0 }}>Performance<Info>{GAIN_HOW}</Info></h3>
      <Tabs value={period} onChange={setPeriod} options={PERIODS} />
    </div>
  );
  if (error) return <div className="card">{head}<ErrorState what="Performance" error={{ message: failure(error) }} onRetry={() => setRetry((n) => n + 1)} /></div>;
  if (!gain || gain.currency !== currency || gain.period !== period) return <div className="card">{head}<Loading what="performance" /></div>;
  if (!gain.available) return <div className="card">{head}<Empty>{gain.reason}</Empty></div>;

  const w = perf?.available ? perf.windows?.[period] : null;
  const joined = gain.joined || [];

  return (
    <div className="card">
      {head}
      <p className="hint perf-window">{gain.label} · {fmtDate(gain.from)} to {fmtDate(gain.to)}</p>
      <div className="perf-headline">
        {/* The word carries the direction, so the figure needs no sign of its own:
            "Gain −$1,160" asked the reader to resolve a contradiction. */}
        <div className="stat-label">{gain.gain < 0 ? 'Loss' : 'Gain'}</div>
        <div className={`stat-value hero ${tone(gain.gain)}`}>{fmtMoney(Math.abs(gain.gain), currency)}</div>
        <div className="stat-delta">
          {fmtMoney(gain.startValue, currency)} → {fmtMoney(gain.endValue, currency)}, with {fmtMoney(gain.netContributions, currency)} put in
          {joined.length > 0 && (
            <Info>{`Arrived during the period, counted as money put in: ${joined.map((j) => `${j.name} (${fmtMoney(j.value, currency)} on ${fmtDate(j.date)})`).join(', ')}.`}</Info>
          )}
        </div>
      </div>

      {w?.available && (
        <>
          <div className="perf-stats perf-secondary">
            <ReturnStat label="Time-weighted" r={w.twr} />
            <ReturnStat label="Money-weighted" r={w.mwr} />
            {/* The headline's own accounts, not the rates' narrower set. */}
            <Stat label="Dividends & interest" value={fmtMoney(gain.income ?? w.income, currency)} sub="part of the gain" />
          </div>
          {/* A rate can't take in an account that arrived mid-period; the
              headline and the chart can. Say so rather than let two figures
              that measure different things read as disagreeing. */}
          {w.leftOut?.length > 0 && (
            <p className="hint" style={{ marginTop: 4 }}>
              Rates leave out {w.leftOut.map((a) => a.name).join(', ')}
              <Info>{`Time- and money-weighted rates only count accounts with history from the start of the period. ${w.leftOut.map((a) => `${a.name}: ${a.reason}.`).join(' ')} The gain and the chart include them.`}</Info>
            </p>
          )}
        </>
      )}
      {/* The headline's own series, over the same accounts, ending on its figure. */}
      {gain.series?.length > 1 && <ContributionsChart series={gain.series} currency={currency} />}

      <button className="link-btn" style={{ marginTop: 10 }} onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        {open ? 'Hide accounts' : `By account (${gain.accounts.length})`}
      </button>
      {open && <AccountTable gain={gain} perf={perf} period={period} currency={currency} />}
      {open && perf?.notes?.length > 0 && (
        <p className="hint" style={{ marginTop: 8 }}>
          How the rates are measured<Info>{[perf.explain, ...perf.notes].filter(Boolean).join(' ')}</Info>
        </p>
      )}
    </div>
  );
}

// ---------- target allocation ----------

const sumOf = (t) => Object.values(t).reduce((s, v) => s + (Number(v) || 0), 0);
const near100 = (n) => Math.abs(n - 100) < 0.005;

function TargetEditor({ data, multi = false, onSaved, onCancel }) {
  const start = data.targets || {};
  const [draft, setDraft] = useState(() => Object.fromEntries(data.classes.map((c) => [c.key, start[c.key] ?? ''])));
  const [band, setBand] = useState(String(data.band));
  const [preset, setPreset] = useState(data.preset);
  const [err, setErr] = useState(null);
  const [saving, setSaving] = useState(false);

  const total = Math.round(sumOf(draft) * 100) / 100;
  const bandNum = Number(band);
  const bandOk = Number.isFinite(bandNum) && bandNum >= 0.5 && bandNum <= 50;
  const badCell = (v) => v !== '' && !(Number(v) >= 0 && Number(v) <= 100);
  const anyBad = Object.values(draft).some(badCell);
  const ok = near100(total) && bandOk && !anyBad;

  const pickPreset = (key) => {
    const p = data.presets.find((x) => x.key === key);
    if (!p) return;
    setPreset(key);
    setDraft(Object.fromEntries(data.classes.map((c) => [c.key, p.targets[c.key] ?? ''])));
  };

  const save = async () => {
    setSaving(true);
    setErr(null);
    try {
      const targets = Object.fromEntries(Object.entries(draft).filter(([, v]) => v !== '' && Number(v) > 0).map(([k, v]) => [k, Number(v)]));
      onSaved(await api('/allocation/targets', { method: 'PUT', body: { currency: data.currency, targets, band: bandNum, preset } }));
    } catch (e) { setErr(e.message); }
    setSaving(false);
  };

  const left = Math.round((100 - total) * 100) / 100;
  return (
    <div className="ta-editor">
      <div className="row ta-editor-head">
        <span className="mini-head" style={{ marginBottom: 0 }}>Start from an example</span>
        <Select value={preset || ''} minWidth={200} onChange={pickPreset}
          options={[{ value: '', label: 'Choose a preset…' }, ...data.presets.map((p) => ({ value: p.key, label: p.label }))]} />
      </div>
      <div className="ta-grid">
        {data.classes.map((c) => (
          <Field key={c.key} label={c.label}>
            <span className={`pct-input${badCell(draft[c.key]) ? ' wanting' : ''}`}>
              <input type="text" inputMode="decimal" value={draft[c.key]} placeholder="0"
                aria-label={`${c.label} target percent`}
                onChange={(e) => { setPreset(null); setDraft({ ...draft, [c.key]: e.target.value.replace(/[^0-9.]/g, '') }); }} />
              <span className="pct-sym">%</span>
            </span>
          </Field>
        ))}
      </div>
      <div className={`ta-total ${near100(total) ? 'ok' : 'off'}`} role="status">
        {near100(total)
          ? 'Adds up to 100%.'
          : left > 0
            ? `Adds up to ${total}% — ${left} ${left === 1 ? 'point' : 'points'} still to place.`
            : `Adds up to ${total}% — ${-left} ${left === -1 ? 'point' : 'points'} too many.`}
        {anyBad && ' Each target has to be between 0 and 100.'}
      </div>
      <div className="form-row" style={{ marginTop: 12 }}>
        <Field label="Rebalancing band" hint="How far a class can drift from its target before it is flagged. Five points is a common choice.">
          <span className={`pct-input${bandOk ? '' : ' wanting'}`}>
            <input type="text" inputMode="decimal" value={band} aria-label="Rebalancing band in points"
              onChange={(e) => setBand(e.target.value.replace(/[^0-9.]/g, ''))} />
            <span className="pct-sym">pts</span>
          </span>
        </Field>
      </div>
      {err && <p className="hint" style={{ color: 'var(--bad-text)' }}>{err}</p>}
      <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
        <button className="btn primary" disabled={!ok || saving} onClick={save}>Save targets</button>
        <button className="btn" onClick={onCancel}>Cancel</button>
        <span className="hint">Stored on this machine{multi ? `, for ${data.currency} only` : ''}.</span>
      </div>
    </div>
  );
}

// Holdings FinStore can't classify. It never guesses; it asks.
function Unclassified({ data, onSaved }) {
  const [err, setErr] = useState(null);
  if (!data.unclassified?.length && !data.assigned?.length) return null;
  const assign = async (symbol, cls) => {
    setErr(null);
    try { onSaved(await api('/allocation/targets', { method: 'PUT', body: { currency: data.currency, overrides: { [symbol]: cls || null } } })); } catch (e) { setErr(e.message); }
  };
  const options = [{ value: '', label: 'Not classified' }, ...data.classes.map((c) => ({ value: c.key, label: c.label }))];
  return (
    <div className="ta-unclassified">
      <div className="mini-head">What FinStore couldn’t place</div>
      {data.unclassified?.map((u) => (
        <div className="acct-row" key={u.symbol}>
          <span>
            <span className="name">{u.label}</span>
            <span className="sub"><span className="money">{fmtMoney(u.value, data.currency, 0)}</span> · {u.accounts.join(', ')}</span>
          </span>
          <Select value="" options={options} minWidth={170} onChange={(v) => assign(u.symbol, v)} />
        </div>
      ))}
      {data.assigned?.map((a) => (
        <div className="acct-row" key={a.symbol}>
          <span>
            <span className="name">{a.symbol}</span>
            <span className="sub">counted as {a.label}, because you said so</span>
          </span>
          <Select value={a.cls} options={options} minWidth={170} onChange={(v) => assign(a.symbol, v)} />
        </div>
      ))}
      <p className="hint">
        {data.unclassified?.length
          ? 'These are left out of the percentages above rather than guessed at. Say what one is and it counts.'
          : 'Change it back to “Not classified” to leave it out again.'}
      </p>
      {err && <p className="hint" style={{ color: 'var(--bad-text)' }}>{err}</p>}
    </div>
  );
}

const ACTION = { buy: 'Buy', sell: 'Sell', use: 'Spend cash', keep: 'Keep as cash' };

function TradeRow({ t, currency }) {
  const where = t.legs?.length
    ? t.legs.map((l) => (l.accountId == null
      ? `${fmtMoney(l.amount, currency, 0)} from new money, wherever you deposit it`
      : `${fmtMoney(l.amount, currency, 0)} in ${l.name}${l.shelter ? ` (${l.shelter})` : ''}`)).join(' · ')
    : t.heldIn?.length
      ? `you already hold ${t.heldIn.map((h) => `${h.funds.join(', ')} in ${h.name}`).join('; ')}`
      : 'no fund you hold covers this yet — FinStore doesn’t pick one';
  const taxable = t.legs?.some((l) => l.realisesGains);
  return (
    <div className="ta-trade">
      <div className="ta-trade-head">
        <span><b>{ACTION[t.action]}</b> {t.action === 'use' || t.action === 'keep' ? '' : t.label}</span>
        <span className="amt">{fmtMoney(t.amount, currency, 0)}</span>
      </div>
      <div className="sub ta-where">
        {t.legs?.length ? <span className="money">{where}</span> : where}
        {taxable && <Chip tone="down" title="selling in a taxable account can realise a capital gain">may realise a gain</Chip>}
      </div>
    </div>
  );
}

function NewMoney({ data, refreshKey }) {
  const [amount, setAmount] = useState(null);
  const [mode, setMode] = useState('new-money');
  const [result, setResult] = useState(null);
  const [err, setErr] = useState(null);
  const latest = useLatest();
  const targetsKey = JSON.stringify([data.targets, data.band, data.overrides]);

  useEffect(() => {
    setErr(null);
    if (mode === 'new-money' && !(amount > 0)) { setResult(null); return; }
    const only = latest();
    api('/allocation/rebalance', { method: 'POST', body: { currency: data.currency, amount: amount || 0, mode } })
      .then(only(setResult))
      .catch(only((e) => { setResult(null); setErr(failure(e)); }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [amount, mode, data.currency, targetsKey, refreshKey]);

  return (
    <div className="ta-newmoney" style={{ marginTop: 16, paddingTop: 14, borderTop: '1px solid var(--grid)' }}>
      <div className="row ta-money" style={{ flexWrap: 'wrap', gap: 14 }}>
        <Field label={mode === 'full' ? 'Adding any new money? (optional)' : 'I have this much to invest'}>
          <MoneyInput value={amount} currency={data.currency} width={150} placeholder="2,000" onCommit={setAmount} />
        </Field>
        <Tabs value={mode} onChange={setMode} options={[
          { key: 'new-money', label: 'New money only' },
          { key: 'full', label: 'Full rebalance' },
        ]} />
      </div>
      <p className="hint" style={{ margin: '8px 0 12px' }}>
        {mode === 'new-money' ? 'Fills what is furthest below target. Sells nothing.' : 'Buys and sells to land every class on target.'}
        <Info>{mode === 'new-money'
          ? 'Splits the money across what is furthest below target, without selling anything, so nothing is realised for tax.'
          : 'Sells come from tax-sheltered accounts first, where they cost nothing at tax time.'}</Info>
      </p>
      {err && <div className="empty">{err}</div>}
      {!result && !err && mode === 'new-money' && <Empty>Enter an amount to see how it would split.</Empty>}
      {result && (
        <>
          {result.trades.length
            ? result.trades.map((t) => <TradeRow key={`${t.action}-${t.key}`} t={t} currency={data.currency} />)
            : <div className="empty">Already on target — nothing to do.</div>}
          <div className="mini-head" style={{ marginTop: 16 }}>Afterwards</div>
          <div className="ta-after">
            {result.after.map((r) => (
              <span key={r.key} className={`ta-after-item${r.outsideBand ? ' off' : ''}`}>
                {r.label} <b>{pct(r.pct)}</b> <span className="sub">target {pct(r.targetPct)}</span>
              </span>
            ))}
          </div>
          {result.notes.length > 0 && <p className="hint" style={{ marginTop: 10 }}>About these suggestions<Info>{result.notes.join(' ')}</Info></p>}
        </>
      )}
    </div>
  );
}

export function TargetAllocation({ currency, multi = false, refreshKey }) {
  const [data, setData] = useState(null);
  const [editing, setEditing] = useState(false);
  const [investing, setInvesting] = useState(false);
  const latest = useLatest();

  useEffect(() => {
    const only = latest();
    setData(null);
    setEditing(false);
    setInvesting(false);
    api(`/allocation?currency=${encodeURIComponent(currency)}`)
      .then(only(setData))
      .catch(only((e) => { setData({ available: false, reason: failure(e), classes: [], presets: [] }); }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currency, refreshKey]);

  if (!data) return <div className="card"><h3>Allocation</h3><Loading what="allocation" /></div>;

  const saved = (d) => { setData(d); setEditing(false); };

  if (!data.available) {
    return (
      <div className="card">
        <h3>Allocation</h3>
        <Empty>{data.reason}</Empty>
        {data.unclassified && <Unclassified data={data} onSaved={setData} />}
      </div>
    );
  }

  const status = !data.hasTargets
    ? <Chip tone="muted">no targets</Chip>
    : data.needsRebalance
      ? <Chip tone="down">outside the {data.band}-point band</Chip>
      : <Chip tone="up">within {data.band} points</Chip>;
  const notes = [...data.notes, 'Presets and suggestions are examples to think with, not financial advice: FinStore doesn’t know your taxes, your timeline or the money you hold elsewhere.'];

  return (
    <div className="card">
      <div className="row spread" style={{ marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
        <h3 style={{ marginBottom: 0 }}>Allocation<Info>{notes.join(' ')}</Info></h3>
        {status}
      </div>

      {editing ? (
          <TargetEditor
            data={typeof editing === 'string'
              ? { ...data, targets: data.presets.find((p) => p.key === editing).targets, preset: editing }
              : data}
            multi={multi} onSaved={saved} onCancel={() => setEditing(false)} />
        ) : (
          <>
            {data.rows.map((r) => (
              <div className="ta-row" key={r.key}>
                <div className="ta-row-head">
                  <span className="name">{r.label}</span>
                  <span className="ta-figs">
                    <b>{pct(r.pct)}</b>
                    {r.targetPct != null && <span className="sub">target {pct(r.targetPct)}</span>}
                  </span>
                </div>
                <ProgressBar pct={r.pct} mark={r.targetPct} tone={r.outsideBand ? 'warn' : 'brand'} height={9} />
                <div className="ta-row-foot">
                  <span className="sub money" style={{ marginLeft: 0 }}>{fmtMoney(r.value, currency, 0)}</span>
                  {r.driftPts != null && (
                    <span className={`ta-drift money${r.outsideBand ? ' off' : ''}`}>
                      {Math.abs(r.driftPts) < 0.05
                        ? 'on target'
                        : `${r.driftPts > 0 ? '+' : '−'}${Math.abs(r.driftPts).toFixed(1)} pts · ${fmtMoney(Math.abs(r.driftValue), currency, 0)} ${r.driftPts > 0 ? 'over' : 'under'}`}
                    </span>
                  )}
                </div>
              </div>
            ))}
            <div className="row" style={{ gap: 10, marginTop: 14, flexWrap: 'wrap' }}>
              <button className="btn" onClick={() => setEditing(true)}>{data.hasTargets ? 'Edit targets' : 'Set targets'}</button>
              {data.hasTargets && (
                <button className="btn" onClick={() => setInvesting((v) => !v)} aria-expanded={investing}>
                  {investing ? 'Hide' : 'Put money to work'}
                </button>
              )}
            </div>
          </>
        )}

      {data.hasTargets && investing && !editing && <NewMoney data={data} refreshKey={refreshKey} />}
      <Unclassified data={data} onSaved={setData} />
    </div>
  );
}
