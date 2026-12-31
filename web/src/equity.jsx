import React, { useEffect, useState } from 'react';
import { api, fmtMoney } from './api.js';
import { Loading, Empty, ErrorState, Info, CardLabel, Mine, Chip, Field, Stat, ProgressBar, fmtDate } from './ui.jsx';
import Select from './select.jsx';
import { useToast } from './toast.jsx';
import { IMPORT_TYPE } from './importer.jsx';
import './equity.css';

// Wealth → Equity: the stock-plan account read for what it is.
//
// The server (server/equity.js) owns every figure: vested and unvested shares
// from holdings, the share of net worth (vested only), grants and their vests,
// and vests inferred where no schedule is entered. This file lays them out and
// edits grants. Each upcoming vest is valued at today's price: a fact about
// the shares, with nothing said about tax.

const pct = (n) => `${n >= 10 ? Math.round(n) : Math.round(n * 10) / 10}%`;
const qty = (n) => Number(n).toLocaleString('en-US', { maximumFractionDigits: 4 });
const sharesText = (n) => `${qty(n)} share${n === 1 ? '' : 's'}`;

// ---------- the grant form ----------

const blankPeriodic = { months: '48', cliffMonths: '12', every: 'quarterly', start: '' };

function fromGrant(g, prefill) {
  if (!g) {
    return { label: '', security: prefill?.security || '', grantDate: '', totalShares: prefill?.totalShares ? String(prefill.totalShares) : '', type: 'periodic', ...blankPeriodic, vests: '' };
  }
  const s = g.schedule;
  return {
    label: g.label, security: g.securityGuessed ? '' : g.security || '', grantDate: g.grantDate, totalShares: String(g.totalShares), type: s.type,
    ...(s.type === 'periodic'
      ? { months: String(s.months), cliffMonths: String(s.cliffMonths), every: s.every, start: s.start || '', vests: '' }
      : { ...blankPeriodic, vests: s.vests.map((v) => `${v.date}, ${v.shares}`).join('\n') }),
  };
}

// "2027-03-01, 100" per line (a tab or spaces work too).
function parseVestLines(text) {
  const vests = [];
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const m = line.trim().match(/^(\d{4}-\d{2}-\d{2})[\s,;]+([\d,]*\.?\d+)$/);
    if (!m) throw new Error(`Line ${i + 1}: write a date and a number of shares, like 2027-03-01, 100.`);
    vests.push({ date: m[1], shares: Number(m[2].replace(/,/g, '')) });
  }
  if (!vests.length) throw new Error('List at least one vest.');
  return vests;
}

const int = (s) => (/^\d+$/.test(String(s).trim()) ? Number(s) : NaN);

function GrantForm({ grant, prefill, cadences, stocks, onSaved, onCancel }) {
  const [f, setF] = useState(() => fromGrant(grant, prefill));
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e?.target ? e.target.value : e }));
  const listId = React.useId();

  const submit = async (e) => {
    e.preventDefault();
    setErr(null);
    let body;
    try {
      const total = f.totalShares.trim() === '' ? null : Number(f.totalShares.replace(/,/g, ''));
      if (f.type === 'periodic' && !(total > 0)) throw new Error('Total shares must be a number above zero.');
      const schedule = f.type === 'periodic'
        ? { type: 'periodic', months: int(f.months), cliffMonths: int(f.cliffMonths || '0'), every: f.every, ...(f.start ? { start: f.start } : {}) }
        : { type: 'explicit', vests: parseVestLines(f.vests) };
      body = { label: f.label.trim(), security: f.security.trim() || null, grantDate: f.grantDate, schedule };
      if (total != null) body.totalShares = total;
    } catch (x) {
      return setErr(x.message);
    }
    setBusy(true);
    try {
      const saved = grant
        ? await api(`/equity/grants/${grant.id}`, { method: 'PUT', body })
        : await api('/equity/grants', { method: 'POST', body });
      onSaved(saved, !grant);
    } catch (x) {
      setErr(x.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="eq-form" onSubmit={submit}>
      <div className="form-grid">
        <Field label="Name"><input type="text" value={f.label} maxLength={80} onChange={set('label')} placeholder="ACME RSU 2025" /></Field>
        <Field label="Stock" hint={stocks.length === 1 ? `Leave empty for ${stocks[0]}.` : null}>
          <input type="text" value={f.security} maxLength={40} onChange={set('security')} placeholder="ACME" list={listId} />
          <datalist id={listId}>{stocks.map((s) => <option key={s} value={s} />)}</datalist>
        </Field>
        <Field label="Grant date"><input type="date" value={f.grantDate} onChange={set('grantDate')} required /></Field>
        <Field label="Total shares" hint={f.type === 'explicit' ? 'Optional: the vests below add up to it.' : null}>
          <input type="text" inputMode="decimal" value={f.totalShares} onChange={set('totalShares')} placeholder="4800" />
        </Field>
      </div>
      <div className="seg eq-type" role="radiogroup" aria-label="Schedule">
        <button type="button" role="radio" aria-checked={f.type === 'periodic'} className={f.type === 'periodic' ? 'active' : ''} onClick={() => set('type')('periodic')}>Cliff, then regular vests</button>
        <button type="button" role="radio" aria-checked={f.type === 'explicit'} className={f.type === 'explicit' ? 'active' : ''} onClick={() => set('type')('explicit')}>Dates and amounts</button>
      </div>
      {f.type === 'periodic' ? (
        <div className="form-grid">
          <Field label="Vests over (months)"><input type="text" inputMode="numeric" value={f.months} onChange={set('months')} /></Field>
          <Field label="Cliff (months)" hint="0 for no cliff."><input type="text" inputMode="numeric" value={f.cliffMonths} onChange={set('cliffMonths')} /></Field>
          <Field label="Then vests">
            <Select value={f.every} onChange={set('every')} options={(cadences || []).map((c) => ({ value: c.key, label: c.label }))} />
          </Field>
          <Field label="Vesting starts" hint="Leave empty to count from the grant date.">
            <input type="date" value={f.start} onChange={set('start')} />
          </Field>
        </div>
      ) : (
        <Field label="Vests, one per line: date, shares">
          <textarea className="eq-text" rows={5} value={f.vests} onChange={set('vests')} placeholder={'2026-03-01, 1200\n2026-06-01, 300'} />
        </Field>
      )}
      {err && <div className="eq-err" role="alert">{err}</div>}
      <div className="row eq-actions">
        <button type="submit" className="btn small" disabled={busy}>{grant ? 'Save grant' : 'Add grant'}</button>
        <button type="button" className="link-btn" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

// ---------- importing vest events ----------

function ImportVests({ onImported, onCancel }) {
  const [csv, setCsv] = useState('');
  const [preview, setPreview] = useState(null);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const send = async (dryRun) => {
    setBusy(true); setErr(null);
    try {
      const r = await api('/equity/grants/import', { method: 'POST', body: { csv, dryRun }, headers: { 'Content-Type': IMPORT_TYPE } });
      if (dryRun) setPreview(r.grants);
      else onImported(r.grants);
    } catch (x) {
      setErr(x.message); setPreview(null);
    } finally {
      setBusy(false);
    }
  };
  const readFile = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    file.text().then((t) => { setCsv(t); setPreview(null); });
  };
  return (
    <div className="eq-form">
      <p className="hint" style={{ marginTop: 0 }}>
        A header row with a vest date and a shares column. Optional: the grant each row belongs to, its grant date, and the ticker.
        Rows of one grant become one grant.
      </p>
      <textarea className="eq-text" rows={6} value={csv} onChange={(e) => { setCsv(e.target.value); setPreview(null); }}
        placeholder={'Grant,Grant date,Vest date,Shares,Ticker\nACME RSU 2025,2025-03-01,2026-03-01,1200,ACME'} aria-label="Vest events CSV" />
      <div className="row eq-actions">
        <label className="link-btn eq-file">Choose a file…<input type="file" accept=".csv,text/csv" onChange={readFile} /></label>
      </div>
      {preview && (
        <ul className="eq-preview">
          {preview.map((g) => (
            <li key={g.label}><b>{g.label}</b> <span className="sub"><span className="money">{sharesText(g.totalShares)}</span> in {g.schedule.vests.length} vest{g.schedule.vests.length === 1 ? '' : 's'}, granted {fmtDate(g.grantDate)}{g.security ? ` · ${g.security}` : ''}</span></li>
          ))}
        </ul>
      )}
      {err && <div className="eq-err" role="alert">{err}</div>}
      <div className="row eq-actions">
        {preview
          ? <button type="button" className="btn small" disabled={busy} onClick={() => send(false)}>Import {preview.length} grant{preview.length === 1 ? '' : 's'}</button>
          : <button type="button" className="btn small" disabled={busy || !csv.trim()} onClick={() => send(true)}>Preview</button>}
        <button type="button" className="link-btn" onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

// ---------- the cards ----------

function Holding({ p, multi }) {
  return (
    <div className="eq-holding">
      <div className="row spread">
        <span>
          <b>{p.ticker || p.name}</b>
          <span className="sub">{p.accounts.map((a) => a.name).join(' · ')}{multi ? ` · ${p.currency}` : ''}</span>
          {!p.employerStock && <> <Chip tone="muted" title="Not counted in the share of net worth until it is marked as your employer's stock">not marked as employer stock</Chip></>}
        </span>
        {p.price ? <span className="sub money">{fmtMoney(p.price, p.currency)} a share</span> : null}
      </div>
      <div className="eq-split">
        <div>
          <div className="stat-label">Vested, yours</div>
          <div className="amt">{fmtMoney(p.vested.value, p.currency)}</div>
          <div className="sub num">{sharesText(p.vested.shares)}</div>
        </div>
        <div>
          <div className="stat-label">Unvested, not counted</div>
          {p.unvested.reported || p.unvested.shares > 0
            ? <>
                <div className="amt">{fmtMoney(p.unvested.value, p.currency)}</div>
                <div className="sub num">{sharesText(p.unvested.shares)}</div>
              </>
            : <div className="sub">The account doesn't report vesting.</div>}
        </div>
      </div>
    </div>
  );
}

function ShareOfNetWorth({ s, multi, threshold }) {
  return (
    <div className="eq-share">
      <div className="review-grid">
        <Stat label={`Vested employer stock${multi ? ` (${s.currency})` : ''}`} value={fmtMoney(s.vestedValue, s.currency)} sub="counted in net worth" />
        <Stat label="Share of net worth" value={s.share == null ? 'n/a' : pct(s.share)}
          sub={s.share == null ? 'no net worth to measure against' : `of ${fmtMoney(s.netWorth, s.currency)}`} />
        <Stat label="Unvested" value={fmtMoney(s.unvestedValue, s.currency)} sub="not counted until it vests" />
        <Stat label="Unvested as a share" value={s.unvestedShare == null ? 'n/a' : pct(s.unvestedShare)} sub="if it were counted" />
      </div>
      {s.share != null && (
        <div style={{ marginTop: 8 }}>
          <ProgressBar pct={Math.min(100, s.share)} mark={threshold} tone={s.concentrated ? 'warn' : 'brand'} />
        </div>
      )}
      {s.note && <p className="eq-note"><Mine text={s.note.text} mine={s.note.mine} /></p>}
      {s.unvestedLeftOut > 0 && (
        <p className="hint">
          Net worth here leaves out <span className="money">{fmtMoney(s.unvestedLeftOut, s.currency)}</span> of unvested shares
          that the account's balance includes, so the share counts vested shares only.
        </p>
      )}
    </div>
  );
}

function Upcoming({ data, multi, onEnterSchedule }) {
  const { upcoming, inferred, upcomingMonths } = data;
  const totals = {};
  for (const u of upcoming) {
    if (u.estValue == null || !u.currency) continue;
    totals[u.currency] = (totals[u.currency] || 0) + u.estValue;
  }
  return (
    <div className="card">
      <CardLabel info={<>Each vest is valued at today's price, shares times the latest price FinStore has. The value on the vest day itself will differ, and that is the figure your pay slip shows.</>}>
        Upcoming vests, next {upcomingMonths} months
      </CardLabel>
      {!upcoming.length
        ? <Empty>No vests in the next {upcomingMonths} months.</Empty>
        : (
          <>
            <p className="hint" style={{ margin: '6px 0 10px' }}>
              <span className="money">{sharesText(upcoming.reduce((t, u) => t + u.shares, 0))}</span>
              {Object.keys(totals).length > 0 && <>, worth about {Object.entries(totals).map(([c, v], i) => (
                <React.Fragment key={c}>{i ? ' and ' : ''}<span className="money">{fmtMoney(v, c)}</span></React.Fragment>
              ))} at today's price</>}.
            </p>
            <div style={{ overflowX: 'auto' }}>
              <table className="tx eq-table">
                <thead><tr><th>Date</th><th>Grant</th><th className="num">Shares</th><th className="num">Value at today's price</th></tr></thead>
                <tbody>
                  {upcoming.map((u, i) => (
                    <tr key={`${u.grantId ?? u.security}-${u.date}-${i}`}>
                      <td>{fmtDate(u.date)}</td>
                      <td>{u.label}{u.inferred && <> <Chip tone="muted" title="No schedule entered: worked out from the unvested shares">inferred</Chip></>}</td>
                      <td className="num">{qty(u.shares)}</td>
                      <td className="num">{u.estValue == null ? <span className="sub">no price</span> : fmtMoney(u.estValue, u.currency)}{multi && u.currency ? <span className="sub">{u.currency}</span> : null}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      {inferred.map((x) => (
        <div className="eq-inferred" key={x.security}>
          <p className="hint" style={{ margin: 0 }}><Mine text={x.note} mine={x.mine} /></p>
          <button type="button" className="btn small" onClick={() => onEnterSchedule(x)}>Enter the schedule</button>
        </div>
      ))}
    </div>
  );
}

function GrantRow({ g, onEdit, onDelete, busy }) {
  const done = g.totalShares ? (g.vestedShares / g.totalShares) * 100 : 0;
  return (
    <div className="eq-grant">
      <div className="row spread eq-grant-head">
        <span>
          <b>{g.label}</b>
          <span className="sub">{g.security || 'stock not set'} · granted {fmtDate(g.grantDate)} · {g.describe}</span>
        </span>
        <span className="row" style={{ gap: 12 }}>
          <button type="button" className="link-btn" onClick={onEdit} disabled={busy}>Edit</button>
          <button type="button" className="link-btn danger" onClick={onDelete} disabled={busy}>Delete</button>
        </span>
      </div>
      <ProgressBar pct={done} />
      <div className="row spread eq-grant-foot">
        <span className="sub num" style={{ marginLeft: 0 }}>
          {qty(g.vestedShares)} of {sharesText(g.totalShares)} vested{g.vestedValue != null && <> · <span className="money">{fmtMoney(g.vestedValue, g.currency)}</span> at today's price</>}
        </span>
        <span className="sub" style={{ marginLeft: 0 }}>
          {g.next
            ? <>Next: {fmtDate(g.next.date)}, <span className="money">{sharesText(g.next.shares)}</span>{g.next.estValue != null && <> (<span className="money">{fmtMoney(g.next.estValue, g.currency)}</span>)</>}</>
            : 'Fully vested'}
        </span>
      </div>
    </div>
  );
}

export default function Equity({ multi, refreshKey, onDataChanged }) {
  const toast = useToast();
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(null);
  const [version, setVersion] = useState(0);
  const [form, setForm] = useState(null); // null | { grant } | { prefill } | 'import'
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    api('/equity')
      .then((d) => { if (live) { setData(d); setFailed(null); } })
      .catch((e) => { if (live) setFailed(e); });
    return () => { live = false; };
  }, [refreshKey, version]);

  // The Equity tab's own gate (features.equity) and other pages read grants:
  // the app-wide refresh fetches everything again, this view included.
  const reload = () => (onDataChanged ? onDataChanged() : setVersion((v) => v + 1));

  if (failed) return <div className="card"><ErrorState what="Equity" error={failed} onRetry={() => setVersion((v) => v + 1)} /></div>;
  if (!data) return <div className="card"><Loading what="equity" /></div>;

  const stocks = [...new Set([...data.positions.map((p) => p.key), ...data.grants.map((g) => g.security).filter(Boolean)])];
  const full = data.grants.length >= data.maxGrants;

  const remove = async (g) => {
    setBusy(true);
    try {
      const { deleted } = await api(`/equity/grants/${g.id}`, { method: 'DELETE' });
      reload();
      toast(`${g.label} deleted`, {
        undo: async () => { await api('/equity/grants', { method: 'POST', body: deleted }); reload(); },
      });
    } catch (x) {
      toast(x.message, { tone: 'bad' });
    } finally {
      setBusy(false);
    }
  };

  const openSchedule = (x) => {
    setForm({ prefill: { security: x.security } });
    window.requestAnimationFrame(() => document.getElementById('eq-grants')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  };

  return (
    <>
      <div className="card">
        <CardLabel info={<>Vested shares are yours and count in net worth. Unvested shares are a promise and are shown beside it, never in it.
          A note appears when vested employer stock is more than {data.threshold}% of net worth.</>}>
          Employer stock
        </CardLabel>
        {data.shares.length
          ? data.shares.map((s) => <ShareOfNetWorth key={s.currency} s={s} multi={multi} threshold={data.threshold} />)
          : <Empty>No employer stock held. Mark a holding as your employer's stock under Investments, or add a grant below.</Empty>}
        {data.positions.length > 0 && (
          <div className="eq-holdings">
            {data.positions.map((p) => <Holding key={`${p.key}-${p.currency}`} p={p} multi={multi} />)}
          </div>
        )}
      </div>

      <Upcoming data={data} multi={multi} onEnterSchedule={openSchedule} />

      <div className="card" id="eq-grants">
        <CardLabel
          info={<>A grant's schedule says when its shares vest: a cliff and then regular vests, or a list of dates and amounts.
            Shares vested by the schedule may since have been sold; what you hold is in Employer stock above.</>}
          right={(
            <span className="row" style={{ gap: 8 }}>
              <button type="button" className="btn small" disabled={full} title={full ? `At most ${data.maxGrants} grants` : undefined}
                onClick={() => setForm(form === 'import' ? null : 'import')}>{form === 'import' ? 'Close' : 'Import vests (CSV)'}</button>
              <button type="button" className="btn small" disabled={full} title={full ? `At most ${data.maxGrants} grants` : undefined}
                onClick={() => setForm(form && form !== 'import' && !form.grant ? null : { prefill: null })}>{form && form !== 'import' && !form.grant ? 'Close' : 'Add a grant'}</button>
            </span>
          )}>
          Grants
        </CardLabel>

        {form === 'import' && (
          <ImportVests onCancel={() => setForm(null)}
            onImported={(created) => {
              setForm(null); reload();
              toast(`${created.length} grant${created.length === 1 ? '' : 's'} imported`, {
                undo: async () => {
                  for (const g of created) await api(`/equity/grants/${g.id}`, { method: 'DELETE' });
                  reload();
                },
              });
            }} />
        )}
        {form && form !== 'import' && !form.grant && (
          <GrantForm key={form.prefill?.security || 'new'} prefill={form.prefill} cadences={data.cadences} stocks={stocks}
            onCancel={() => setForm(null)}
            onSaved={(g) => { setForm(null); reload(); toast(`${g.label} added`); }} />
        )}

        {!data.grants.length
          ? <Empty>No grants entered. {data.inferred.length ? 'Upcoming vests above are inferred until you add one.' : 'Add one to see when its shares vest.'}</Empty>
          : data.grants.map((g) => (
            form?.grant?.id === g.id
              ? <GrantForm key={g.id} grant={form.grant} cadences={data.cadences} stocks={stocks}
                  onCancel={() => setForm(null)}
                  onSaved={(s) => { setForm(null); reload(); toast(`${s.label} saved`); }} />
              : <GrantRow key={g.id} g={g} busy={busy} onEdit={() => setForm({ grant: g })} onDelete={() => remove(g)} />
          ))}
      </div>

      {data.notes.length > 0 && (
        <div className="card">
          <CardLabel>Worth knowing</CardLabel>
          <ul className="eq-notes">
            {data.notes.map((n) => <li key={n.text}><Mine text={n.text} mine={n.mine} /></li>)}
          </ul>
        </div>
      )}
    </>
  );
}
