import React, { useEffect, useState } from 'react';
import { api, fmtMoney, fmtCompact } from './api.js';
import { usePalette, useRamp } from './charts.jsx';
import { fmtMonthLong, Loading, Empty, ErrorState, Info } from './ui.jsx';
import './flow.css';
import './spending.css';

// Money flow — one month as a Sankey.
//
// Drawn by hand rather than with recharts' Sankey, which owns its own node
// placement, label rules and colours: the whole point here is that a ribbon is
// tinted by where the money came FROM and where it went TO, that the middle
// column is captioned rather than crowded, and that a leaf is a way into the
// transactions behind it. None of those are settings.
//
// The server (server/flow.js) guarantees the arithmetic: links out of a node sum
// to that node, and each column sums to the month. So this file never adds
// anything up — it only turns values into pixels, which means a bug here can
// make the picture ugly but not untrue.

const NODE_W = 11;
// The middle column carries its caption above the node, so it needs the room; the
// other two label sideways and can sit closer together.
const GAP = [14, 30, 13];
const PAD_TOP = 16;
const PAD_BOTTOM = 18;
// A node worth 0.3% of the month still exists, and a hairline says so. Below two
// lines of text, though, a label would overlap its neighbour's — those nodes are
// left to the tooltip rather than fought over.
const MIN_H = 2.5;
const LABEL_MIN_H = 11;

const toneColors = (pal, ramp) => ({
  income: pal.s3,        // gold, the income colour everywhere else in the app
  committed: pal.s2,     // indigo, which already means spending on every chart
  everyday: ramp[0],     // terracotta, far enough from indigo to read at 35%
  kept: pal.s1,          // green, which already means value kept
  shortfall: pal.bad,
});

const truncate = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// Measured off a node held in state rather than a ref: the wrapper doesn't exist
// until the fetch lands, and an effect that runs once against a ref that was
// still null leaves the diagram permanently 0px wide.
function useWidth(el) {
  const [w, setW] = useState(0);
  useEffect(() => {
    if (!el) return undefined;
    const ro = new ResizeObserver(([e]) => setW(e.contentRect.width));
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return w;
}

// Node placement and ribbon geometry. Every column sums to the same total, so
// one scale serves all three — which is what makes a ribbon the same thickness
// at both ends, and therefore what makes it readable as a quantity.
function layout(data, width) {
  const cols = [0, 1, 2].map((c) => data.nodes.filter((n) => n.column === c));
  const padL = Math.max(74, Math.min(132, width * 0.17));
  const padR = Math.max(86, Math.min(152, width * 0.2));
  const xs = [padL, 0, Math.max(padL + 60, width - padR - NODE_W)];
  xs[1] = (xs[0] + xs[2]) / 2;

  // Height follows the leaf count, and generously: the tighter it gets the more
  // leaves fall under the label threshold and the more the diagram has to be
  // hovered to be read at all.
  const target = Math.max(320, cols[2].length * 34 + 60);
  const room = target - PAD_TOP - PAD_BOTTOM;
  const scale = Math.min(...cols.map((ns, c) => (room - (ns.length - 1) * GAP[c]) / (data.total || 1)));

  const heights = cols.map((ns, c) => {
    const hs = ns.map((n) => Math.max(MIN_H, n.value * scale));
    return { hs, colH: hs.reduce((a, b) => a + b, 0) + (ns.length - 1) * GAP[c] };
  });
  // Clamped hairlines can push a column past the height that was asked for, so
  // the tallest column has the final say — a clipped diagram is worse than a
  // slightly taller card.
  const height = Math.max(target, ...heights.map((h) => h.colH + PAD_TOP + PAD_BOTTOM));

  const pos = new Map();
  cols.forEach((ns, c) => {
    let y = (height - heights[c].colH) / 2;
    ns.forEach((n, i) => {
      pos.set(n.id, { node: n, x: xs[c], y, h: heights[c].hs[i], col: c });
      y += heights[c].hs[i] + GAP[c];
    });
  });

  // Ribbons stack in reading order at both ends — sorted by where they leave,
  // then by where they land — which is what keeps them from crossing each other
  // between two nodes that are already in the right order.
  const outAt = new Map();
  const inAt = new Map();
  const ribbons = [...data.links]
    .sort((a, b) => (pos.get(a.source).y - pos.get(b.source).y) || (pos.get(a.target).y - pos.get(b.target).y))
    .map((link) => {
      const s = pos.get(link.source);
      const t = pos.get(link.target);
      const th = Math.max(1, link.value * scale);
      const sy = s.y + (outAt.get(link.source) || 0);
      const ty = t.y + (inAt.get(link.target) || 0);
      outAt.set(link.source, (outAt.get(link.source) || 0) + th);
      inAt.set(link.target, (inAt.get(link.target) || 0) + th);
      const x0 = s.x + NODE_W;
      const x1 = t.x;
      const cx = (x0 + x1) / 2;
      return {
        link,
        source: s.node,
        target: t.node,
        x0,
        x1,
        d: `M${x0},${sy} C${cx},${sy} ${cx},${ty} ${x1},${ty}`
          + ` L${x1},${ty + th} C${cx},${ty + th} ${cx},${sy + th} ${x0},${sy + th} Z`,
      };
    });

  return { height, pos, ribbons };
}

// ---------- the sentences ----------
// A ribbon is only worth hovering if the answer is a sentence rather than the
// number that's already printed next to it.
const BRANCH = { committed: 'committed spending', everyday: 'everyday spending', kept: 'the money you kept' };

function linkSentence(r, currency) {
  const amt = fmtMoney(r.link.value, currency, 0);
  if (r.source.tone === 'shortfall') return `${amt} came out of savings to cover ${BRANCH[r.target.tone]}.`;
  if (r.source.column === 0) {
    return r.target.tone === 'kept'
      ? `${amt} of your ${r.source.label.toLowerCase()} stayed.`
      : `${amt} of your ${r.source.label.toLowerCase()} went to ${BRANCH[r.target.tone]}.`;
  }
  // One "Kept" leaf (leaf:kept:all): where the kept money went next is not
  // split until contributions are reconciled against balances (server/flow.js).
  if (r.source.tone === 'kept') return `${amt} kept this month.`;
  return `${amt} of ${BRANCH[r.source.tone]} went to ${r.target.label.toLowerCase()}.`;
}

// `clickable` is passed in rather than re-derived: promising "click to see the
// charges" on a folded tail that leads nowhere is the kind of small lie that
// makes people stop trusting the rest of the page.
function nodeSentence(node, data, clickable) {
  const { currency, total, notes } = data;
  const amt = fmtMoney(node.value, currency, 0);
  const share = total ? Math.round((node.value / total) * 100) : 0;
  const more = clickable ? ' Click to see the charges.' : '';
  switch (node.tone) {
    case 'income':
      return `${amt} across ${node.payments} deposit${node.payments === 1 ? '' : 's'} — ${share}% of what funded the month.`;
    case 'shortfall':
      return `${amt} more went out than came in, so the difference came from money you already had.`;
    case 'committed':
      return node.column === 1
        ? `${amt} on merchants that charge you on a rhythm — ${notes.committedShare}% of everything you spent.`
        : `${amt} of committed spending.${more}`;
    case 'everyday':
      return node.column === 1
        ? `${amt} on everything decided inside the month rather than before it.`
        : `${amt} of everyday spending.${more}`;
    case 'kept':
      if (node.column === 1) {
        return notes.savingsRate != null
          ? `${amt} left after spending. Savings rate this month, counting payroll and vests: ${Math.round(notes.savingsRate)}%.`
          : `${amt} left after spending.`;
      }
      return `${amt} kept this month.`;
    default:
      return amt;
  }
}

export default function MoneyFlow({ currency, month, refreshKey, onNavigate }) {
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [hot, setHot] = useState(null);   // what's under the pointer, and where
  const [wrap, setWrap] = useState(null);
  const width = useWidth(wrap);
  const pal = usePalette();
  const ramp = useRamp();
  const uid = React.useId().replace(/[^a-zA-Z0-9]/g, '');

  useEffect(() => {
    let live = true;
    setData(null);
    setHot(null);
    setFailed(false);
    const qs = new URLSearchParams();
    if (currency) qs.set('currency', currency);
    if (month) qs.set('month', month);
    api(`/flow?${qs}`)
      .then((d) => { if (live) setData(d); })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [currency, month, refreshKey, retry]);

  if (failed) return <ErrorState what="The flow" onRetry={() => setRetry((n) => n + 1)} />;
  if (!data) return <Loading />;
  if (!data.available) {
    return <Empty>Nothing to draw for {fmtMonthLong(data.month)}: {data.reason}.</Empty>;
  }

  const colors = toneColors(pal, ramp);
  const { notes } = data;
  const L = width > 0 ? layout(data, width) : null;
  const narrow = width > 0 && width < 520;

  const summary = notes.fromSavings
    ? `${fmtMonthLong(data.month)}: ${fmtMoney(notes.income, data.currency, 0)} came in and `
      + `${fmtMoney(notes.spend, data.currency, 0)} went out, so ${fmtMoney(notes.shortfall, data.currency, 0)} came from savings.`
    : `${fmtMonthLong(data.month)}: ${fmtMoney(notes.income, data.currency, 0)} came in, `
      + `${fmtMoney(notes.spend, data.currency, 0)} went out, ${fmtMoney(notes.kept, data.currency, 0)} stayed.`;

  // A leaf that stands for one category is a question with an answer one page
  // away. The folded tail and the two halves of "kept" aren't, so they stay inert
  // rather than opening a filter that doesn't match what was clicked.
  const isLeafLink = (p) => p.col === 2 && !!p.node.category && !!onNavigate;
  const leafClick = (node) => onNavigate({
    page: 'Transactions',
    params: { category: node.category, month: data.month, currency: data.currency },
  });

  const track = (e, payload) => {
    const box = wrap.getBoundingClientRect();
    setHot({ ...payload, x: e.clientX - box.left, y: e.clientY - box.top });
  };
  const linkOpacity = (r, i) => {
    if (hot?.kind === 'link') return hot.i === i ? 0.6 : 0.14;
    if (hot?.kind === 'node') return hot.id === r.link.source || hot.id === r.link.target ? 0.55 : 0.14;
    return 0.35;
  };

  return (
    <div className="flow-wrap chart" ref={setWrap}>
      {L && (
        <svg
          className="flow-svg"
          width={width}
          height={L.height}
          viewBox={`0 0 ${width} ${L.height}`}
          role="img"
          aria-label={summary}
          onMouseLeave={() => setHot(null)}
        >
          <defs>
            {L.ribbons.map((r, i) => (
              <linearGradient key={`g${i}`} id={`${uid}r${i}`} gradientUnits="userSpaceOnUse" x1={r.x0} x2={r.x1}>
                <stop offset="0%" stopColor={colors[r.source.tone]} />
                <stop offset="100%" stopColor={colors[r.target.tone]} />
              </linearGradient>
            ))}
          </defs>

          {L.ribbons.map((r, i) => (
            <path
              key={`${r.link.source}->${r.link.target}`}
              className="flow-link"
              d={r.d}
              fill={`url(#${uid}r${i})`}
              opacity={linkOpacity(r, i)}
              onMouseMove={(e) => track(e, { kind: 'link', i })}
              onMouseLeave={() => setHot(null)}
            />
          ))}

          {[...L.pos.values()].map((p) => {
            const { node, x, y, h, col } = p;
            const clickable = isLeafLink(p);
            const labelled = h >= LABEL_MIN_H;
            return (
              <g
                key={node.id}
                className={`flow-node${clickable ? ' clickable' : ''}`}
                role={clickable ? 'button' : undefined}
                tabIndex={clickable ? 0 : undefined}
                aria-label={clickable ? `${node.label}: ${fmtMoney(node.value, data.currency, 0)}. Open transactions.` : undefined}
                onMouseMove={(e) => track(e, { kind: 'node', id: node.id })}
                onMouseLeave={() => setHot(null)}
                onClick={clickable ? () => leafClick(node) : undefined}
                onKeyDown={clickable ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); leafClick(node); } } : undefined}
              >
                <rect x={x} y={y} width={NODE_W} height={h} rx={3} fill={colors[node.tone]}
                  opacity={hot && hot.id !== node.id ? 0.75 : 1} />
                {/* Narrow, a label running right from the middle column lands on
                    the right-hand nodes; centred over its node it stays clear. */}
                {col === 1 && (
                  <text className={`flow-label${narrow ? ' haloed' : ''}`} x={narrow ? x + NODE_W / 2 : x} y={y - 9}
                    textAnchor={narrow ? 'middle' : 'start'}>
                    {node.label}
                    <tspan className="flow-amt" dx="7">{fmtCompact(node.value, data.currency)}</tspan>
                  </text>
                )}
                {col !== 1 && labelled && (
                  <>
                    <text className="flow-label" x={col === 0 ? x - 9 : x + NODE_W + 9}
                      y={y + h / 2 - 1} textAnchor={col === 0 ? 'end' : 'start'}>
                      {truncate(node.label, 19)}
                    </text>
                    <text className="flow-amt" x={col === 0 ? x - 9 : x + NODE_W + 9}
                      y={y + h / 2 + 11} textAnchor={col === 0 ? 'end' : 'start'}>
                      {fmtCompact(node.value, data.currency)}
                    </text>
                  </>
                )}
                {/* A hairline node is too small to hit reliably; the strip behind
                    it is what the pointer actually lands on. */}
                <rect x={x - 4} y={y - 3} width={NODE_W + 8} height={h + 6} fill="transparent" />
              </g>
            );
          })}
        </svg>
      )}

      {(() => {
        if (!hot || !L) return null;
        const ribbon = hot.kind === 'link' ? L.ribbons[hot.i] : null;
        const pos = hot.kind === 'node' ? L.pos.get(hot.id) : null;
        if (!ribbon && !pos) return null;
        return (
          <div className={`tooltip-card flow-tip${hot.y < 96 ? ' below' : ''}`}
            style={{ left: Math.max(96, Math.min(width - 96, hot.x)), top: hot.y }}>
            {ribbon ? (
              <>
                <div className="tt-label">{ribbon.source.label} → {ribbon.target.label}</div>
                <div className="money">{linkSentence(ribbon, data.currency)}</div>
              </>
            ) : (
              <>
                <div className="tt-label">{pos.node.label}</div>
                <div className="money">{nodeSentence(pos.node, data, isLeafLink(pos))}</div>
              </>
            )}
          </div>
        );
      })()}

      {/* The same diagram, said out loud. role="img" hides the SVG's innards from
          a screen reader by design, so the flows have to exist as text too. */}
      <div className="flow-sr">
        <p>{summary}</p>
        <ul>
          {L?.ribbons.map((r) => (
            <li key={`${r.link.source}->${r.link.target}`}>{linkSentence(r, data.currency)}</li>
          ))}
        </ul>
      </div>

      <p className="hint flow-note">
        Committed: merchants that charge on a rhythm{notes.committedMerchants > 0 ? ` (${notes.committedMerchants})` : ''}. Everyday: the rest.{' '}
        <Info label="How the flow is drawn">A bank statement doesn't record which money paid for what, so each source is spread across the three in the month's own proportions.</Info>
        {notes.credited.length > 0 && (
          <> <span className="money">{notes.credited.map((c) => `${c.label} ${fmtMoney(c.total, data.currency, 0)} in credit`).join(' · ')}</span>{' '}
            <Info>Money back for something bought earlier can't be drawn as a flow.</Info></>
        )}
      </p>
    </div>
  );
}
