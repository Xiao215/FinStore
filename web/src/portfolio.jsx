import React, { useEffect, useState } from 'react';
import { api, fmtMoney, fmtCompact } from './api.js';
import { ProgressBar, Loading, ErrorState, Empty, Info } from './ui.jsx';
import SecuritiesEditor from './securities.jsx';
import './portfolio.css';

// What the holdings are exposed to: concentration (employer stock included),
// and, once enough of the portfolio is classified, fund overlap and fees.
//
// The server (server/portfolio.js) owns every claim and every number. This file
// renders the sentence it was handed rather than assembling one, because the
// difference between "these three all track the S&P 500" and any stronger
// phrasing is precisely what makes the finding trustworthy. What each holding
// IS comes from the securities master, edited behind "What each holding is".

const pct = (n) => `${n >= 10 ? Math.round(n) : n.toFixed(1)}%`;

// Expense ratios live in hundredths of a percent, and the trailing zeros of a
// fixed width would make 0.03% and 0.030% look like different precisions of the
// same claim. Three decimals, trimmed.
const ratio = (n) => `${Number(n.toFixed(3))}%`;


// Where a holding lives. Worth naming: the overlap is usually invisible BECAUSE
// the funds sit in different accounts, so the accounts are half the finding.
const Where = ({ accounts }) => (
  accounts?.length ? <span className="sub">{accounts.join(' · ')}</span> : null
);

function OverlapCard({ data, currency }) {
  const { findings, unknown, classifiedCount } = data.overlap;
  const headline = findings[0];

  return (
    <div className="card">
      <h3>Fund overlap</h3>

      {headline ? (
        <>
          <p className="pd-lede">{headline.statement}</p>
          <p className="hint" style={{ marginBottom: 10 }}>
            Together <span className="money">{fmtMoney(headline.value, currency)}</span>, {pct(headline.share)} of holdings.
          </p>
          {headline.holdings.map((h) => (
            <div className="acct-row" key={h.label}>
              <span>
                <span className="name">{h.label}</span>
                <Where accounts={h.accounts} />
              </span>
              <span className="amt">
                {fmtMoney(h.value, currency)}
                <span className="sub">{pct(h.share)}</span>
              </span>
            </div>
          ))}
          {findings.slice(1).map((f) => (
            <p className="pd-also" key={f.key}>
              {f.statement} <span className="sub"><span className="money">{fmtCompact(f.value, currency)}</span> · {pct(f.share)}</span>
            </p>
          ))}
        </>
      ) : (
        <p className="pd-lede">
          {classifiedCount >= 2
            ? 'No two of these funds hold the same market — each one covers different ground.'
            : 'FinStore recognises too few of these holdings to compare what they hold.'}
        </p>
      )}

      {unknown.length > 0 && (
        <p className="hint" style={{ marginTop: 10 }}>
          Not classified: {unknown.map((u) => u.label).join(', ')} ({pct(data.unclassified?.share ?? 0)}).
        </p>
      )}
    </div>
  );
}

function ConcentrationCard({ data, currency, footer = null }) {
  const c = data.concentration;
  const top = c.top;
  // A quarter of the portfolio in one holding is one finding when the holding is
  // a broad fund and a different one when FinStore has no idea what it is. The
  // bar is only toned as a warning for the second case — colouring a global
  // index fund red would be the false alarm that gets the whole card ignored.
  const tone = c.flagged && !top.diversified ? 'warn' : 'brand';

  // Three states, not two. FinStore knows the fund and what it covers; or knows
  // it is a broad fund but has no words for it that it can stand behind; or does
  // not know the ticker at all. Folding the middle into either neighbour would
  // mean naming a market on no authority, or raising a single-company alarm
  // about an index fund.
  const past = top.tracks
    ? `Past the ${c.threshold}% FinStore names, though it is one fund covering ${top.tracks} rather than a single company.`
    : top.diversified
      ? `Past the ${c.threshold}% FinStore names. It is a fund rather than a single company, though FinStore has no settled words for what it covers.`
      : `Past the ${c.threshold}% FinStore names, in a single company or in a holding FinStore can't classify.`;

  return (
    <div className="card">
      <h3>Concentration</h3>
      <div className="stat-label">Largest position</div>
      <div className="stat-value">{pct(top.share)}</div>
      <ProgressBar pct={top.share} tone={tone} height={9} />
      <p className="pd-line">
        <b>{top.label}</b>, <span className="money">{fmtMoney(top.value, currency)}</span>{top.accounts.length === 1 ? ` in ${top.accounts[0]}` : ''}
        {c.flagged && <Info>{past}</Info>}
      </p>

      <div className="acct-row" style={{ marginTop: 12 }}>
        <span><span className="name">Positions</span><span className="sub">cash aside</span></span>
        <span className="amt">{c.positions}</span>
      </div>
      {c.positions > 5 && (
        <div className="acct-row">
          <span><span className="name">Five largest</span><span className="sub">{c.top5.holdings.join(', ')}</span></span>
          <span className="amt">{pct(c.top5.share)}</span>
        </div>
      )}
      {c.employerStock && (
        <div className="acct-row">
          <span><span className="name">Employer stock</span><span className="sub">{c.employerStock.holdings.join(', ')} — the company that pays you</span></span>
          <span className="amt">{fmtMoney(c.employerStock.value, currency)}<span className="sub">{pct(c.employerStock.share)}</span></span>
        </div>
      )}
      {c.cash && (
        <div className="acct-row">
          <span><span className="name">Cash</span><span className="sub">not a position</span></span>
          <span className="amt">{fmtMoney(c.cash.value, currency)}<span className="sub">{pct(c.cash.share)}</span></span>
        </div>
      )}
      {footer}
    </div>
  );
}

function FeeCard({ data, currency }) {
  const f = data.fees;
  const cov = data.coverage.fees;
  // The ratio is quoted over the funds rather than over the portfolio, and
  // server/portfolio.js says why. Where cash is sitting outside it, the card
  // says so: a reader holding a third of this in cash would otherwise take the
  // percentage for one covering everything on the page.
  const hasCash = data.total - cov.funds > 0.005;

  return (
    <div className="card">
      <h3>
        Fund fees
        <Info>{[
          f.suppressed
            ? `Published ratios cover under the ${f.threshold}% of your funds needed to blend them into one figure.`
            : `Covers ${pct(cov.share)} of your funds.${f.uncovered.length ? ` No published figure for ${f.uncovered.map((u) => u.label).join(', ')}.` : ''}`,
          hasCash ? `Measured across the ${fmtMoney(cov.funds, currency)} in funds; cash charges no fee, so it isn't averaged in.` : '',
          'Expense ratios are typical published figures, not readings from your account.',
        ].filter(Boolean).join(' ')}</Info>
      </h3>
      <div className="stat-label">Blended expense ratio</div>
      <div className="stat-value">{f.suppressed ? '—' : ratio(f.blendedPct)}</div>
      <div className="stat-delta">
        {f.suppressed
          ? `published ratios cover only ${pct(cov.share)} of the funds`
          : `about ${fmtMoney(f.annualCost, currency)} a year`}
      </div>

      {f.funds.map((fund) => (
        <div className="acct-row" key={fund.label}>
          <span>
            <span className="name">{fund.label}</span>
            <span className="sub">{ratio(fund.expensePct)} of <span className="money">{fmtCompact(fund.value, currency)}</span></span>
          </span>
          <span className="amt">{fmtMoney(fund.annualCost, currency)}<span className="sub">a year</span></span>
        </div>
      ))}
    </div>
  );
}

// Concentration always; overlap and fees only once enough of the invested
// value is classified (server/portfolio.js DEPTH_COVERAGE_MIN), because below
// that they describe the slice FinStore knows rather than the portfolio.
export default function PortfolioDepth({ currency, refreshKey }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [editing, setEditing] = useState(false);
  // An edit in the securities list re-reads the analysis above it.
  const [edits, setEdits] = useState(0);

  useEffect(() => {
    // `live` keeps a slow answer for the currency just left from landing
    // after the one just picked. Clear stale data whenever currency changes so
    // USD figures never flash under a C$ symbol.
    let live = true;
    setData((prev) => (prev && prev.currency === currency ? prev : null));
    setError(null);
    api(`/portfolio?currency=${encodeURIComponent(currency)}`)
      .then((d) => { if (live) setData(d); })
      .catch((e) => { if (live) setError(e); });
    return () => { live = false; };
  }, [currency, refreshKey, edits]);

  if (error) return <div className="card"><h3>Concentration</h3><ErrorState what="Concentration" error={error} onRetry={() => setEdits((n) => n + 1)} /></div>;
  if (!data) return <div className="card"><h3>Concentration</h3><Loading what="concentration" /></div>;

  const cov = data.coverage?.classified;
  const editButton = (
    <button className="link-btn" onClick={() => setEditing((v) => !v)} aria-expanded={editing}>
      {editing ? 'Done editing securities' : 'What each holding is'}
    </button>
  );
  const editor = editing && <SecuritiesEditor key={refreshKey} onChanged={() => setEdits((n) => n + 1)} />;

  // Said plainly rather than hidden: "there is not enough here to compare" is
  // itself worth knowing.
  if (!data.available) {
    return (
      <>
        <div className="card">
          <h3>Concentration</h3>
          <Empty>{data.reason}</Empty>
          {editButton}
        </div>
        {editor}
      </>
    );
  }

  return (
    <>
      <ConcentrationCard data={data} currency={currency} footer={(
        <p className="hint" style={{ marginTop: 10 }}>
          {cov && !cov.enough && `${pct(100 - cov.share)} of invested value isn't classified, so overlap and fees are hidden. `}
          {editButton}
          {data.notes.length > 0 && <Info>{data.notes.join(' ')}</Info>}
        </p>
      )} />
      {data.overlap.shown && data.overlap.findings.length > 0 && <OverlapCard data={data} currency={currency} />}
      {data.fees.shown && <FeeCard data={data} currency={currency} />}
      {editor}
    </>
  );
}
