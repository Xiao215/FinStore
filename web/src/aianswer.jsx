import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ResponsiveContainer, BarChart, Bar, LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip,
} from 'recharts';
import { usePalette, ChartLegend } from './charts.jsx';
import { IconCopy, IconDownload, IconCheck, IconArrow } from './icons.jsx';
import { parseAnswer, inlineRuns, chartOf, tableCsv, answerText, draftText, plain } from './aimarkdown.js';

// An Ask FinStore answer, drawn: prose and lists as text, a table of figures
// as a chart (with the table a click away and a CSV to take elsewhere), and
// anything written for someone else as a draft with a Copy button. All of it
// is React text — nothing the model wrote is ever parsed as HTML.

const Inline = ({ text }) => inlineRuns(text).map((r, j) => (r.bold ? <b key={j}>{r.text}</b> : <React.Fragment key={j}>{r.text}</React.Fragment>));

export function copyText(text) {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
  // Older browsers and plain-http pages: the textarea fallback.
  const ta = document.createElement('textarea');
  ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.opacity = '0';
  document.body.appendChild(ta); ta.select();
  try { document.execCommand('copy'); } finally { ta.remove(); }
  return Promise.resolve();
}

export function downloadText(name, text, type = 'text/plain') {
  const url = URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` }));
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const stamp = () => new Date().toISOString().slice(0, 10);
const slug = (s) => plain(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'table';

/** A button that says "Copied" for a moment after it has. */
export function CopyButton({ text, label = 'Copy', className = 'ai-tool-btn' }) {
  const [done, setDone] = useState(false);
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <button type="button" className={className} onClick={() => {
      copyText(typeof text === 'function' ? text() : text).then(() => {
        setDone(true);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setDone(false), 1400);
      }, () => {});
    }}>
      {done ? <IconCheck size={13} aria-hidden="true" /> : <IconCopy size={13} aria-hidden="true" />}
      {done ? 'Copied' : label}
    </button>
  );
}

const compact = (v, prefix, pct) => {
  if (v == null || !Number.isFinite(v)) return '—';
  if (pct) return `${Math.round(v * 10) / 10}%`;
  const a = Math.abs(v);
  const n = a >= 1e6 ? `${(a / 1e6).toFixed(1)}M` : a >= 1e4 ? `${Math.round(a / 1e3)}k` : a >= 1e3 ? `${(a / 1e3).toFixed(1)}k` : `${Math.round(a)}`;
  const pre = /[A-Za-z]$/.test(prefix) ? `${prefix} ` : prefix;
  return `${v < 0 ? '−' : ''}${pre}${n}`;
};
const exact = (v, prefix, pct) => {
  if (v == null || !Number.isFinite(v)) return '—';
  if (pct) return `${v}%`;
  const pre = /[A-Za-z]$/.test(prefix) ? `${prefix} ` : prefix;
  const n = Math.abs(v).toLocaleString(undefined, { minimumFractionDigits: Number.isInteger(v) ? 0 : 2, maximumFractionDigits: 2 });
  return `${v < 0 ? '−' : ''}${pre}${n}`;
};

function ChartTip({ active, payload, label, series }) {
  if (!active || !payload?.length) return null;
  return (
    <div className="tooltip-card">
      <div className="tt-label">{label}</div>
      {payload.map((p) => {
        const s = series.find((x) => x.name === p.dataKey);
        return (
          <div key={p.dataKey} className="tt-row">
            <span className="swatch" style={{ width: 8, height: 8, borderRadius: 2, background: p.color, display: 'inline-block' }} />
            <span>{p.dataKey}</span>
            <span className="tt-val">{exact(p.value, s?.prefix || '', s?.pct)}</span>
          </div>
        );
      })}
    </div>
  );
}

const COLORS = ['s1', 's2', 's3'];
const colorFor = (pal, s, i) => {
  if (/\bCAD\b/.test(s.name)) return pal.s2;
  if (/\bUSD\b/.test(s.name)) return pal.s1;
  return pal[COLORS[i % COLORS.length]] || pal.muted;
};

function AnswerChart({ chart }) {
  const pal = usePalette();
  const { data, series, time } = chart;
  const first = series[0];
  const tick = (v) => compact(v, series.length === 1 || series.every((s) => s.prefix === first.prefix) ? first.prefix : '', first.pct);
  const legend = series.length > 1 && <ChartLegend items={series.map((s, i) => ({ label: s.name, color: colorFor(pal, s, i) }))} />;
  const grid = <CartesianGrid stroke={pal.grid} vertical={false} />;
  const tip = <Tooltip content={<ChartTip series={series} />} cursor={{ fill: 'rgba(128,128,128,0.06)' }} />;
  const axisProps = { tick: { fill: pal.muted, fontSize: 11 }, axisLine: { stroke: pal.baseline }, tickLine: false };

  // Over time: columns, or a line once there are too many for columns to read.
  if (time) {
    const asLine = chart.line;
    const Chart = asLine ? LineChart : BarChart;
    return (
      <div className="chart ai-chart">
        <ResponsiveContainer width="100%" height={190}>
          <Chart data={data} margin={{ top: 8, right: 6, bottom: 0, left: 0 }} barCategoryGap="22%" barGap={2}>
            {grid}
            <XAxis dataKey="label" {...axisProps} interval="preserveStartEnd" minTickGap={6}
              tickFormatter={(l) => String(l).replace(/\s*\(.*\)$/, '').slice(0, 8)} />
            <YAxis {...axisProps} width={52} tickFormatter={tick} />
            {tip}
            {series.map((s, i) => (asLine
              ? <Line key={s.name} dataKey={s.name} stroke={colorFor(pal, s, i)} strokeWidth={2} dot={false} isAnimationActive={false} connectNulls />
              : <Bar key={s.name} dataKey={s.name} fill={colorFor(pal, s, i)} radius={[3, 3, 0, 0]} isAnimationActive={false} />))}
          </Chart>
        </ResponsiveContainer>
        {legend}
      </div>
    );
  }
  // A ranking: horizontal bars, largest first as the table had them.
  const h = Math.min(420, Math.max(110, data.length * (18 + 8 * series.length) + 24));
  return (
    <div className="chart ai-chart">
      <ResponsiveContainer width="100%" height={h}>
        <BarChart data={data} layout="vertical" margin={{ top: 0, right: 12, bottom: 0, left: 0 }} barCategoryGap={6} barGap={1}>
          <XAxis type="number" hide />
          <YAxis type="category" dataKey="label" width={112} tick={{ fill: pal.ink2, fontSize: 11.5 }} axisLine={false} tickLine={false}
            tickFormatter={(l) => (String(l).length > 17 ? `${String(l).slice(0, 16)}…` : l)} />
          {tip}
          {series.map((s, i) => (
            <Bar key={s.name} dataKey={s.name} fill={colorFor(pal, s, i)} barSize={series.length > 1 ? 9 : 14} radius={[0, 3, 3, 0]} isAnimationActive={false} />
          ))}
        </BarChart>
      </ResponsiveContainer>
      {legend}
    </div>
  );
}

function AnswerTable({ table }) {
  const chart = useMemo(() => chartOf(table), [table]);
  const [view, setView] = useState(chart && !chart.list ? 'chart' : 'table');
  const numeric = useMemo(() => new Set(chart?.series.map((s) => s.index) || []), [chart]);
  return (
    <figure className="ai-table">
      {view === 'chart' && chart ? <AnswerChart chart={chart} /> : (
        <div className="ai-table-scroll">
          <table>
            <thead><tr>{table.header.map((h, j) => <th key={j} className={numeric.has(j) ? 'num' : undefined}><Inline text={h} /></th>)}</tr></thead>
            <tbody>
              {table.rows.map((r, i) => (
                <tr key={i}>{r.map((c, j) => <td key={j} className={numeric.has(j) ? 'num money' : undefined}><Inline text={c} /></td>)}</tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <figcaption className="ai-tools-row">
        {chart && (
          <span className="ai-seg" role="group" aria-label="Show as">
            <button type="button" className={view === 'chart' ? 'on' : ''} aria-pressed={view === 'chart'} onClick={() => setView('chart')}>Chart</button>
            <button type="button" className={view === 'table' ? 'on' : ''} aria-pressed={view === 'table'} onClick={() => setView('table')}>Table</button>
          </span>
        )}
        <button type="button" className="ai-tool-btn" onClick={() => downloadText(`finstore-${slug(table.header[0])}-${stamp()}.csv`, tableCsv(table), 'text/csv')}>
          <IconDownload size={13} aria-hidden="true" />CSV
        </button>
        <CopyButton text={() => [table.header, ...table.rows].map((r) => r.map(plain).join('\t')).join('\n')} />
      </figcaption>
    </figure>
  );
}

function Draft({ lines }) {
  // Inside, a draft is written like an answer (paragraphs, lists, a table),
  // so it is drawn like one; Copy takes it as plain text for an email.
  const inner = useMemo(() => parseAnswer(lines.join('\n')).filter((b) => b.type !== 'draft'), [lines]);
  return (
    <div className="ai-draft">
      <div className="ai-draft-head">
        <span>Draft</span>
        <CopyButton text={() => draftText(lines)} />
      </div>
      <Blocks blocks={inner} />
    </div>
  );
}

function List({ items }) {
  // Two levels at most: an item at depth 1 hangs under the item before it.
  const top = [];
  for (const it of items) {
    if (it.depth && top.length) top[top.length - 1].kids.push(it);
    else top.push({ ...it, kids: [] });
  }
  return (
    <ul>
      {top.map((it, i) => (
        <li key={i}>
          <Inline text={it.text} />
          {it.kids.length > 0 && <ul>{it.kids.map((k, j) => <li key={j}><Inline text={k.text} /></li>)}</ul>}
        </li>
      ))}
    </ul>
  );
}

function Blocks({ blocks }) {
  return blocks.map((b, i) => {
    if (b.type === 'table') return <AnswerTable key={i} table={b} />;
    if (b.type === 'draft') return <Draft key={i} lines={b.lines} />;
    if (b.type === 'list') return <List key={i} items={b.items} />;
    return <p key={i}>{b.lines.map((l, j) => <React.Fragment key={j}>{j > 0 && <br />}<Inline text={l} /></React.Fragment>)}</p>;
  });
}

export function Prose({ text }) {
  const blocks = useMemo(() => parseAnswer(text), [text]);
  return <Blocks blocks={blocks} />;
}

const PAGE_LABEL = { Transactions: 'Transactions', Month: 'Spending', Wealth: 'Wealth', Plan: 'Plan', Home: 'Home', Accounts: 'Accounts & data' };

/** Under an answer: the pages its figures came from. */
export function AnswerExtras({ links, onNavigate }) {
  if (!links?.length) return null;
  return (
    <div className="ai-links" aria-label="See it in FinStore">
      {links.map((l, i) => (
        <button key={i} type="button" className="ai-link" title={`Open ${PAGE_LABEL[l.page] || l.page}`}
          onClick={() => onNavigate?.({ page: l.page, params: l.params || {} })}>
          <span className="ai-link-page">{PAGE_LABEL[l.page] || l.page}</span>
          {l.label && l.label !== l.page && <span className="ai-link-what">{l.label}</span>}
          <IconArrow size={12} aria-hidden="true" />
        </button>
      ))}
    </div>
  );
}

/** Copy the answer as text, or keep it as a Markdown file. */
export function AnswerActions({ question, answer }) {
  return (
    <>
      <CopyButton text={() => answerText(answer)} className="link-btn ai-meta-btn" />
      <button type="button" className="link-btn ai-meta-btn"
        onClick={() => downloadText(`finstore-answer-${stamp()}.md`, `# ${question}\n\n${answer}\n\n_From Ask FinStore, ${stamp()}._\n`, 'text/markdown')}>
        <IconDownload size={13} aria-hidden="true" />Save
      </button>
    </>
  );
}
