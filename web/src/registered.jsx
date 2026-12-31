import React, { useEffect, useState } from 'react';
import { api, fmtMoney } from './api.js';
import { ProgressBar, Chip, MoneyInput, Field, ErrorState, Loading, Empty, fmtDate, Mine } from './ui.jsx';
import './registered.css';

// Canadian registered accounts: TFSA, RRSP, FHSA, RESP.
//
// The US contribution-room tab can lead with a percentage, because an IRA's
// ceiling is public and the same for everybody. None of these are. Room here is a
// running balance the CRA keeps per person, and the server refuses to invent it —
// so this component's job is less "draw a bar" than "show the figure and make
// perfectly clear which of the three kinds of figure it is": one you copied off
// your notice of assessment, an upper bound with assumptions attached, or nothing
// at all with directions to where it lives.
//
// The caveats the server returns are rendered verbatim and never truncated. They
// are the part of the card that stops someone over-contributing, which the CRA
// charges 1% a month for, and small print that gets folded away is small print
// nobody reads.

// What kind of number is on this card, said in the badge before anyone reads the
// figure underneath it.
function BucketChip({ b }) {
  if (b.unknown) return <Chip tone="muted" title="FinStore has no way to work this out from bank data">room not known</Chip>;
  // "at least 0% used" is a sentence that means nothing. Say the actual state.
  if (b.contributed == null) return <Chip tone="muted" title="no transaction history to count contributions from">nothing to count</Chip>;
  if (b.over) return <Chip tone="down">over the room shown</Chip>;
  const pct = Math.round(b.pct ?? 0);
  if (b.upperBound) {
    return <Chip tone="muted" title="the room figure is a ceiling, so the percentage is a floor">at least {pct}% used</Chip>;
  }
  return <Chip tone={pct >= 90 ? 'up' : 'muted'}>{pct}% used</Chip>;
}

// The figure from a notice of assessment or CRA My Account. Two fields, because
// a room figure without the date it was true on is not usable — the server adds
// the annual amounts that have accrued since, and subtracts what has gone in.
function RoomEditor({ b, year, showsLookup, onSave, onCancel }) {
  const [amount, setAmount] = useState(b.startingRoom?.amount ?? null);
  const [asOf, setAsOf] = useState(b.startingRoom?.asOf || `${year}-01-01`);
  const [err, setErr] = useState(null);

  const submit = async (value) => {
    try {
      setErr(null);
      await onSave({ startingRoom: { [b.key]: value } });
    } catch (e) { setErr(e.message); }
  };

  return (
    <div className="reg-editor">
      <div className="form-grid">
        {/* The card already prints the directions when it has nothing better to
            show; repeating them under the box would be the same paragraph twice. */}
        <Field label="Room from your CRA account"
          hint={showsLookup
            ? 'Copy the room the CRA states — that is what is left, not what you have contributed.'
            : b.whereToLook}>
          <MoneyInput value={amount} currency={b.currency} placeholder="0" width={140}
            onCommit={(v) => setAmount(v)} />
        </Field>
        <Field label="As of"
          hint={b.key === 'resp'
            ? 'The date on the statement. Everything paid in since that day is counted against the figure.'
            : 'The date on the figure — January 1 for a TFSA or FHSA, the date printed on the notice for an RRSP. Either way it states room for that year, so everything paid in from January 1 of that year onwards is counted against it.'}>
          <input type="date" value={asOf} onChange={(e) => setAsOf(e.target.value)} />
        </Field>
      </div>
      {err && <p className="hint" style={{ color: 'var(--bad-text)', marginTop: 8 }}>{err}</p>}
      <div className="row" style={{ gap: 10, marginTop: 12, flexWrap: 'wrap' }}>
        <button className="btn primary" onClick={() => submit({ amount, asOf })}>Save this figure</button>
        {b.startingRoom && (
          <button className="btn" onClick={() => submit(null)}>Remove it</button>
        )}
        <button className="btn" onClick={onCancel}>Cancel</button>
        <span className="hint">Stored on this machine, and used only here.</span>
      </div>
    </div>
  );
}

function BucketCard({ b, year, editing, onEdit, onSave }) {
  // Every account in this bucket was added by hand, so there is no record of what
  // has gone in. Distinct from zero, and shown as distinct from zero.
  const usedUnknown = b.contributed == null;
  // Two ways the total can be short of the truth — an account with no feed at
  // all, and one whose feed starts after the window being counted. The card draws
  // them the same way, because they mean the same thing to the person reading it.
  const floor = b.contributedFloor || b.partialHistory;
  const tone = b.over ? 'warn' : (b.pct ?? 0) >= 90 ? 'good' : 'brand';
  // Directions to the CRA figure earn their place while FinStore is working from
  // something other than the user's own: either nothing at all, or a ceiling.
  const showsLookup = b.unknown || b.limitBasis === 'accumulated';

  return (
    <div className="card">
      <div className="row spread" style={{ alignItems: 'baseline' }}>
        <h3 style={{ marginBottom: 0 }}>{b.longLabel}</h3>
        <BucketChip b={b} />
      </div>

      {b.unknown ? (
        <div className="goal-figures">
          <span className="stat-value">
            {usedUnknown ? 'Not known' : `${floor ? '≥ ' : ''}${fmtMoney(b.contributed, b.currency, 0)}`}
          </span>
          <span className="of-total">
            {usedUnknown ? 'nothing here to read contributions from' : 'in since January · room left not known'}
          </span>
        </div>
      ) : (
        <>
          <div className="goal-figures">
            <span className="stat-value">
              {usedUnknown ? 'Not known' : `${floor ? '≥ ' : ''}${fmtMoney(b.contributed, b.currency, 0)}`}
            </span>
            <span className="of-total">
              {usedUnknown ? 'used, out of ' : 'of '}{b.upperBound ? 'at most ' : ''}<span className="money">{fmtMoney(b.limit, b.currency, 0)}</span>
            </span>
          </div>
          {/* No pace mark. A budget bar earns one because December 31st takes the
              month back; unused registered room carries forward, so there is no
              pace to be behind and a line pretending otherwise would be a nudge. */}
          <ProgressBar pct={b.pct ?? 0} tone={tone} height={9} muted={usedUnknown} />
          {/* The window is named, not implied. A room figure is a statement about
              the start of a year, so the count runs from January 1 of that year
              and not from the day the notice was printed — and a card that showed
              the number without saying which window produced it would be the same
              defect one layer up. */}
          <p className="hint" style={{ marginTop: 8 }}>
            {b.upperBound ? 'At most ' : ''}<span className="money">{fmtMoney(b.remaining, b.currency, 0)}</span> of room left
            {usedUnknown ? '' : `, after everything paid in since ${fmtDate(b.countedFrom)}`}.
            {b.annualLimit != null && <> This year's own amount is <span className="money">{fmtMoney(b.annualLimit, b.currency, 0)}</span>.</>}
          </p>
        </>
      )}

      {/* It is the way out of both the "not known" state and the upper bound, so
          it belongs up here where the number would otherwise be. */}
      {showsLookup && <p className="reg-lookup">{b.whereToLook}</p>}

      {b.accounts.map((a) => (
        <div className="acct-row" key={a.accountId}>
          <span className="row" style={{ gap: 8, minWidth: 0 }}>
            <span>
              <span className="name">{a.name}</span>
              <span className="sub">
                {a.institution}
                {a.unknownContributions
                  ? ' · no transaction history'
                  : a.lastContribution ? ` · last in ${fmtDate(a.lastContribution)}` : ' · nothing recorded'}
                {/* Where the feed starts, on the row it belongs to. Without it the
                    amount beside it reads as everything that has ever gone in. */}
                {a.partialHistory && ` · history from ${fmtDate(a.historyFrom)}`}
              </span>
            </span>
          </span>
          <span className="row" style={{ gap: 12 }}>
            <span className="hint"><span className="money">{fmtMoney(a.balance, a.currency, 0)}</span> held</span>
            <span className={`amt${a.unknownContributions ? ' reg-nil' : ''}`}>
              {a.unknownContributions
                ? 'not known'
                : `${a.partialHistory ? '≥ ' : ''}${fmtMoney(a.contributed, a.currency, 0)} in`}
            </span>
          </span>
        </div>
      ))}

      {editing
        ? <RoomEditor b={b} year={year} showsLookup={showsLookup} onSave={onSave} onCancel={() => onEdit(null)} />
        : (
          <p className="hint" style={{ marginTop: 12 }}>
            <button className="link-btn" onClick={() => onEdit(b.key)}>
              {b.startingRoom
                ? `Update the ${b.label} figure from your CRA account →`
                : `Enter your ${b.label} room from your CRA account →`}
            </button>
          </p>
        )}

      {!!b.caveats.length && (
        <ul className="reg-caveats">
          {/* Your own figures in a caveat blur with the others; published limits stay readable. */}
          {b.caveats.map((c, i) => <li key={i}><Mine text={c} mine={b.mine} /></li>)}
        </ul>
      )}
    </div>
  );
}

// This year's CRA figures, published or yours. Shown when one is missing (a
// year the CRA hasn't announced yet) or on request; whatever is typed here is
// used from then on, and clearing it goes back to the published figure.
function YearlyLimits({ data, onSaved }) {
  const [err, setErr] = useState(null);
  const save = async (key, value) => {
    try {
      await api('/limits', { method: 'PUT', body: { country: 'CA', year: data.year, key, value } });
      setErr(null);
      onSaved();
    } catch (e) { setErr(e.message); }
  };
  return (
    <div className="card">
      <h3>{data.year} limits</h3>
      <p className="card-lede">
        {data.limitsPublished
          ? `Published CRA figures for ${data.year}. Type your own figure to use it instead; clear the box to go back.`
          : `The CRA's figures for ${data.year} aren't all in FinStore yet. Enter the missing ones once the CRA announces them, and they're used from then on.`}
      </p>
      {data.limitFigures.map((f) => (
        <div className="acct-row" key={f.key}>
          <span>
            <span className="name">{f.label}</span>
            <span className="sub">
              {f.basis === 'yours'
                ? `Your figure${f.published != null ? ` · published: ${fmtMoney(f.published, 'CAD', 0)}` : ''}`
                : f.basis === 'published' ? 'Published' : 'Not published yet'}
            </span>
          </span>
          <MoneyInput value={f.value} currency="CAD" placeholder="—" width={120} onCommit={(v) => save(f.key, v)} />
        </div>
      ))}
      {err && <p className="hint" style={{ color: 'var(--bad-text)', marginTop: 8 }}>{err}</p>}
    </div>
  );
}

export default function RegisteredRoom({ refreshKey, onDataChanged }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [editing, setEditing] = useState(null);
  const [showLimits, setShowLimits] = useState(false);

  const load = () => { setError(null); return api('/registered').then(setData).catch(setError); };
  useEffect(() => { load(); }, [refreshKey]);

  if (error && !data) return <div className="card"><ErrorState what="Registered accounts" error={error} onRetry={load} /></div>;
  if (!data) return <Loading what="registered accounts" />;

  const save = async (patch) => {
    const res = await api('/registered', { method: 'POST', body: patch });
    // The save endpoint answers with the recomputed status, but a room figure is
    // worth more than the round trip it saves: if anything unexpected comes back,
    // ask again rather than render a card built from a guess about the response.
    if (res && Array.isArray(res.buckets)) setData(res); else await load();
    setEditing(null);
    onDataChanged?.();
  };

  if (!data.tracked) {
    return (
      <div className="card">
        <h3>Canadian registered accounts</h3>
        <Empty>
          No TFSA, RRSP, FHSA or RESP yet. Link one, or add it under Accounts → “Added by you” as an
          investment account of that type.
        </Empty>
      </div>
    );
  }

  const hasRrsp = data.buckets.some((b) => b.key === 'rrsp');

  return (
    <>
      {/* Its own heading, because the block above it answers the same question
          under US rules. Without one, the CRA's deadlines read as a footnote to
          the IRS's. */}
      <div className="nav-section reg-heading">Canadian registered accounts</div>
      <div className="row spread" style={{ marginBottom: 16, flexWrap: 'wrap', gap: 10 }}>
        <span className="hint">
          {data.daysLeftInYear} days left in {data.year}.
          {hasRrsp && ` An RRSP contribution counts for ${data.year} up to ${fmtDate(data.rrspDeadline)}.`}
        </span>
        <span className="row" style={{ gap: 8 }}>
          {!data.limitsPublished && (
            <Chip tone="down" title={`FinStore's published figures were last checked for ${data.limitsVerifiedThrough}`}>
              {data.year} limits not published
            </Chip>
          )}
          <button className="link-btn" onClick={() => setShowLimits((v) => !v)}>{showLimits ? 'hide limits' : `${data.year} limits`}</button>
        </span>
      </div>

      {(showLimits || data.limitsUnfilled.length > 0) && <YearlyLimits data={data} onSaved={() => { load(); onDataChanged?.(); }} />}

      {data.buckets.map((b) => (
        <BucketCard key={b.key} b={b} year={data.year}
          editing={editing === b.key} onEdit={setEditing} onSave={save} />
      ))}

      <p className="hint">
        Your CRA account is the source of truth for room.
        <span className="info-mark" role="img" style={{ cursor: 'help', color: 'var(--muted)', marginLeft: 6, fontSize: 12 }}
          title={`Published CRA limits${data.limitsVerifiedThrough ? `, last checked for ${data.limitsVerifiedThrough}` : ''}, or the ones you entered. FinStore starts from the room on your notice of assessment and counts forward; it never calculates room from transactions. Not tax advice.`}>ⓘ</span>
      </p>
    </>
  );
}
