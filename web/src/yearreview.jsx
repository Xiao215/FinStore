import React, { useEffect, useState } from 'react';
import { api, fmtMoney, addingUp } from './api.js';
import { NetWorthChart } from './charts.jsx';
import Select from './select.jsx';
import { fmtRange, fmtChange } from './review.jsx';
import {
  Loading, Empty, ErrorState, Info, CardLabel, Chip, Stat, fmtDate, fmtDateShort,
} from './ui.jsx';

// The year in review (GET /api/year-review), and the savings-rate pieces Home
// shares with it.
//
// It lives on Spending, as a view beside Year, rather than as a Plan tab:
// it looks back where Plan looks ahead, it shares Spending's year picker,
// currency and transaction drawer, and its first question ("where did the
// year's money go, against last year?") is a spending question.

const pctText = (n) => (n == null ? '—' : `${Math.round(n)}%`);

/** The parts of "saved", each marked known or estimated, adding up to it. */
export function SavingsParts({ s, currency }) {
  if (!s?.available) return null;
  const fmt = addingUp(s.saved, s.parts.map((p) => p.amount), currency);
  return (
    <div className="sr-parts">
      {s.parts.map((p) => (
        <div className="acct-row compact" key={p.key} title={p.basis || undefined}>
          <span className="row" style={{ gap: 8, minWidth: 0 }}>
            <span className="name">{p.label}</span>
            {p.missing ? <Chip tone="down">not entered</Chip> : !p.known ? <Chip>estimated</Chip> : null}
          </span>
          <span className="amt">{p.missing ? '—' : fmt(p.amount)}</span>
        </div>
      ))}
      <div className="acct-row compact" style={{ fontWeight: 600 }}>
        <span className="name">Saved</span>
        <span className="amt">{fmt(s.saved)}</span>
      </div>
      {s.parts.filter((p) => p.basis && (p.missing || !p.known)).map((p) => (
        <p className="hint" key={`b-${p.key}`} style={{ marginTop: 4 }}><b>{p.label}:</b> {p.basis}</p>
      ))}
    </div>
  );
}

/** The definition, for an Info tooltip. */
export function SavingsDefinition({ s }) {
  return (
    <>
      {s?.definition || 'Savings rate = saved ÷ (spending + saved).'}
      {s?.available && s.match > 0 && s.rateWithoutMatch != null && (
        <> Without the employer match it is <span className="money">{pctText(s.rateWithoutMatch)}</span>.</>
      )}
      {s?.available && s.cashOnlyRate != null && (
        <> Counting only what stayed in your bank accounts it would be <span className="money">{pctText(s.cashOnlyRate)}</span>.</>
      )}
    </>
  );
}

/**
 * Home's line: this month's rate, with the year so far and the last twelve
 * months beside it. `rates` is /api/month/pace's `savings`.
 */
export function SavingsRateLine({ rates, currency }) {
  if (!rates) return null;
  const m = rates.month;
  const others = [['Year so far', rates.ytd], ['Last 12 months', rates.last12]].filter(([, r]) => r?.available && r.rate != null);
  return (
    <div className="sr-line" style={{ marginTop: 10 }}>
      <div className="row" style={{ gap: 6, alignItems: 'baseline', flexWrap: 'wrap' }}>
        <span className="stat-label">Savings rate</span>
        <b className="money">{m?.available ? pctText(m.rate) : '—'}</b>
        {m?.available && m.estimated && <span className="hint">part estimated</span>}
        <Info label="How the savings rate is worked out">
          <SavingsDefinition s={m} />
          {m?.available && (
            <span style={{ display: 'block', marginTop: 6 }}>
              {m.parts.map((p) => (
                <span key={p.key} style={{ display: 'block' }}>
                  {p.label}: <span className="money">{p.missing ? 'not entered' : fmtMoney(p.amount, currency)}</span>
                  {!p.known && !p.missing ? ' (estimated)' : ''}
                </span>
              ))}
            </span>
          )}
        </Info>
      </div>
      {!m?.available ? <p className="hint">Nothing recorded this month yet.</p> : others.length > 0 && (
        <p className="hint" style={{ marginTop: 2 }}>
          {others.map(([label, r], i) => (
            <React.Fragment key={label}>{i ? ' · ' : ''}{label} <span className="money">{pctText(r.rate)}</span></React.Fragment>
          ))}
        </p>
      )}
    </div>
  );
}

const signed = (fmt, n) => `${n >= 0 ? '+' : '−'}${fmt(Math.abs(n))}`;

function NetWorthSplit({ nw, currency }) {
  if (!nw.available) return <Empty>{nw.reason || 'No net-worth history for this year.'}</Empty>;
  const rows = [
    ['Saved', nw.saved, true],
    ['Market', nw.market, true],
    ['Accounts added', nw.added ?? nw.joined, Math.abs(nw.added ?? nw.joined) >= 0.005],
    ['Accounts closed', -(nw.closed ?? 0), Math.abs(nw.closed ?? 0) >= 0.005],
  ].filter((r) => r[2]);
  const fmt = addingUp(nw.change, rows.map((r) => r[1]), currency);
  return (
    <>
      <div className="stat-delta">
        <span className={nw.change >= 0 ? 'up' : 'down'}>{signed(fmt, nw.change)}</span>
        {' '}{nw.partial ? `since ${fmtDateShort(nw.from)}` : `from ${fmtDate(nw.from)} to ${fmtDate(nw.to)}`}
      </div>
      <div className="nw-split">
        {rows.map(([label, v]) => (
          <span key={label}><span className="stat-label">{label}</span><b className="money">{signed(fmt, v)}</b></span>
        ))}
      </div>
      {nw.series?.length > 1 && <div className="home-spark"><NetWorthChart data={nw.series} currency={currency} height={120} fit /></div>}
    </>
  );
}

export default function YearReview({ currency, year, onYear, refreshKey, openTx }) {
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(null);
  const [retry, setRetry] = useState(0);
  const [showAll, setShowAll] = useState(false);
  useEffect(() => {
    let live = true;
    setFailed(null);
    api(`/year-review?currency=${currency}&year=${year}`)
      .then((d) => { if (live) setData(d); })
      .catch((e) => { if (live) setFailed(e); });
    return () => { live = false; };
  }, [currency, year, refreshKey, retry]);

  if (failed) return <div className="card"><ErrorState what="The year in review" error={failed} onRetry={() => setRetry((n) => n + 1)} /></div>;
  if (!data || data.year !== Number(year) || data.currency !== currency) return <div className="card"><Loading what="the year" /></div>;

  const { spending, income, savings, netWorth, comparedWith: vs } = data;
  const vsLabel = vs ? fmtRange(vs.from, vs.to) : null;
  const tone = (n, upIsGood) => (n == null || Math.round(n) === 0 ? '' : (n > 0) === upIsGood ? 'up' : 'down');
  const open = (category, label) => openTx({ from: data.from, to: data.to, currency, category }, `${label} · ${data.year}`);
  const cats = showAll ? data.categories : data.categories.slice(0, 12);
  const nothing = data.coverage === 'none';

  return (
    <>
      <div className="card">
        <div className="row spread" style={{ alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <h3 style={{ marginBottom: 0 }}>{data.year}{data.inProgress ? ' so far' : ''} in review</h3>
          <Select value={data.year} minWidth={90} onChange={onYear}
            options={data.years.map((y) => ({ value: y, label: String(y) }))} />
        </div>
        {nothing ? <Empty>Nothing recorded in {data.year}.</Empty> : (
          <>
            {data.coverage === 'partial' && (
              <p className="hint" style={{ marginTop: 8 }}>Your records start on {fmtDate(data.ledgerStart)}, so {data.year} is counted from there.</p>
            )}
            <div className="review-grid spend-summary" style={{ marginTop: 12 }}>
              <Stat label="Spent" value={fmtMoney(spending.total, currency, 0)}
                sub={vs ? <span className={`delta-text ${tone(spending.change, false)}`}>{fmtChange(spending.change, currency)} vs {vsLabel}</span> : 'Nothing to compare with'} />
              <Stat label="Income" value={fmtMoney(income.total, currency, 0)}
                sub={vs ? <span className={`delta-text ${tone(income.change, true)}`}>{fmtChange(income.change, currency)} vs {vsLabel}</span> : ' '} />
              <Stat label="Savings rate" value={savings.available ? pctText(savings.rate) : '—'}
                sub={savings.available ? `${fmtMoney(savings.saved, currency, 0)} saved${savings.estimated ? ', part estimated' : ''}` : ' '} />
              <Stat label="Net worth" value={netWorth.available ? signed((n) => fmtMoney(n, currency, 0), netWorth.change) : '—'}
                tone={netWorth.available ? (netWorth.change >= 0 ? 'up' : 'down') : undefined}
                sub={netWorth.available ? `to ${fmtMoney(netWorth.end, currency, 0)}` : ' '} />
            </div>
            {vs?.coverage === 'partial' && <p className="hint" style={{ marginTop: 8 }}>{vs.whole.from.slice(0, 4)} is only partly recorded, so the comparison is with what there is.</p>}
          </>
        )}
      </div>

      {!nothing && (
        <>
          <div className="grid2">
            <div className="card">
              <CardLabel info={<SavingsDefinition s={savings} />}>Savings rate</CardLabel>
              {savings.available ? (
                <>
                  <div className="stat-value money" style={{ margin: '4px 0 8px' }}>{pctText(savings.rate)}</div>
                  <SavingsParts s={savings} currency={currency} />
                </>
              ) : <Empty>{savings.reason}</Empty>}
            </div>
            <div className="card">
              <CardLabel info={(
                <>
                  Net worth from the close of the year before. <b>Saved</b> is what pay, spending and paying down debt
                  added, measured on balances; <b>Market</b> is what investments and things you value by hand did beyond
                  the money moved into them; <b>Accounts added</b> and <b>closed</b> are counting starting and stopping.
                  Saved here is read from balances, so it can differ from the savings rate&apos;s saved, which is read
                  from what moved.
                </>
              )}>
                Net worth
              </CardLabel>
              <NetWorthSplit nw={netWorth} currency={currency} />
            </div>
          </div>

          <div className="grid2">
            <div className="card">
              <CardLabel info={vs ? `Against ${vsLabel}${vs.sameDays ? ', the same days a year earlier' : ''}.` : null}>Biggest moves</CardLabel>
              {!vs ? <Empty>No year before to compare with.</Empty> : data.movers.length ? data.movers.map((m) => (
                <button className="acct-row row-btn" key={m.category} onClick={() => open(m.category, m.label)}>
                  <span><span className="name">{m.label}</span>
                    {m.changePct != null && <span className="sub">{m.changePct > 0 ? '+' : ''}{Math.round(m.changePct)}%</span>}
                  </span>
                  <span className="row" style={{ gap: 10 }}>
                    <span className={`hint money delta-text ${tone(m.change, false)}`}>{fmtChange(m.change, currency)}</span>
                    <span className="amt">{fmtMoney(m.total, currency, 0)}</span>
                  </span>
                </button>
              )) : <Empty>No category moved.</Empty>}
            </div>
            <div className="card">
              <CardLabel>Income</CardLabel>
              {income.byKind.length ? income.byKind.map((k) => (
                <div className="acct-row compact" key={k.kind}>
                  <span className="name">{k.label}</span>
                  <span className="amt">{fmtMoney(k.total, currency, 0)}</span>
                </div>
              )) : <Empty>No income recorded in {data.year}.</Empty>}
              {vs && income.priorWhole != null && (
                <p className="hint" style={{ marginTop: 6 }}>
                  All of {vs.whole.from.slice(0, 4)}: <span className="money">{fmtMoney(income.priorWhole, currency, 0)}</span>
                </p>
              )}
            </div>
          </div>

          <div className="card">
            <CardLabel info={vs ? `Each category's total for ${data.year}${data.inProgress ? ' so far' : ''}, against ${vsLabel}. A year's total is the sum of its months.` : null}>
              By category
            </CardLabel>
            {!data.categories.length ? <Empty>No spending in {data.year}.</Empty> : (
              <div className="ct-scroll">
                <table className="tx year-table">
                  <thead>
                    <tr>
                      <th>Category</th>
                      <th className="num">{data.year}</th>
                      {vs && <th className="num" title={vsLabel}>{vs.whole.from.slice(0, 4)}{vs.sameDays ? ' same days' : ''}</th>}
                      {vs && <th className="num">Change</th>}
                      {vs && vs.sameDays && <th className="num">All of {vs.whole.from.slice(0, 4)}</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {cats.map((c) => (
                      <tr key={c.category}>
                        <td>
                          <button className="cell-btn" onClick={() => open(c.category, c.label)}>{c.label}</button>
                        </td>
                        <td className="num">{fmtMoney(c.total, currency, 0)}</td>
                        {vs && <td className="num">{fmtMoney(c.prior, currency, 0)}</td>}
                        {vs && <td className={`num delta-text ${tone(c.change, false)}`}>{fmtChange(c.change, currency)}</td>}
                        {vs && vs.sameDays && <td className="num">{fmtMoney(c.priorWhole, currency, 0)}</td>}
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td>Spent</td>
                      <td className="num">{fmtMoney(spending.total, currency, 0)}</td>
                      {vs && <td className="num">{fmtMoney(spending.prior, currency, 0)}</td>}
                      {vs && <td className={`num delta-text ${tone(spending.change, false)}`}>{fmtChange(spending.change, currency)}</td>}
                      {vs && vs.sameDays && <td className="num">{fmtMoney(spending.priorWhole, currency, 0)}</td>}
                    </tr>
                  </tfoot>
                </table>
                {data.categories.length > 12 && (
                  <button className="link-btn" style={{ marginTop: 8 }} onClick={() => setShowAll((v) => !v)}>
                    {showAll ? 'Fewer' : `All ${data.categories.length} categories`}
                  </button>
                )}
              </div>
            )}
          </div>
        </>
      )}
    </>
  );
}
