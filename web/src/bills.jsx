import React, { useEffect, useState } from 'react';
import { api, fmtMoney, catLabel, today as serverToday, addDays, parseAmount } from './api.js';
import { Chip, Field, fmtDateShort, Loading, Empty, ErrorState, Info, useMoneyTitle } from './ui.jsx';
import Select from './select.jsx';
import { useToast } from './toast.jsx';
import { IconRepeat } from './icons.jsx';
import './bills.css';
import './spending.css';

// Repeating charges, with the person's say over them.
//
// The detector (server/recurring.js) guesses which charges repeat. A guess
// about money people plan around has to be correctable, once: "repeats" keeps
// a stream even when a skipped charge would make the detector drop it,
// "doesn't" takes it off the schedule and the forecast for good, and a bill the
// ledger can't show (paid by cheque, starting next month) can be added by hand.
// Rulings are stored server-side by what the stream is, so they survive syncs.

const VIEWS = [
  { key: 'spend', label: 'Bills & subscriptions' },
  { key: 'cash', label: 'Pay & payments' },
];

function AddBill({ currency, cadences, onAdded, onCancel }) {
  const [name, setName] = useState('');
  const [amount, setAmount] = useState('');
  const [cadence, setCadence] = useState('monthly');
  const [nextDate, setNextDate] = useState(addDays(serverToday(), 1));
  const [direction, setDirection] = useState('out');
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    // "12abc" is a typo, not $12 (api.js parseAmount).
    const n = parseAmount(amount);
    if (!name.trim()) return setErr('Give it a name.');
    if (!Number.isFinite(n) || n < 0.01) return setErr('The amount must be a number of at least 0.01, like 12.50.');
    setBusy(true); setErr(null);
    try {
      const r = await api('/bills', { method: 'POST', body: { name: name.trim(), amount: n, cadence, nextDate, direction, currency } });
      onAdded(name.trim(), r.warning || null);
    } catch (x) {
      setErr(x.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="bill-form" onSubmit={submit}>
      <div className="form-grid">
        <Field label="Name"><input type="text" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} placeholder="Daycare" /></Field>
        <Field label={`Amount (${currency})`}><input type="text" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" /></Field>
        <Field label="Repeats">
          <Select value={cadence} onChange={setCadence} options={(cadences || []).map((c) => ({ value: c.key, label: c.label }))} />
        </Field>
        <Field label="Next due"><input type="date" value={nextDate} onChange={(e) => setNextDate(e.target.value)} /></Field>
        <Field label="Money">
          <div className="seg">
            <button type="button" className={direction === 'out' ? 'active' : ''} onClick={() => setDirection('out')}>Going out</button>
            <button type="button" className={direction === 'in' ? 'active' : ''} onClick={() => setDirection('in')}>Coming in</button>
          </div>
        </Field>
      </div>
      {err && <div className="bill-err" role="alert">{err}</div>}
      <div className="row bill-form-actions">
        <button type="submit" className="btn small" disabled={busy}>Add bill</button>
        <button type="button" className="link-btn" onClick={onCancel}>Cancel</button>
        <Info>Paid from chequing, it joins the cash forecast. Add only what FinStore can't see repeating already.</Info>
      </div>
    </form>
  );
}

// What the cash view's "going out on a schedule" total is about: bills.
// Moving money to savings and paying off a card are on the schedule too, but
// they are not spending — the card's purchases are already counted where they
// were made — so they are totalled on their own line.
const MOVES = new Set(['transfer', 'card_payment', 'investment']);

export function Bills({ currency, refreshKey, onDataChanged }) {
  const tip = useMoneyTitle();
  const [view, setView] = useState('spend');
  const [filter, setFilter] = useState('active');
  const [streams, setStreams] = useState(null);
  const [cadences, setCadences] = useState(null);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(null);
  const [failed, setFailed] = useState(false);
  const [version, setVersion] = useState(0);
  const toast = useToast();

  useEffect(() => {
    let live = true;
    api(`/recurring?scope=${view}&all=1`)
      .then((s) => { if (live) { setStreams(s); setFailed(false); } })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [view, refreshKey, version]);
  useEffect(() => { api('/bills').then((b) => setCadences(b.cadences)).catch(() => {}); }, []);

  // A ruling or a new bill moves safe to spend and the findings on other pages:
  // the app-wide refresh fetches everything again (this list included).
  const reload = () => (onDataChanged ? onDataChanged() : setVersion((v) => v + 1));
  const decide = async (s, repeats) => {
    setBusy(s.key);
    try {
      const { bill } = await api('/recurring/decision', { method: 'POST', body: { key: s.key, scope: view, repeats } });
      reload();
      toast(repeats ? `${s.merchant} will stay on the schedule` : `${s.merchant} is off the schedule`, {
        undo: async () => { await api(`/bills/${bill.id}`, { method: 'DELETE' }); reload(); },
      });
    } catch (x) {
      toast(x.message, { tone: 'bad' });
    } finally {
      setBusy(null);
    }
  };
  const undo = async (s, message) => {
    setBusy(s.key);
    try {
      await api(`/bills/${s.billId}`, { method: 'DELETE' });
      reload();
      toast(message);
    } catch (x) {
      toast(x.message, { tone: 'bad' });
    } finally {
      setBusy(null);
    }
  };

  const mine = (streams || []).filter((s) => s.currency === currency);
  const lists = {
    active: mine.filter((s) => !s.rejected && s.status === 'active'),
    ended: mine.filter((s) => !s.rejected && s.status === 'ended'),
    rejected: mine.filter((s) => s.rejected),
  };
  const activeFilter = filter !== 'active' && !lists[filter].length ? 'active' : filter;
  const shown = lists[activeFilter];
  // A detected stream the person also added by hand (coveredBy) is one bill:
  // the hand-added one is counted, as in the forecast.
  const outs = lists.active.filter((s) => s.direction === 'out' && !s.coveredBy);
  const moves = view === 'cash' ? outs.filter((s) => MOVES.has(s.kind)) : [];
  const outMonthly = outs.filter((s) => !moves.includes(s)).reduce((t, s) => t + s.monthly, 0);
  const movesMonthly = moves.reduce((t, s) => t + s.monthly, 0);

  return (
    <div className="card">
      <div className="row spread bills-head">
        <h3 style={{ marginBottom: 0 }}>
          <IconRepeat size={13} style={{ verticalAlign: '-2px', marginRight: 6, opacity: 0.7 }} />
          Recurring
        </h3>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <div className="seg">
            {VIEWS.map((v) => (
              <button key={v.key} className={view === v.key ? 'active' : ''} onClick={() => setView(v.key)}>{v.label}</button>
            ))}
          </div>
          <button className="btn small" onClick={() => setAdding((a) => !a)}>{adding ? 'Close' : 'Add a bill'}</button>
        </div>
      </div>

      {adding && (
        <AddBill currency={currency} cadences={cadences}
          onCancel={() => setAdding(false)}
          onAdded={(name, warning) => {
            setAdding(false); reload();
            toast(warning || `${name} added to the schedule`, warning ? { tone: 'bad', ms: 9000 } : undefined);
          }} />
      )}

      <div className="row spread bills-sub">
        <p className="hint" style={{ margin: 0 }}>
          {lists.active.length
            ? <>
                <span className="money">{fmtMoney(outMonthly, currency, 0)}</span> a month (<span className="money">{fmtMoney(outMonthly * 12, currency, 0)}</span> a year) going out on a schedule
                {moves.length > 0 && <>, plus <span className="money">{fmtMoney(movesMonthly, currency, 0)}</span> a month moved to savings or paid onto cards</>}.
              </>
            : 'Nothing repeating found yet.'}
          {' '}Wrong? Say so once and it stays said.
        </p>
        <div className="seg">
          <button className={activeFilter === 'active' ? 'active' : ''} onClick={() => setFilter('active')}>Active {lists.active.length}</button>
          <button className={activeFilter === 'ended' ? 'active' : ''} onClick={() => setFilter('ended')} disabled={!lists.ended.length}
            title="Stopped charging on schedule: usually cancelled, sometimes a card expired and something lapsed">Stopped {lists.ended.length}</button>
          <button className={activeFilter === 'rejected' ? 'active' : ''} onClick={() => setFilter('rejected')} disabled={!lists.rejected.length}>Not repeating {lists.rejected.length}</button>
        </div>
      </div>

      {failed && <ErrorState what="Recurring charges" onRetry={() => setVersion((v) => v + 1)} />}
      {!failed && !streams && <Loading />}
      {!failed && streams && !shown.length && (
        <Empty>
          {activeFilter === 'active'
            ? <>None found yet. <Info>A charge needs three appearances on a steady rhythm to count.</Info> You can add one by hand.</>
            : 'Nothing here.'}
        </Empty>
      )}
      {!failed && shown.length > 0 && (
        <table className="tx bills-table">
          <thead>
            <tr>
              <th>Name</th><th>Every</th><th className="num">Amount</th>
              <th className="num">Per month</th><th>{activeFilter === 'active' ? 'Next' : 'Last seen'}</th><th className="bills-act-col" />
            </tr>
          </thead>
          <tbody>
            {shown.map((s) => (
              <tr key={s.key} className={s.rejected ? 'bill-rejected' : ''}>
                <td>
                  <span className="ellipsis" title={s.merchant}>{s.merchant}</span>
                  {s.direction === 'in' && <span className="sub">{s.salary ? 'pay' : 'money in'}</span>}
                  {s.priceChange && s.priceChange.pct > 0 && !s.variable && (
                    <span className="chip up-chip" title={tip(`was ${fmtMoney(s.priceChange.from, s.currency)}`)}>+{Math.round(s.priceChange.pct)}%</span>
                  )}
                  {s.source === 'manual' && <span className="sub">added by you</span>}
                  {s.duplicateOf && (
                    <span className="sub bill-late" title={`FinStore also sees ${s.duplicateOf.merchant} repeating; it is counted once, on your dates`}>
                      also detected
                    </span>
                  )}
                  {view === 'cash' && MOVES.has(s.kind) && <span className="sub">{s.kind === 'card_payment' ? 'card payment' : 'transfer'}</span>}
                  {s.source === 'detected' && s.category && <span className="sub">{catLabel(s.category)}</span>}
                </td>
                <td>{s.cadenceLabel}</td>
                <td className="num">{s.variable ? '≈ ' : ''}{fmtMoney(s.amount, s.currency)}</td>
                <td className="num">{fmtMoney(s.monthly, s.currency)}</td>
                <td className="bills-when" data-label={activeFilter === 'active' ? 'next' : 'last seen'}>
                  {activeFilter === 'active'
                    ? <>{fmtDateShort(s.nextDate)}{s.late && <span className="sub bill-late"> late</span>}</>
                    : fmtDateShort(s.lastDate)}
                </td>
                <td className="bills-act">
                  {s.rejected && (
                    <button className="link-btn" disabled={busy === s.key} onClick={() => undo(s, `${s.merchant} is back with the detector`)}>Undo</button>
                  )}
                  {!s.rejected && s.source === 'manual' && (
                    <button className="link-btn" disabled={busy === s.key} onClick={() => undo(s, `${s.merchant} removed`)}>Remove</button>
                  )}
                  {!s.rejected && s.source === 'confirmed' && (
                    <span className="row bill-ruled">
                      <Chip tone="up" title="You said this repeats">repeats</Chip>
                      <button className="link-btn" disabled={busy === s.key} onClick={() => undo(s, `${s.merchant} is back with the detector`)}>Undo</button>
                    </span>
                  )}
                  {!s.rejected && s.source === 'detected' && (
                    <span className="row bill-ruled">
                      <button className="link-btn" disabled={busy === s.key} title="Keep this on the schedule, even if a charge is skipped" onClick={() => decide(s, true)}>Repeats</button>
                      <button className="link-btn" disabled={busy === s.key} title="Take this off the schedule and the forecast" onClick={() => decide(s, false)}>Doesn't</button>
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

// What is due in the next 30 days, soonest first: the bills half of "what's
// coming", on the page where the money goes.
const UPCOMING_DAYS = 30;
export function UpcomingBills({ currency, refreshKey }) {
  const [streams, setStreams] = useState(null);
  const [failed, setFailed] = useState(false);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let live = true;
    api('/recurring?scope=spend')
      .then((s) => { if (live) { setStreams(s); setFailed(false); } })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [refreshKey, version]);

  const until = addDays(serverToday(), UPCOMING_DAYS);
  const due = (streams || [])
    .filter((s) => s.currency === currency && s.direction === 'out' && !s.rejected && !s.coveredBy
      && s.status === 'active' && s.nextDate && s.nextDate <= until)
    .sort((a, b) => a.nextDate.localeCompare(b.nextDate));
  const total = due.reduce((t, s) => t + s.amount, 0);

  return (
    <div className="card">
      <div className="row spread" style={{ alignItems: 'baseline', gap: 8 }}>
        <h3 style={{ marginBottom: 0 }}>Upcoming</h3>
        {due.length > 0 && <span className="hint"><span className="money">{fmtMoney(total, currency)}</span> in the next {UPCOMING_DAYS} days</span>}
      </div>
      {failed && <ErrorState what="Upcoming bills" onRetry={() => setVersion((v) => v + 1)} />}
      {!failed && !streams && <Loading />}
      {!failed && streams && !due.length && <Empty>Nothing due in the next {UPCOMING_DAYS} days.</Empty>}
      {due.length > 0 && (
        <div style={{ marginTop: 8 }}>
          {due.map((s) => (
            <div className="acct-row compact" key={s.key}>
              <span className="row" style={{ gap: 10, minWidth: 0 }}>
                <span className="date-pill">{fmtDateShort(s.nextDate)}</span>
                <span className="name ellipsis" title={s.merchant}>{s.merchant}</span>
                {s.late && <span className="sub bill-late">late</span>}
              </span>
              <span className="amt">{s.variable ? '≈ ' : ''}{fmtMoney(s.amount, s.currency)}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
