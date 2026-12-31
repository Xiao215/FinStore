import React, { useEffect, useRef, useState } from 'react';
import { api, fmtMoney } from './api.js';
import { ForecastChart } from './charts.jsx';
import { Chip, Stat, MoneyInput, Empty, Info, fmtDate, fmtDateShort } from './ui.jsx';
import { useToast } from './toast.jsx';
import './bills.css';

// Where the chequing account is heading. Home shows the next fortnight of it;
// this is the full card, opened from there.

// The one cash-buffer setting safe to spend keeps back (server: settings
// 'cash_buffer'). Saving it refreshes the app, so safe to spend moves on Home's
// hero figure and in the findings as well as here.
function BufferSetting({ value, isDefault, currency, onSaved }) {
  const toast = useToast();
  const save = async (amount) => {
    if (amount != null && (!Number.isFinite(amount) || amount < 0)) return toast('The buffer must be zero or more.', { tone: 'bad' });
    try {
      await api('/forecast/buffer', { method: 'PUT', body: { amount } });
      onSaved();
    } catch (x) {
      toast(x.message, { tone: 'bad' });
    }
  };
  return (
    <span className="sts-buffer" title="Kept back from safe to spend at the low point before payday">
      keep spare
      <MoneyInput value={value} currency={currency} width={84} onCommit={save} placeholder="500" />
      {isDefault ? 'default' : <button className="link-btn" onClick={() => save(null)}>reset</button>}
    </span>
  );
}

function SafeToSpendStat({ f, onBufferSaved }) {
  const { currency } = f;
  const s = f.safeToSpend;
  const hidden = f.safeToSpendHidden;
  const buf = f.cashBuffer || { amount: s?.buffer ?? 500, isDefault: true };
  return (
    <div className="stat-cell">
      <div className="stat-label">Safe to spend</div>
      <div className="stat-value">{s ? fmtMoney(s.amount, currency) : '—'}</div>
      {s && (
        <div className="stat-delta">
          {s.shortfall > 0
            ? <span className="down">{fmtMoney(s.shortfall, currency)} short before {fmtDateShort(s.until)}</span>
            : `until pay on ${fmtDateShort(s.until)}`}
        </div>
      )}
      {!s && hidden && <div className="stat-delta sts-why">{hidden.reason}</div>}
      {!s && !hidden && <div className="stat-delta">before the next money in</div>}
      <BufferSetting value={buf.amount} isDefault={buf.isDefault} currency={currency} onSaved={onBufferSaved} />
    </div>
  );
}

export function Forecast({ f: given, onDataChanged }) {
  // The forecast as Home fetched it. A buffer change refreshes the whole app
  // (Home fetches again and hands a new one down); without that hook it is
  // re-read here, and only the answer to the latest request is kept: two quick
  // saves must not end on the first one's figure, nor a late answer replace a
  // forecast Home has since fetched.
  const [fresh, setFresh] = useState(null);
  const seq = useRef(0);
  useEffect(() => { seq.current += 1; setFresh(null); }, [given]);
  const f = fresh || given;
  const { currency } = f;
  const reload = () => {
    if (onDataChanged) return onDataChanged();
    const mine = ++seq.current;
    return api(`/forecast?days=${f.days}&currency=${currency}`)
      .then((r) => { if (seq.current === mine) setFresh(r); })
      .catch(() => {});
  };
  const s = f.safeToSpend;
  const upcoming = f.events.slice(0, 8);
  const dipsNegative = f.low.balance < 0;
  return (
    <div className="card">
      <div className="row spread" style={{ alignItems: 'baseline' }}>
        <h3 style={{ marginBottom: 0 }}>
          Cash, next {f.days} days
          <Info>
            Scheduled pay and bills come from charges that repeat on a rhythm. Everything else is a daily
            drift of {fmtMoney(Math.abs(f.drift.perDay), currency)}{f.drift.perDay >= 0 ? ' in' : ' out'} a day,
            the median of your last {f.drift.monthsUsed} month{f.drift.monthsUsed === 1 ? '' : 's'}
            {f.drift.excluded?.length > 0
              ? `, leaving out one-offs (${f.drift.excluded.map((o) => `${o.name} ${fmtMoney(o.amount, currency)}`).join(', ')})`
              : ''}.
            Money moved into investments leaves the cash: this is a cash projection, not net worth.
          </Info>
        </h3>
        <Chip tone="muted" title="How much history is behind this projection">
          {f.confidence === 'good' ? 'full picture' : 'early estimate'}
        </Chip>
      </div>

      <div className="grid3" style={{ marginTop: 12, gap: 12 }}>
        <Stat label="In the bank" value={fmtMoney(f.startBalance, currency)} sub={[
            f.streams.income ? `${f.streams.income} income stream${f.streams.income === 1 ? '' : 's'}` : null,
            `${f.streams.bills} scheduled bill${f.streams.bills === 1 ? '' : 's'}`,
          ].filter(Boolean).join(' · ') + ' tracked'} />
        <Stat label={dipsNegative ? 'Runs out around' : 'Lowest point'}
          tone={dipsNegative ? 'down' : undefined}
          value={fmtMoney(f.low.balance, currency)} sub={fmtDate(f.low.date)} />
        <SafeToSpendStat f={f} onBufferSaved={reload} />
      </div>
      {s && (
        <p className="hint sts-breakdown">
          <span className="money">{fmtMoney(s.cash, currency)}</span> available in {s.accounts.length === 1 ? s.accounts[0].name : `${s.accounts.length} spending accounts`}
          {s.billsDue > 0 && <> − <span className="money">{fmtMoney(s.billsDue, currency)}</span> of bills</>}
          {s.cardsDue > 0 && <> − <span className="money">{fmtMoney(s.cardsDue, currency)}</span> on {s.cards.filter((c) => c.counted).length === 1 ? 'the card' : 'cards'} due</>}
          {' '}− <span className="money">{fmtMoney(s.buffer, currency)}</span> spare, until {s.nextIncome.merchant} on {fmtDateShort(s.until)}.
          {s.cards.some((c) => c.counted && !c.dueDate) && ' A card with no payment date FinStore can see is counted as due.'}
          {s.cards.some((c) => !c.counted) && ` ${s.cards.filter((c) => !c.counted).map((c) => c.name).join(', ')} is paid after payday, so not counted.`}
        </p>
      )}

      <ForecastChart series={f.series} currency={currency} asOf={f.asOf} height={230} />

      <div className="mini-head" style={{ marginTop: 14 }}>Scheduled</div>
      {upcoming.length ? upcoming.map((e, i) => (
        <div className="acct-row compact" key={`${e.date}-${e.merchant}-${i}`}>
          <span className="row" style={{ gap: 8, minWidth: 0 }}>
            <span className="date-pill">{fmtDateShort(e.date)}</span>
            <span className="name ellipsis" title={e.merchant}>{e.merchant}</span>
            {e.variable && <span className="sub" style={{ marginLeft: 0 }}>≈</span>}
          </span>
          <span className={`amt${e.direction === 'out' ? ' debt' : ''}`}>
            {e.direction === 'in' ? '+' : '−'}{fmtMoney(e.amount, currency)}
          </span>
        </div>
      )) : <Empty>No repeating bills found yet. A few months of history and they appear here.</Empty>}
    </div>
  );
}

