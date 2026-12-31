import React, { useEffect, useState } from 'react';
import { api, fmtMoney } from './api.js';
import { ProgressBar, Chip, MoneyInput, Stat, Loading, ErrorState, fmtDate, fmtDateShort, Info, Mine } from './ui.jsx';
import Select from './select.jsx';
import './tax.css';


// Getting ready to file, for Canada and the US.
//
// Tax season is a chore made of small errands — find this slip, download that
// one, dig out the dentist's receipt — and the thing that makes it bearable is
// seeing the pile get smaller. So this leads with a countdown and ends with a
// checklist you tick off, and everything between is "here's what FinStore
// spotted, and the slip that has the real number".
//
// What it never does is say what you owe or what you can claim. Every figure is
// labelled with what it is (seen in the feed, published, typed in by you, not
// known), and every caveat the server sends is printed rather than tucked away:
// the sentence saying a T4's gross pay is bigger than the deposits is the one
// that stops someone typing the wrong number into their return.

const COUNTRY = {
  CA: { emoji: '🍁', name: 'Canada', agency: 'CRA', currency: 'CAD' },
  US: { emoji: '🦅', name: 'United States', agency: 'IRS', currency: 'USD' },
};

const longDate = (d, withYear = false) => new Date(`${d}T12:00:00`).toLocaleDateString('en-US',
  { month: 'long', day: 'numeric', ...(withYear ? { year: 'numeric' } : {}) });

// Which countries the helper covers is the profile's answer (features from
// GET /api/profile), not the currencies held.
const countriesFrom = (features) => {
  const out = (features?.taxCountries || []).filter((c) => COUNTRY[c]);
  return out.length ? out : ['CA', 'US'];
};
// Quarterly estimated-tax dates are for the self-employed.
const ESTIMATED_TAX_DATES = new Set(['q1', 'q2', 'q3', 'q4']);

// "in 41 days", said the way a person would say it.
function when(d) {
  if (d.past) return 'done';
  if (d.daysLeft === 0) return 'today';
  if (d.daysLeft === 1) return 'tomorrow';
  return `in ${d.daysLeft} days`;
}

// Amounts per currency, side by side and never added together.
function Amounts({ totals, decimals = 2 }) {
  const entries = Object.entries(totals || {}).filter(([, v]) => v != null);
  if (!entries.length) return <span className="hint">nothing seen</span>;
  return (
    <span className="tax-amounts">
      {entries.map(([cur, v]) => <span key={cur} className="amt">{fmtMoney(v, cur, decimals)}</span>)}
    </span>
  );
}

function SeeRows({ link, onNavigate, label = 'see transactions' }) {
  if (!link || !onNavigate) return null;
  return (
    <button className="link-btn tax-see" onClick={() => onNavigate({ page: link.page, params: link.params })}>
      {label} →
    </button>
  );
}

/* ------------------------------- header -------------------------------- */

function Countdown({ data }) {
  const c = COUNTRY[data.country];
  const f = data.filing;
  const next = data.next;
  let headline;
  if (!f.past && f.daysLeft === 0) headline = `${c.emoji} Today’s the day — ${longDate(f.date)}`;
  else if (!f.past) headline = `${c.emoji} ${f.daysLeft} ${f.daysLeft === 1 ? 'day' : 'days'} until ${longDate(f.date)}`;
  else headline = `${c.emoji} The ${data.year} deadline was ${longDate(f.date, true)}`;

  return (
    <div className="tax-countdown">
      <div className="tax-headline">{headline}</div>
      <div className="tax-subline">
        {f.past
          ? 'Filed already? Then this is a record. If not, filing late still beats not filing — interest only grows.'
          : `${f.label}.${data.ytd ? ` ${data.year} isn’t over yet, so everything below is the year so far.` : ''}`}
        {next && next.key !== 'filing' && !next.past && (
          <> Next up, {when(next)}: {next.label.charAt(0).toLowerCase() + next.label.slice(1)}.</>
        )}
      </div>
    </div>
  );
}

function KeyDates({ dates }) {
  return (
    <div className="tax-dates">
      {dates.map((d) => (
        <div key={d.key} className={`tax-date${d.past ? ' past' : ''}`} title={d.note || undefined}>
          <span className="date-pill">{fmtDateShort(d.date)}</span>
          <span className="tax-date-label">
            {d.label}
            {d.shifted && <span className="hint"> · moved from {fmtDateShort(d.official)}, a weekend</span>}
            {d.note && <span className="tax-date-note">{d.note}</span>}
          </span>
          <span className={`tax-when${!d.past && d.daysLeft <= 30 ? ' soon' : ''}`}>{when(d)}</span>
        </div>
      ))}
    </div>
  );
}

/* -------------------------------- income -------------------------------- */

function Income({ income, onNavigate }) {
  if (!income.groups.length) {
    return (
      <div className="card">
        <h3>Income seen</h3>
        <p className="tax-empty">No pay, interest or dividends showed up in this window. If you had some, it arrived somewhere FinStore can’t see — your slips will have it.</p>
      </div>
    );
  }
  const kinds = [...new Set(income.groups.map((g) => g.kind))];
  return (
    <div className="card">
      <h3>Income seen</h3>
      {kinds.map((kind) => {
        const rows = income.groups.filter((g) => g.kind === kind);
        return (
          <div key={kind} className="tax-block">
            <div className="row spread tax-block-head">
              <span className="tax-block-title">{rows[0].label}</span>
              <Amounts totals={income.totals[kind]} />
            </div>
            {rows.map((g) => (
              <div className="acct-row" key={`${g.payee}-${g.currency}`}>
                <span>
                  <span className="name">{g.payee}</span>
                  <span className="sub">
                    {g.account ? `${g.account} · ` : ''}{g.count} {g.count === 1 ? 'payment' : 'payments'}
                    {' '}<SeeRows link={g.link} onNavigate={onNavigate} label="see them" />
                  </span>
                </span>
                <span className="row" style={{ gap: 10 }}>
                  <Chip tone="muted" title="The slip that should carry the real figure">{g.slip}</Chip>
                  <span className="amt">{fmtMoney(g.total, g.currency)}</span>
                </span>
              </div>
            ))}
          </div>
        );
      })}
      {income.notes.map((n, i) => <p key={i} className="tax-note">{n}</p>)}
    </div>
  );
}

/* --------------------------------- gains --------------------------------- */

function SellRow({ s, country }) {
  return (
    <div className="tax-sell">
      <div className="row spread" style={{ gap: 10, flexWrap: 'wrap' }}>
        <span>
          <span className="name">{fmtDate(s.date)}</span>
          <span className="sub"> · sold {s.quantity} in {s.account}</span>
        </span>
        <span className="row" style={{ gap: 8 }}>
          {s.term && <Chip tone="muted">{s.term === 'mixed' ? 'part long, part short' : `${s.term}-term`}</Chip>}
          {s.flag && <Chip tone="down">{s.flag.kind === 'wash' ? 'possible wash sale' : 'possible superficial loss'}</Chip>}
          <span className={`amt${s.gain == null ? ' tax-nil' : s.gain < 0 ? ' neg-text' : ''}`}>
            {s.gain == null ? 'cost unknown' : fmtMoney(s.gain, s.currency)}
          </span>
        </span>
      </div>
      <div className="tax-sell-detail">
        {s.gain == null
          ? s.unknownReason
          : <>Proceeds <span className="money">{fmtMoney(s.proceeds, s.currency)}</span> less {country === 'CA' ? 'ACB' : 'cost'} <span className="money">{fmtMoney(s.cost, s.currency)}</span>.
            {s.lots?.length > 1 && ` Lots bought ${s.lots.map((l) => fmtDateShort(l.acquired)).join(' and ')}.`}
            {s.term === 'mixed' && <> Long-term <span className="money">{fmtMoney(s.longTerm, s.currency)}</span>, short-term <span className="money">{fmtMoney(s.shortTerm, s.currency)}</span>.</>}</>}
      </div>
      {s.flag && <div className="tax-flag">{s.flag.text}</div>}
    </div>
  );
}

function Security({ sec, country, open, onToggle }) {
  return (
    <div className={`tax-sec${open ? ' open' : ''}`}>
      <button className="tax-sec-head" onClick={onToggle} aria-expanded={open}>
        <span className="tax-caret" aria-hidden="true">›</span>
        <span className="tax-sec-name">
          {sec.ticker || sec.name}
          <span className="sub"> {sec.ticker ? sec.name : ''} · {sec.sells.length} {sec.sells.length === 1 ? 'sale' : 'sales'}</span>
        </span>
        <span className={`amt${sec.gain == null ? ' tax-nil' : sec.gain < 0 ? ' neg-text' : ''}`}>
          {sec.gain == null ? 'cost unknown' : fmtMoney(sec.gain, sec.currency)}
        </span>
      </button>
      {open && (
        <div className="tax-sec-body">
          {sec.sells.map((s) => <SellRow key={s.id} s={s} country={country} />)}
          {/* The walk behind the number, so the ACB can be checked line by line
              against a broker statement instead of taken on trust. */}
          <div className="tax-events-head">
            {country === 'CA' ? `Every trade in the pool (${sec.accounts.join(', ')})` : `Every trade (${sec.accounts.join(', ')})`}
          </div>
          <table className="tax-events">
            <thead>
              <tr>
                <th>Date</th><th>What</th><th className="num">Units</th><th className="num">Amount</th>
                {country === 'CA' && <><th className="num">Units after</th><th className="num">ACB after</th></>}
              </tr>
            </thead>
            <tbody>
              {sec.events.map((e, i) => (
                <tr key={i}>
                  <td>{fmtDateShort(e.date)}</td>
                  <td>{e.kind}{e.account && sec.accounts.length > 1 ? <span className="hint"> · {e.account}</span> : null}</td>
                  <td className="num">{e.quantity}</td>
                  <td className="num">{e.amount == null ? '—' : fmtMoney(e.amount, sec.currency)}</td>
                  {country === 'CA' && (
                    <>
                      <td className="num">{e.unitsAfter}</td>
                      <td className="num">
                        {e.acbAfter == null ? 'unknown' : fmtMoney(e.acbAfter, sec.currency)}
                        {e.acbPerUnit != null && <span className="hint"> ({fmtMoney(e.acbPerUnit, sec.currency)}/unit)</span>}
                      </td>
                    </>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function Gains({ gains, country }) {
  const [open, setOpen] = useState(null);
  const totals = Object.entries(gains.totals);
  return (
    <div className="card">
      <h3>Gains from selling, in taxable accounts</h3>
      {!gains.securities.length ? (
        <p className="tax-empty">No sales in a taxable account this year. Nothing to report here — one less thing.</p>
      ) : (
        <>
          {totals.map(([cur, t]) => (
            <div key={cur} className="review-grid tax-gain-stats">
              <Stat label={totals.length > 1 ? `Net gain (${cur})` : 'Net gain'} value={fmtMoney(t.gain, cur, 0)} tone={t.gain < 0 ? 'down' : undefined}
                sub={`${t.sales} ${t.sales === 1 ? 'sale' : 'sales'} with a known cost${t.excluded ? `, ${t.excluded} left out` : ''}`} />
              <Stat label="Proceeds" value={fmtMoney(t.proceeds, cur, 0)} sub={country === 'CA' ? `less ${fmtMoney(t.cost, cur, 0)} ACB` : `less ${fmtMoney(t.cost, cur, 0)} cost`} />
              {country === 'CA'
                ? <Stat label="Taxable part" value={t.taxable == null ? 'Not known' : fmtMoney(t.taxable, cur, 0)}
                  sub={gains.inclusionRate == null ? 'inclusion rate not known for this year' : `${Math.round(gains.inclusionRate * 100)}% inclusion`} />
                : <Stat label="Long-term" value={fmtMoney(t.longTerm, cur, 0)} sub={`short-term ${fmtMoney(t.shortTerm, cur, 0)}`} />}
            </div>
          ))}
          {totals.some(([, t]) => t.flaggedLosses < 0) && (
            <p className="tax-note">
              <span className="money">{totals.filter(([, t]) => t.flaggedLosses < 0).map(([cur, t]) => fmtMoney(t.flaggedLosses, cur, 0)).join(' and ')}</span> of
              {' '}the losses above may not be deductible yet — see the flagged sales.
            </p>
          )}
          <div className="tax-secs">
            {gains.securities.map((s) => (
              <Security key={s.key} sec={s} country={country} open={open === s.key}
                onToggle={() => setOpen(open === s.key ? null : s.key)} />
            ))}
          </div>
        </>
      )}
      {gains.notes.map((n, i) => <p key={i} className="tax-note">{n}</p>)}
    </div>
  );
}

/* ------------------------------ deductions ------------------------------ */

const STATUS = {
  seen: { tone: 'muted', label: 'worth checking' },
  ask: { tone: 'down', label: 'a question for you' },
  reminder: { tone: 'muted', label: 'just a reminder' },
};

function Itemised({ it }) {
  const [status, setStatus] = useState('single');
  const std = it.standard[status];
  const verdict = std == null ? null : it.ceiling < std ? 'standard' : 'compare';
  return (
    <div className="tax-itemised">
      <div className="row spread" style={{ gap: 10, flexWrap: 'wrap' }}>
        <span className="tax-block-title">Itemise, or take the standard deduction?</span>
        <div className="seg">
          {[['single', 'Single'], ['joint', 'Joint'], ['head', 'Head of household']].map(([k, l]) => (
            <button key={k} className={status === k ? 'active' : ''} onClick={() => setStatus(k)}>{l}</button>
          ))}
        </div>
      </div>
      <div className="tax-vs">
        <div>
          <div className="stat-label">Itemised, at most</div>
          <div className="stat-value">{fmtMoney(it.ceiling, 'USD', 0)}</div>
          <div className="stat-delta">
            gifts {fmtMoney(it.parts.donations, 'USD', 0)} · medical {fmtMoney(it.parts.medical, 'USD', 0)} · SALT {fmtMoney(it.parts.salt, 'USD', 0)}
          </div>
        </div>
        <div className="tax-vs-sep">vs</div>
        <div>
          <div className="stat-label">Standard deduction</div>
          <div className="stat-value">{std == null ? 'Check the current figure' : fmtMoney(std, 'USD', 0)}</div>
          <div className="stat-delta">{std == null ? 'enter it under the yearly figures' : 'published for this year'}</div>
        </div>
      </div>
      <p className="tax-note">
        {verdict === 'standard' && 'Even counting every medical dollar, the standard deduction is bigger — it is very likely the better choice.'}
        {verdict === 'compare' && 'The itemised ceiling reaches the standard deduction. Worth comparing properly: medical only counts above the AGI floor, and FinStore can’t see your AGI.'}
        {verdict == null && 'Without the standard deduction for this year there is nothing to compare against.'}
        {it.note ? ` ${it.note}` : ''}
      </p>
    </div>
  );
}

function Deductions({ list, itemised, country, onNavigate }) {
  // Reminders alone are not a reason to show the card (GET /api/tax `show`).
  const leads = list.filter((d) => d.status !== 'reminder');
  return (
    <div className="card">
      <h3>Deductions and credits<Info>Leads from your transactions, not claims: the amounts are what went through the bank.</Info></h3>
      {itemised && <Itemised it={itemised} />}
      {leads.map((d) => (
        <div key={d.key} className={`tax-block${d.status === 'reminder' ? ' muted' : ''}`}>
          <div className="row spread tax-block-head">
            <span className="row" style={{ gap: 8 }}>
              <span className="tax-block-title">{d.title}</span>
              <Chip tone={STATUS[d.status]?.tone}>{STATUS[d.status]?.label}</Chip>
            </span>
            {/* A candidate read from accounts (the IRA's Roth side) can have rows and
                no deductible total; "nothing seen" above them would contradict them. */}
            {d.status !== 'reminder' && !(d.accounts?.length && !Object.keys(d.totals || {}).length) && <Amounts totals={d.totals} />}
          </div>
          {d.groups?.map((g) => (
            <div className="acct-row compact" key={`${g.payee}-${g.currency}`}>
              <span>
                <span className="name">{g.payee}</span>
                <span className="sub">
                  {g.count} {g.count === 1 ? 'payment' : 'payments'}{g.count > 1 ? `, ${fmtDateShort(g.first)} – ${fmtDateShort(g.last)}` : `, ${fmtDateShort(g.first)}`}
                  {' '}<SeeRows link={g.link} onNavigate={onNavigate} label="see them" />
                </span>
              </span>
              <span className="amt">{fmtMoney(g.total, g.currency)}</span>
            </div>
          ))}
          {d.accounts?.map((a) => (
            <div className="acct-row compact" key={a.accountId}>
              <span>
                <span className="name">{a.name}</span>
                <span className="sub">{a.roth ? 'Roth — not deductible' : a.known ? `${a.count} ${a.count === 1 ? 'contribution' : 'contributions'}` : 'no transaction history'}</span>
              </span>
              <span className={`amt${a.total == null ? ' tax-nil' : ''}`}>{a.total == null ? 'not known' : fmtMoney(a.total, a.currency)}</span>
            </div>
          ))}
          {d.body.map((b, i) => <p key={i} className="tax-body"><Mine text={b} mine={d.mine} /></p>)}
        </div>
      ))}
      {country === 'CA' && (
        <p className="hint">Amounts in US dollars need converting to Canadian dollars before they go on a Canadian return.</p>
      )}
    </div>
  );
}

/* ------------------------------- checklist ------------------------------- */

function Checklist({ checklist, onTick, busy }) {
  const likely = checklist.items.filter((i) => i.likely || i.done);
  const unlikely = checklist.items.filter((i) => !i.likely && !i.done);
  const all = checklist.total > 0 && checklist.done === checklist.total;
  const item = (i) => (
    <li key={i.id} className={`tax-check${i.done ? ' done' : ''}`}>
      <button className="tax-box" role="checkbox" aria-checked={i.done} disabled={busy}
        onClick={() => onTick(i.id, !i.done)} aria-label={`${i.done ? 'Untick' : 'Tick'} ${i.label}`}>
        {i.done && (
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.2"
            strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 6L9 17l-5-5" /></svg>
        )}
      </button>
      <span>
        <span className="tax-check-label">{i.label}</span>
        <span className="tax-check-why"><Mine text={i.why} mine={i.mine} /></span>
      </span>
    </li>
  );
  return (
    <div className="card">
      <div className="row spread" style={{ alignItems: 'baseline', marginBottom: 10 }}>
        <h3 style={{ marginBottom: 0 }}>Checklist<Info>Built from what’s in your accounts. Ticks are saved per country and year.</Info></h3>
        <span className={`tax-progress${all ? ' all' : ''}`}>
          {all ? 'All gathered — nicely done' : `${checklist.done} of ${checklist.total} gathered`}
        </span>
      </div>
      <ProgressBar pct={checklist.total ? (checklist.done / checklist.total) * 100 : 0} tone={all ? 'good' : 'brand'} height={7} />
      <ul className="tax-checks">{likely.map(item)}</ul>
      {!!unlikely.length && (
        <>
          <div className="tax-events-head">Probably not needed this year</div>
          <ul className="tax-checks muted">{unlikely.map(item)}</ul>
        </>
      )}
    </div>
  );
}

/* -------------------------------- figures -------------------------------- */

function PctInput({ value, onCommit, label = 'Percentage' }) {
  const [draft, setDraft] = useState(null);
  const shown = draft ?? (value == null ? '' : String(Math.round(value * 100000) / 1000));
  const commit = () => {
    if (draft == null) return;
    const n = draft.trim() === '' ? null : Number(draft.replace(/[^0-9.]/g, ''));
    setDraft(null);
    if (n == null) onCommit(null);
    else if (Number.isFinite(n)) onCommit(n / 100);
  };
  return (
    <span className="pct-input">
      <input type="text" inputMode="decimal" value={shown} placeholder="—" aria-label={label}
        onChange={(e) => setDraft(e.target.value)} onBlur={commit}
        onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') setDraft(null); }} />
      <span className="pct-sym">%</span>
    </span>
  );
}

function Figures({ data, onSave, err }) {
  const [open, setOpen] = useState(() => data.figures.some((f) => f.value == null));
  const c = COUNTRY[data.country];
  const missing = data.figures.filter((f) => f.value == null).length;
  return (
    <div className="card">
      <div className="row spread" style={{ alignItems: 'baseline' }}>
        <h3 style={{ marginBottom: 0 }}>
          Yearly figures
          <Info>{`Published ${c.agency} figures for ${data.year}, last checked for ${data.verifiedThrough}. Type a figure to use your own; clear the box to go back.`}</Info>
        </h3>
        <button className="btn small" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? 'Hide figures' : missing ? `Show figures (${missing} to check)` : 'Show figures'}
        </button>
      </div>
      {open && (
        <>
          {data.figures.map((f) => (
            <div className="acct-row" key={f.key}>
              <span>
                <span className="name">{f.label}</span>
                <span className="sub">
                  {f.basis === 'yours' ? <span className="money">{`Your figure${f.published != null ? ` · published: ${f.kind === 'rate' ? `${f.published * 100}%` : fmtMoney(f.published, c.currency, 0)}` : ''}`}</span>
                    : f.basis === 'published' ? f.source : <span className="tax-check-figure">Check the current figure. {f.source}</span>}
                </span>
              </span>
              {f.kind === 'rate'
                ? <PctInput value={f.value} onCommit={(v) => onSave(f.key, v)} />
                : <MoneyInput value={f.value} currency={c.currency} placeholder="—" width={120} onCommit={(v) => onSave(f.key, v)} />}
            </div>
          ))}
          {err && <p className="hint" style={{ color: 'var(--bad-text)', marginTop: 8 }}>{err}</p>}
        </>
      )}
    </div>
  );
}

/* --------------------------------- page --------------------------------- */

export default function TaxHelper({ refreshKey, features, onNavigate }) {
  const countries = countriesFrom(features);
  const [country, setCountry] = useState(countries[0]);
  const [year, setYear] = useState(null); // null: the server's sensible default
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [figErr, setFigErr] = useState(null);
  const [retry, setRetry] = useState(0);

  // A country that's no longer held (or the first load of currencies) moves the
  // switch to one that is.
  useEffect(() => {
    if (!countries.includes(country)) { setCountry(countries[0]); setYear(null); }
  }, [countries.join(',')]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    // Switching country or year quickly fires overlapping requests; only the
    // last one asked for may land.
    let live = true;
    setError(null);
    api(`/tax?country=${country}${year ? `&year=${year}` : ''}`)
      .then((d) => { if (live) setData(d); })
      .catch((e) => {
        if (!live) return;
        setError(e.message);
      });
    return () => { live = false; };
  }, [country, year, refreshKey, retry]);

  if (error && !data) return <div className="card"><ErrorState what="Tax season" error={{ message: error }} onRetry={() => setRetry((n) => n + 1)} /></div>;
  if (!data) return <Loading what="tax season" />;

  const c = COUNTRY[data.country];
  // A checklist and dates; the rest only when the data has something for it.
  // An older server sends no `show`, and then everything shows as before.
  const show = data.show || { income: true, gains: true, deductions: true, itemised: !!data.itemised };
  const dates = features && !features.estimatedTax ? data.dates.filter((d) => !ESTIMATED_TAX_DATES.has(d.key)) : data.dates;
  const tick = async (id, done) => {
    setBusy(true);
    try { setData(await api('/tax/checklist', { method: 'POST', body: { country: data.country, year: data.year, id, done } })); }
    catch (e) { setError(e.message); }
    finally { setBusy(false); }
  };
  const saveFigure = async (key, value) => {
    setFigErr(null);
    try { setData(await api('/tax/figures', { method: 'PUT', body: { country: data.country, year: data.year, key, value } })); }
    catch (e) { setFigErr(e.message); }
  };

  return (
    <div className="tax">
      <div className="card tax-hero">
        <div className="row spread" style={{ gap: 10, flexWrap: 'wrap', marginBottom: 14 }}>
          {countries.length > 1 ? (
            <div className="seg" role="tablist" aria-label="Country">
              {countries.map((k) => (
                <button key={k} role="tab" aria-selected={data.country === k} className={data.country === k ? 'active' : ''}
                  onClick={() => { setCountry(k); setYear(null); }}>
                  {COUNTRY[k].emoji} {COUNTRY[k].name}
                </button>
              ))}
            </div>
          ) : <span className="tax-block-title">{c.emoji} {c.name}</span>}
          <Select value={data.year} minWidth={170} onChange={(y) => setYear(y)}
            options={data.years.map((y) => ({
              value: y,
              label: `${y} tax year${y === Number(data.asOf.slice(0, 4)) ? ' (so far)' : ''}`,
            }))} />
        </div>
        <Countdown data={{ ...data, next: dates.find((d) => !d.past) || null }} />
        <KeyDates dates={dates} />
        {error && <p className="hint" style={{ color: 'var(--bad-text)', marginTop: 8 }}>{error}</p>}
      </div>

      <Checklist checklist={data.checklist} onTick={tick} busy={busy} />
      {show.income && <Income income={data.income} onNavigate={onNavigate} />}
      {show.gains && <Gains gains={data.gains} country={data.country} />}
      {(show.deductions || show.itemised) && (
        <Deductions list={data.deductions} itemised={show.itemised ? data.itemised : null} country={data.country} onNavigate={onNavigate} />
      )}
      <Figures key={`${data.country}-${data.year}`} data={data} onSave={saveFigure} err={figErr} />

      <div className="row spread tax-foot" style={{ gap: 12, flexWrap: 'wrap' }}>
        <a className="btn primary" href={`/api/tax/export.csv?country=${data.country}&year=${data.year}`} download>
          Download for your accountant (CSV)
        </a>
        <span className="hint">
          Not tax advice: your slips and the {c.agency} are the source of truth.
          <Info>{data.notes.join(' ')}</Info>
        </span>
      </div>
    </div>
  );
}
