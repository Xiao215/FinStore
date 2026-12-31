import React, { useEffect, useState } from 'react';
import { api, fmtMoney } from './api.js';
import { ProgressBar, Chip, MoneyInput, ErrorState, Loading, Empty, fmtDate } from './ui.jsx';

// US contribution room: 401(k), IRA/Roth and HSA against this year's limits.
// Lives on Plan → Contribution room beside the Canadian half (registered.jsx).

// A workplace plan's sources, as the plan's statement gives them, in dollars.
// Pre-tax and Roth are held to the deferral limit; all four together to the
// plan's total limit.
const SOURCE_FIELDS = [
  { key: 'pretax', label: 'Pre-tax deferrals' },
  { key: 'roth', label: 'Roth deferrals' },
  { key: 'after_tax', label: 'After-tax' },
  { key: 'match', label: 'Employer match' },
];

function SourcesForm({ a, year, onSaved }) {
  const [err, setErr] = useState(null);
  const save = async (source, value) => {
    try {
      await api('/workplace-plan', { method: 'PUT', body: { accountId: a.accountId, year, sources: { [source]: value } } });
      setErr(null);
      onSaved();
    } catch (e) { setErr(e.message); }
  };
  return (
    <div style={{ marginTop: 10 }}>
      <div className="hint" style={{ marginBottom: 6 }}>{a.name}: what went in during {year}, by source</div>
      <div className="row" style={{ gap: 12, flexWrap: 'wrap' }}>
        {SOURCE_FIELDS.map((f) => (
          <label key={f.key} className="row" style={{ gap: 6 }}>
            <span className="hint">{f.label}</span>
            <MoneyInput value={a.sources?.[f.key] ?? null} currency={a.currency} placeholder="—" width={110}
              onCommit={(v) => save(f.key, v)} />
          </label>
        ))}
      </div>
      {err && <p className="hint" style={{ color: 'var(--bad-text)', marginTop: 6 }}>{err}</p>}
    </div>
  );
}

// What went into a workplace plan, split by source. Only deferrals are held to
// the deferral limit; everything together is held to the plan's total limit —
// the one a mega backdoor Roth fills.
function WorkplaceSplit({ b, year, onSaved }) {
  const cur = b.currency;
  const [open, setOpen] = useState(false);
  const known = b.sourcesKnown;
  const rows = [
    { label: known ? 'Your deferrals, pre-tax and Roth' : 'Your deferrals, at most', value: b.total, hint: b.limit != null ? `counted against ${fmtMoney(b.limit, cur, 0)}` : 'no limit for this year yet' },
    b.afterTax > 0 && {
      label: known ? 'After-tax' : 'After-tax → Roth (mega backdoor)', value: b.afterTax,
      hint: known ? 'from the sources you entered' : 'converted inside the plan — read from the transfer pair each paycheck leaves',
    },
    b.employerMatch != null && {
      label: b.matchUpperBound ? 'Employer match, up to' : 'Employer match', value: b.employerMatch,
      hint: b.matchUpperBound
        ? 'the most your profile’s formula could give — FinStore can’t apply its cap without your pay, so it isn’t counted in everything in. Enter the match below for the real figure'
        : b.matchEstimated ? 'estimated from your profile — enter the match below for the real figure' : 'from the sources you entered',
    },
  ].filter(Boolean);
  const pctTotal = b.totalLimit ? Math.min(100, (b.allIn / b.totalLimit) * 100) : null;
  return (
    <div className="wp-split">
      {rows.map((r) => (
        <div className="acct-row compact" key={r.label}>
          <span><span className="name">{r.label}</span><span className={`sub${/\d/.test(r.hint) ? ' money' : ''}`}>{r.hint}</span></span>
          <span className="amt">{fmtMoney(r.value, cur, 0)}</span>
        </div>
      ))}
      {b.totalLimit != null && (
        <div style={{ marginTop: 10 }}>
          <div className="row spread" style={{ alignItems: 'baseline' }}>
            <span className="hint">Everything in, against the <span className="money">{fmtMoney(b.totalLimit, cur, 0)}</span> total limit</span>
            <span className="hint money">{fmtMoney(b.allIn, cur, 0)}</span>
          </div>
          <ProgressBar pct={pctTotal} tone={b.totalOver ? 'bad' : 'brand'} height={6} muted={!b.totalOver} />
        </div>
      )}
      {b.accounts.filter((a) => a.feedAhead > 0).map((a) => (
        <p className="hint" style={{ marginTop: 8 }} key={`ahead-${a.accountId}`}>
          The feed shows <span className="money">{fmtMoney(a.feedAhead, cur, 0)}</span> more going into {a.name} than the sources you entered.
          If your plan statement is newer now, update them.
        </p>
      ))}
      {!known ? (
        <div className="callout" style={{ marginTop: 12 }}>
          <div>
            <b>What went in from each source?</b> The feed reports your deferrals, your employer's match
            and after-tax money in the same rows, so the figure above is the most your deferrals could be.
            Your plan's statement splits it by source; enter this year's dollars and FinStore holds each
            source to the right limit.
            {b.accounts.filter((a) => !a.sources).map((a) => <SourcesForm key={a.accountId} a={a} year={year} onSaved={onSaved} />)}
          </div>
        </div>
      ) : (
        <>
          <p className="hint" style={{ marginTop: 8 }}>
            Split from the sources you entered for {year}.{' '}
            <button className="link-btn" onClick={() => setOpen((v) => !v)}>{open ? 'done' : 'change'}</button>
          </p>
          {open && b.accounts.map((a) => <SourcesForm key={a.accountId} a={a} year={year} onSaved={onSaved} />)}
        </>
      )}
    </div>
  );
}

// This year's limits, published or yours. A year the IRS hasn't published (or
// FinStore doesn't have yet) shows no limit it doesn't have, and this is where
// the person types one in.
function LimitsPanel({ data, onSaved }) {
  const [err, setErr] = useState(null);
  const save = async (key, value) => {
    try {
      await api('/limits', { method: 'PUT', body: { country: 'US', year: data.year, key, value } });
      setErr(null);
      onSaved();
    } catch (e) { setErr(e.message); }
  };
  return (
    <div className="card">
      <h3>{data.year} limits</h3>
      <p className="card-lede">
        {data.limitsPublished
          ? `Published IRS figures for ${data.year}. Type your own figure to use it instead; clear the box to go back.`
          : `FinStore doesn't have the IRS figures for ${data.year} yet${data.limitsUnfilled.length ? `, so ${data.limitsUnfilled.length} ${data.limitsUnfilled.length > 1 ? 'are' : 'is'} blank` : ''}. Enter them once they're published, and they're used from then on.`}
      </p>
      {data.limitFigures.map((f) => (
        <div className="acct-row" key={f.key}>
          <span>
            <span className="name">{f.label}</span>
            <span className="sub">
              {f.basis === 'yours'
                ? `Your figure${f.published != null ? ` · published: ${fmtMoney(f.published, 'USD', 0)}` : ''}`
                : f.basis === 'published' ? 'Published' : 'Not published yet'}
            </span>
          </span>
          <MoneyInput value={f.value} currency="USD" placeholder="—" width={120} onCommit={(v) => save(f.key, v)} />
        </div>
      ))}
      {err && <p className="hint" style={{ color: 'var(--bad-text)', marginTop: 8 }}>{err}</p>}
    </div>
  );
}

export default function Retirement({ onDataChanged } = {}) {
  const [data, setData] = useState(null);
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState(null);
  const [saveErr, setSaveErr] = useState(null);
  const load = () => { setError(null); return api('/retirement').then(setData).catch(setError); };
  useEffect(() => {
    let live = true;
    setError(null);
    api('/retirement').then((d) => { if (live) setData(d); }).catch((e) => { if (live) setError(e); });
    return () => { live = false; };
  }, []);
  if (error && !data) return <div className="card"><ErrorState what="Contribution room" error={error} onRetry={load} /></div>;
  if (!data) return <Loading what="contribution room" />;

  const save = async (body) => {
    setSaveErr(null);
    try {
      const next = await api('/retirement', { method: 'POST', body });
      setData(next);
      onDataChanged?.();
    } catch (e) {
      setSaveErr(e.message || 'Could not save contribution settings.');
    }
  };

  if (!data.tracked) {
    return (
      <div className="card">
        <h3>US retirement accounts</h3>
        <Empty>No 401(k), IRA, Roth or HSA yet. Link one under Accounts to see this year’s room.</Empty>
      </div>
    );
  }

  return (
    <>
      <div className="row spread" style={{ marginBottom: 16 }}>
        <span className="hint">{data.daysLeftInYear} days left in {data.year} to use this year's room.</span>
        <span className="row" style={{ gap: 8 }}>
          {!data.limitsPublished && <Chip tone="down" title={`The IRS figures for ${data.year} aren't in FinStore yet`}>{data.year} limits not published</Chip>}
          <button className="btn" onClick={() => setEditing((v) => !v)}>{editing ? 'Done' : 'Adjust limits & amounts'}</button>
        </span>
      </div>
      {saveErr && <p className="hint" style={{ color: 'var(--bad-text)', marginBottom: 12 }}>{saveErr}</p>}

      {(editing || data.limitsUnfilled.length > 0) && <LimitsPanel data={data} onSaved={load} />}

      {data.buckets.map((b) => (
        <div className="card" key={b.key}>
          <div className="row spread" style={{ alignItems: 'baseline' }}>
            <h3 style={{ marginBottom: 0 }}>{b.label}</h3>
            {b.over
              ? <Chip tone="down">over the limit</Chip>
              : b.mayBeOver
                ? <Chip tone="muted" title="The feed's figure may include your employer's match and after-tax money">may include employer money</Chip>
                : b.limit != null && (
                  <Chip tone={b.anyBlind ? 'muted' : b.pct >= 90 ? 'up' : 'muted'}
                    title={b.anyBlind ? 'Part of the year is missing from your provider’s feed, so this is a floor' : undefined}>
                    {b.anyBlind ? `at least ${Math.round(b.pct)}% used` : `${Math.round(b.pct)}% used`}
                  </Chip>
                )}
          </div>

          <div className="goal-figures" style={{ marginTop: 10 }}>
            <span className="stat-value">{b.anyBlind ? '≥ ' : ''}{fmtMoney(b.total, b.currency, 0)}</span>
            <span className="of-total">of {b.limit == null ? `a ${data.year} limit FinStore doesn't have yet` : <span className="money">{fmtMoney(b.limit, b.currency, 0)}</span>}</span>
          </div>
          {b.priorYearTotal > 0 && (
            <p className="hint" style={{ marginTop: 6 }}>
              A further <span className="money">{fmtMoney(b.priorYearTotal, b.currency, 0)}</span> arrived this year but your provider
              marked it for {data.year - 1}, so it counts against that year's limit, not this one.
            </p>
          )}
          {b.limit != null && <ProgressBar pct={b.pct} tone={b.over ? 'warn' : b.pct >= 90 ? 'good' : 'brand'} height={9} />}

          {b.limit != null && !b.over && !b.mayBeOver && (
            <p className="hint" style={{ marginTop: 8 }}>
              <span className="money">{fmtMoney(b.remaining, b.currency, 0)}</span> of room left.
              {b.projected > b.total && <> At the current rate you'll finish the year around <span className="money">{fmtMoney(b.projected, b.currency, 0)}</span>.</>}
            </p>
          )}
          {b.mayBeOver && (
            <p className="hint" style={{ marginTop: 8 }}>
              More than the deferral limit went into this plan, but that is expected when it includes your
              employer's match or after-tax money. Enter the plan's sources below to know.
            </p>
          )}
          {b.over && (
            <p className="hint" style={{ marginTop: 8 }}>
              Rollovers and conversions can arrive looking like contributions. If that's what happened,
              correct it below rather than trusting this number.
            </p>
          )}

          {b.accounts.map((a) => (
            <div className="acct-row" key={a.accountId}>
              <span className="row" style={{ gap: 8, minWidth: 0 }}>
                <span>
                  <span className="name">{a.name}</span>
                  <span className="sub">
                    {a.institution}
                    {a.lastContribution ? ` · last in ${fmtDate(a.lastContribution)}` : ' · nothing recorded this year'}
                  </span>
                </span>
              </span>
              <span className="row" style={{ gap: 10 }}>
                {editing && !a.sources ? (
                  <>
                    <span className="hint">seen <span className="money">{fmtMoney(a.contributed, a.currency, 0)}</span> +</span>
                    <MoneyInput value={a.adjustment || null} currency={a.currency} placeholder="0"
                      onCommit={(v) => save({ adjustments: { [a.accountId]: v ?? 0 } })} width={104} />
                  </>
                ) : (
                  <span className="amt">{fmtMoney(a.total, a.currency, 0)}</span>
                )}
              </span>
            </div>
          ))}

          {b.anyBlind && !editing && (
            <p className="hint" style={{ marginTop: 10 }}>
              <button className="link-btn" onClick={() => setEditing(true)}>Add what you contributed earlier →</button>
            </p>
          )}
          {b.anyBlind && (
            <p className="hint" style={{ marginTop: 10 }}>
              {b.accounts.filter((a) => a.blindStart).map((a) => (
                `${a.institution} only reports transactions from ${fmtDate(a.blindStart)}`
              )).join('; ')} — anything contributed before then is invisible here. Use “Adjust limits
              &amp; amounts” to add what you know.
            </p>
          )}
          {(b.key === 'workplace' || b.key === 'workplace_457') && <WorkplaceSplit b={b} year={data.year} onSaved={load} />}
        </div>
      ))}

      {editing && (
        <div className="card">
          <h3>HSA coverage</h3>
          <div className="row" style={{ gap: 12 }}>
            <div className="seg">
              <button className={!data.hsaFamily ? 'active' : ''} onClick={() => save({ hsaFamily: false })}>Self-only</button>
              <button className={data.hsaFamily ? 'active' : ''} onClick={() => save({ hsaFamily: true })}>Family</button>
            </div>
            <span className="hint">Family coverage roughly doubles the HSA limit.</span>
          </div>
        </div>
      )}

      <p className="hint">
        Unused room for most of these doesn’t roll over past December 31.
        <span className="info-mark" role="img" style={{ cursor: 'help', color: 'var(--muted)', marginLeft: 6, fontSize: 12 }}
          title="Contributions are counted from the records your providers send. Not tax advice.">ⓘ</span>
      </p>
    </>
  );
}
