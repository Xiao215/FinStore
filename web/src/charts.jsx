import React, { useEffect, useState } from 'react';
import {
  ResponsiveContainer, LineChart, Line, BarChart, Bar, XAxis, YAxis,
  CartesianGrid, Tooltip, Area, ComposedChart, ReferenceLine,
} from 'recharts';
import { fmtMoney, fmtCompact, addDays } from './api.js';

// Recharts writes colors as SVG attributes, where var() isn't resolved —
// so resolve the theme in JS and re-render on OS theme change.
// Series colors are the first slots of the ledger palette below, so line/bar
// charts and part-to-whole marks read as one system (keep in step with theme.css).
// s1 green = value/assets/USD, s2 indigo = debts/spending/CAD, s3 gold = income;
// every pair that shares a chart is validated (worst CVD ΔE 8.5, normal 17.1).
const LIGHT = {
  s1: '#2563eb', s2: '#7c3aed', s3: '#0d9488',
  grid: '#e8ecf2', baseline: '#cbd5e1', muted: '#64748b',
  ink2: '#475569', surface: '#ffffff', dim: '#94a3b8',
  good: '#059669', bad: '#dc2626',
};
const DARK = {
  s1: '#3b82f6', s2: '#a78bfa', s3: '#2dd4bf',
  grid: '#1e2430', baseline: '#2e3748', muted: '#707c8e',
  ink2: '#a0aab8', surface: '#11141b', dim: '#475569',
  good: '#34d399', bad: '#f87171',
};

const isDarkNow = () => {
  const forced = typeof document !== 'undefined' ? document.documentElement.dataset.theme : null;
  if (forced === 'dark') return true;
  if (forced === 'light') return false;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
};

export function usePalette() {
  const [dark, setDark] = useState(isDarkNow);
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const sync = () => setDark(isDarkNow());
    mq.addEventListener('change', sync);
    const mo = new MutationObserver(sync);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => {
      mq.removeEventListener('change', sync);
      mo.disconnect();
    };
  }, []);
  return dark ? DARK : LIGHT;
}

export const seriesFor = (currency) => (currency === 'CAD' ? 's2' : 's1');

// Privacy mode (body.privacy, shell.css) blurs every figure a chart draws
// without the page doing anything: all SVG text inside a Recharts wrapper
// (axis ticks, value labels, the end label), each tooltip's values (.tt-val),
// and anything here marked .money (the donut's centre, a focus line). A chart
// drawn by hand rather than through this file should sit inside an element
// with class "chart", or mark its figures .money, to be covered the same way.

function Tip({ active, payload, label, currency, labelFmt }) {
  if (!active || !payload?.length) return null;
  // An Area + Line pair on the same dataKey (line with wash) reports twice; keep the stroked one
  const byName = new Map();
  for (const p of payload) {
    const prev = byName.get(p.name);
    if (!prev || (prev.stroke === 'none' && p.stroke && p.stroke !== 'none')) byName.set(p.name, p);
  }
  const items = [...byName.values()].filter((p) => p.dataKey !== 'start'); // flat reference line — noise in a tooltip
  // When value and money-in are both present, their difference is the number
  // people hover for — show it as computed rows. Two windows can apply at once:
  // gain since the window start (vs the rebased money-in line) and all-time gain
  // as of this day (vs the raw baseline, which covers each account's full
  // history). When they agree — the window reaches back to day one — one row.
  const vRow = items.find((p) => p.dataKey === 'value');
  const mRow = items.find((p) => p.dataKey === 'investedR');
  const windowGain = vRow && mRow ? vRow.value - mRow.value : null;
  const investedAll = vRow?.payload?.invested;
  const allGain = vRow && investedAll != null ? vRow.value - investedAll : null;
  const sameGain = windowGain != null && allGain != null && Math.round(windowGain) === Math.round(allGain);
  const gains = [];
  if (windowGain != null) gains.push({ label: allGain != null && !sameGain ? 'Market gain — window' : 'Market gain', v: windowGain });
  if (allGain != null && !sameGain) gains.push({ label: 'Market gain — all time', v: allGain });
  const heading = labelFmt ? labelFmt(label) : label;
  return (
    <div className="tooltip-card">
      {heading ? <div className="tt-label">{heading}</div> : null}
      {items.map((p, i) => (
        <div className="tt-row" key={`${p.dataKey}-${i}`}>
          <span className="swatch" style={{ width: 8, height: 8, borderRadius: 2, background: (p.stroke && p.stroke !== 'none' ? p.stroke : p.fill), display: 'inline-block' }} />
          <span>{p.name}</span>
          <span className="tt-val">{fmtMoney(p.value, p.payload.currency || currency)}</span>
        </div>
      ))}
      {gains.map((g, i) => (
        <div className="tt-row" key={g.label} style={i === 0 ? { borderTop: '1px solid var(--grid)', marginTop: 4, paddingTop: 4 } : undefined}>
          <span className="swatch" style={{ width: 8, height: 8, borderRadius: 2, background: g.v >= 0 ? 'var(--good-text)' : 'var(--bad-text)', display: 'inline-block' }} />
          <span>{g.label}</span>
          <span className="tt-val" style={{ color: g.v >= 0 ? 'var(--good-text)' : 'var(--bad-text)' }}>
            {g.v >= 0 ? '+' : '−'}{fmtMoney(Math.abs(g.v), currency)}
          </span>
        </div>
      ))}
    </div>
  );
}

const monthTick = (d) => new Date(d + 'T12:00:00').toLocaleString('en-US', { month: 'short' });
const dayTick = (d) => new Date(d + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const dateLabel = (d) => new Date(d + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

const axis = (pal) => ({
  tick: { fill: pal.muted, fontSize: 11 },
  axisLine: { stroke: pal.baseline },
  tickLine: false,
});

// Daily series + minTickGap let recharts pick whichever dates happen to be far
// enough apart, so two ticks land inside one month and the axis reads
// "Feb Feb Mar Mar". Pin the ticks to the first date OF each month instead, then
// thin them evenly — a month is named once, in the right place. January carries
// the year, so a series crossing New Year says so without a second axis row.
const monthAnchors = (dates) => {
  const first = new Map();
  for (const d of dates) if (!first.has(d.slice(0, 7))) first.set(d.slice(0, 7), d);
  return [...first.values()];
};
const thin = (arr, max) => (arr.length <= max ? arr : arr.filter((_, i) => i % Math.ceil(arr.length / max) === 0));
const monthTickY = (d) => {
  const dt = new Date(d + 'T12:00:00');
  const m = dt.toLocaleString('en-US', { month: 'short' });
  return dt.getMonth() === 0 ? `${m} '${String(dt.getFullYear()).slice(2)}` : m;
};

// One call site for every dated x-axis: day ticks on short windows, one anchored
// (and year-stamped) tick per month on long ones.
const timeAxis = (pal, dates, max = 8) => {
  const spanDays = dates.length < 2 ? 0 : (new Date(dates[dates.length - 1]) - new Date(dates[0])) / 86400000;
  return spanDays > 120
    ? { ...axis(pal), ticks: thin(monthAnchors(dates), max), tickFormatter: monthTickY, interval: 0 }
    : { ...axis(pal), tickFormatter: dayTick, minTickGap: 48 };
};

// Endpoint decoration for the one line a chart is about: a dot on a surface ring
// plus its current value in ink. Labels stay selective — the axis, legend and
// tooltip carry every other point — and the text wears an ink token, never the
// series colour. Charts using it need right margin for the label to live in.
function endLabel({ data, dataKey, color, pal, currency }) {
  let last = -1;
  data.forEach((p, i) => { if (p[dataKey] != null) last = i; });
  return (props) => {
    const { cx, cy, index } = props;
    if (index !== last || cx == null || cy == null) return null;
    return (
      <g key="end" style={{ pointerEvents: 'none' }}>
        <circle cx={cx} cy={cy} r={4} fill={color} stroke={pal.surface} strokeWidth={2} />
        <text className="money" x={cx + 9} y={cy + 4} fill={pal.ink2} fontSize={11} fontWeight={600}>
          {fmtCompact(data[last][dataKey], currency)}
        </text>
      </g>
    );
  };
}

// Single-series net worth line over a soft gradient wash. No legend: title names it.
// `fit` scales the axis to the data rather than from zero, for a small line
// whose point is the movement (Home's card).
export function NetWorthChart({ data, currency, height = 200, fit = false }) {
  const pal = usePalette();
  const color = pal[seriesFor(currency)];
  const gid = React.useId().replace(/[^a-zA-Z0-9]/g, '');
  return (
    <ResponsiveContainer width="100%" height={height}>
      <ComposedChart data={data} margin={{ top: 8, right: 52, bottom: 0, left: 0 }}>
        <defs>
          <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity={0.22} />
            <stop offset="100%" stopColor={color} stopOpacity={0.02} />
          </linearGradient>
        </defs>
        <CartesianGrid stroke={pal.grid} vertical={false} strokeWidth={1} />
        <XAxis dataKey="date" {...timeAxis(pal, data.map((p) => p.date))} />
        <YAxis {...axis(pal)} tickFormatter={(v) => fmtCompact(v, currency)} width={54} domain={fit ? ['auto', 'auto'] : undefined} />
        <Tooltip content={<Tip currency={currency} labelFmt={dateLabel} />} cursor={{ stroke: pal.baseline }} />
        <Area type="monotone" dataKey="net" name="Net worth" stroke="none" fill={`url(#${gid})`} fillOpacity={1} tooltipType="none" isAnimationActive={false} />
        <Line type="monotone" dataKey="net" name="Net worth" stroke={color} strokeWidth={2}
          dot={endLabel({ data, dataKey: 'net', color, pal, currency })}
          activeDot={{ r: 4, stroke: pal.surface, strokeWidth: 2 }} isAnimationActive={false} />
      </ComposedChart>
    </ResponsiveContainer>
  );
}

// Two lines (assets, debts) — legend rendered by the caller via <ChartLegend>.
export function AssetsDebtsChart({ data, currency, height = 200 }) {
  const pal = usePalette();
  return (
    <ResponsiveContainer width="100%" height={height}>
      <LineChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
        <CartesianGrid stroke={pal.grid} vertical={false} strokeWidth={1} />
        <XAxis dataKey="date" {...timeAxis(pal, data.map((p) => p.date))} />
        <YAxis {...axis(pal)} tickFormatter={(v) => fmtCompact(v, currency)} width={54} />
        <Tooltip content={<Tip currency={currency} labelFmt={dateLabel} />} cursor={{ stroke: pal.baseline }} />
        <Line type="monotone" dataKey="assets" name="Assets" stroke={pal.s1} strokeWidth={2}
          dot={false} activeDot={{ r: 4, stroke: pal.surface, strokeWidth: 2 }} isAnimationActive={false} />
        <Line type="monotone" dataKey="debts" name="Debts" stroke={pal.s2} strokeWidth={2}
          dot={false} activeDot={{ r: 4, stroke: pal.surface, strokeWidth: 2 }} isAnimationActive={false} />
      </LineChart>
    </ResponsiveContainer>
  );
}

// Grouped monthly columns: income vs spending (legend via <ChartLegend>).
export function IncomeSpendChart({ data, currency, height = 210 }) {
  const pal = usePalette();
  return (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 0 }} barCategoryGap="28%" barGap={2}>
        <CartesianGrid stroke={pal.grid} vertical={false} strokeWidth={1} />
        <XAxis dataKey="month" {...axis(pal)} tickFormatter={(m) => monthTick(m + '-15')} />
        <YAxis {...axis(pal)} tickFormatter={(v) => fmtCompact(v, currency)} width={54} />
        <Tooltip content={<Tip currency={currency} />} cursor={{ fill: 'rgba(128,128,128,0.06)' }} />
        <Bar dataKey="income" name="Income" fill={pal.s3} barSize={13} radius={[4, 4, 0, 0]} isAnimationActive={false} />
        <Bar dataKey="spend" name="Spending" fill={pal.s2} barSize={13} radius={[4, 4, 0, 0]} isAnimationActive={false} />
      </BarChart>
    </ResponsiveContainer>
  );
}

// Cumulative daily spend: current month (accent) vs previous (de-emphasis).
export function CumulativeSpendChart({ data, currency, height = 210 }) {
  const pal = usePalette();
  const color = pal[seriesFor(currency)];
  return (
    <ResponsiveContainer width="100%" height={height}>
      <LineChart data={data} margin={{ top: 8, right: 52, bottom: 0, left: 0 }}>
        <CartesianGrid stroke={pal.grid} vertical={false} strokeWidth={1} />
        <XAxis dataKey="day" {...axis(pal)} minTickGap={28} />
        <YAxis {...axis(pal)} tickFormatter={(v) => fmtCompact(v, currency)} width={54} />
        <Tooltip content={<Tip currency={currency} labelFmt={(d) => `Day ${d}`} />} cursor={{ stroke: pal.baseline }} />
        <Line type="monotone" dataKey="prev" name="Last month" stroke={pal.dim} strokeWidth={2}
          dot={false} activeDot={{ r: 4, stroke: pal.surface, strokeWidth: 2 }} isAnimationActive={false} />
        {/* This month stops at today, so its end-dot doubles as a "you are here". */}
        <Line type="monotone" dataKey="cur" name="This month" stroke={color} strokeWidth={2}
          dot={endLabel({ data, dataKey: 'cur', color, pal, currency })}
          activeDot={{ r: 4, stroke: pal.surface, strokeWidth: 2 }} isAnimationActive={false} />
      </LineChart>
    </ResponsiveContainer>
  );
}

// Categorical palette for part-to-whole marks (category splits, stacked bars).
// Distinct hues derived from the warm-ledger theme: terracotta, ink indigo,
// banker's green, ochre gold, mulberry — spread far enough apart to stay legible
// in both light and dark modes.
const RAMP_LIGHT = ['#2563eb', '#7c3aed', '#0d9488', '#475569', '#db2777'];
const RAMP_DARK = ['#3b82f6', '#a78bfa', '#2dd4bf', '#94a3b8', '#f472b6'];

// Identity colours for part-to-whole marks drawn outside this file (the month's
// category split, for one).
export function useRamp() {
  const pal = usePalette();
  return pal === DARK ? RAMP_DARK : RAMP_LIGHT;
}

// Cash balance: what happened, then what's expected. One line changes texture at
// today rather than starting a second chart — the projection is a continuation
// of the same number, and a dashed stroke says "estimate" without needing a
// caption. The zero line only appears when the projection actually threatens it,
// where it stops being decoration and becomes the point.
export function ForecastChart({ series, currency, asOf, height = 230 }) {
  const pal = usePalette();
  const gid = React.useId().replace(/[^a-zA-Z0-9]/g, '');
  const color = pal[seriesFor(currency)];
  const dips = series.some((p) => (p.projected ?? p.actual ?? 0) < 0);
  return (
    <ResponsiveContainer width="100%" height={height}>
      <ComposedChart data={series} margin={{ top: 8, right: 56, bottom: 0, left: 0 }}>
        <defs>
          <linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity={0.2} />
            <stop offset="100%" stopColor={color} stopOpacity={0.02} />
          </linearGradient>
        </defs>
        <CartesianGrid stroke={pal.grid} vertical={false} strokeWidth={1} />
        <XAxis dataKey="date" {...timeAxis(pal, series.map((p) => p.date))} />
        <YAxis {...axis(pal)} tickFormatter={(v) => fmtCompact(v, currency)} width={54} domain={['auto', 'auto']} />
        <Tooltip content={<Tip currency={currency} labelFmt={dateLabel} />} cursor={{ stroke: pal.baseline }} />
        <Area type="monotone" dataKey="actual" name="Balance" stroke="none" fill={`url(#${gid})`} fillOpacity={1} tooltipType="none" isAnimationActive={false} />
        {dips && <ReferenceLine y={0} stroke={pal.bad} strokeWidth={1} strokeDasharray="4 4" />}
        <ReferenceLine x={asOf} stroke={pal.baseline} strokeWidth={1}
          label={{ value: 'today', position: 'insideTopLeft', fill: pal.muted, fontSize: 10.5, offset: 6 }} />
        <Line type="monotone" dataKey="actual" name="Balance" stroke={color} strokeWidth={2}
          dot={false} activeDot={{ r: 4, stroke: pal.surface, strokeWidth: 2 }} isAnimationActive={false} connectNulls={false} />
        <Line type="monotone" dataKey="projected" name="Projected" stroke={color} strokeWidth={2}
          strokeDasharray="5 4" strokeOpacity={0.75}
          dot={endLabel({ data: series, dataKey: 'projected', color, pal, currency })}
          activeDot={{ r: 4, stroke: pal.surface, strokeWidth: 2 }} isAnimationActive={false} connectNulls={false} />
      </ComposedChart>
    </ResponsiveContainer>
  );
}

// Duration selector + client-side window slicing, shared by any dated-series
// chart. Children is a render function receiving (slicedData, from); when a
// window has fewer than 2 points it falls back to everything, with a hint.
const RANGES = [
  { key: '1M', days: 30 }, { key: '3M', days: 90 }, { key: '6M', days: 180 },
  { key: 'YTD' }, { key: 'All' },
];

export function Windowed({ data, dates, children }) {
  const [range, setRange] = React.useState('All');
  const domain = dates ?? data?.map((p) => p.date) ?? [];
  if (!domain.length) return children(data ?? [], null);

  const last = domain[domain.length - 1];
  const r = RANGES.find((x) => x.key === range);
  let from = null;
  if (r?.days) from = addDays(last, -r.days);
  else if (range === 'YTD') from = last.slice(0, 4) + '-01-01';
  const rangeTooShort = from ? domain.filter((d) => d >= from).length < 2 : false;
  if (rangeTooShort) from = null;
  const sliced = data && from ? data.filter((p) => p.date >= from) : data;

  return (
    <div>
      <div className="row" style={{ justifyContent: 'flex-end', marginBottom: 6 }}>
        <div className="seg">
          {RANGES.map((x) => (
            <button key={x.key} className={range === x.key ? 'active' : ''} onClick={() => setRange(x.key)}>{x.key}</button>
          ))}
        </div>
      </div>
      {rangeTooShort && <p className="hint" style={{ textAlign: 'right' }}>not enough history for that window yet — showing everything</p>}
      {children(sliced, from)}
    </div>
  );
}

export function ChartLegend({ items }) {
  return (
    <div className="legend">
      {items.map(({ label, color, line }) => (
        <span className="key" key={label}>
          <span className={line ? 'line-key' : 'swatch'} style={{ background: color }} />
          {label}
        </span>
      ))}
    </div>
  );
}
