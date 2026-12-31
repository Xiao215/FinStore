import React, { useEffect, useMemo, useState } from 'react';
import {
  ResponsiveContainer, LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ReferenceLine,
} from 'recharts';
import { api, fmtMoney, fmtMoneyExact, fmtCompact } from './api.js';
import { usePalette, ChartLegend } from './charts.jsx';
import { MoneyInput, Stat, ErrorState, Loading, Empty, Chip, Info } from './ui.jsx';
import { typeIcon } from './icons.jsx';

// The shortest way out, and what standing still costs.
//
// Every other page here answers "where do I stand". This one answers "what
// happens next, and what would happen instead" — which is the only question a
// balance can't answer on its own. The whole thing runs on one number per debt
// that no bank feed reliably carries, so the page has to be usable while that
// number is still missing, and has to ask for it without nagging.

const MONTH_LABEL = (ym) => (ym
  ? new Date(`${ym}-15T12:00:00`).toLocaleString('en-US', { month: 'long', year: 'numeric' })
  : null);

const duration = (m) => {
  if (m == null) return 'never, at this rate';
  if (m < 1) return 'this month';
  const y = Math.floor(m / 12);
  const r = m % 12;
  if (!y) return `${m} month${m === 1 ? '' : 's'}`;
  if (!r) return `${y} year${y === 1 ? '' : 's'}`;
  return `${y}y ${r}m`;
};

/* ------------------------------ the terms ------------------------------- */

const fmtDay = (d) => (d ? new Date(`${d}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : '');

// Where a figure came from, under its box. The bank's figures arrive with the
// sync (liabilities); a typed one wins over the bank's until it is cleared.
function Source({ source, bankHas, onRevert, revertLabel }) {
  if (!source) return <span className="hint dr-src">&nbsp;</span>;
  return (
    <span className="hint dr-src" style={{ fontSize: 11 }}>
      {source === 'plaid' ? 'from your bank' : source === 'estimate' ? 'estimate' : 'you entered'}
      {source === 'user' && bankHas && (
        <> · <button className="link-btn" style={{ fontSize: 11 }} onClick={onRevert}>use the bank’s {revertLabel}</button></>
      )}
    </span>
  );
}

// One row per debt. The rate, the minimum and the due date come from the bank
// where it shares them, and can be typed over (or typed in, for a bank that
// doesn't and anything added by hand). Clearing a typed figure goes back to
// the bank's.
function DebtRow({ a, cleared, leftOut, currency, onSaved }) {
  const [err, setErr] = useState(null);
  const Ico = typeIcon(a.type, a.subtype, a.manual_kind);
  const bank = a.bank?.available ? a.bank : null;

  const save = async (patch) => {
    setErr(null);
    try { await api(`/debt/${a.id}/terms`, { method: 'PATCH', body: patch }); onSaved(); }
    catch (e) { setErr(e.message); }
  };

  const facts = [
    a.institution,
    a.utilisation != null ? `${a.utilisation}% of limit` : null,
    a.bank?.available === false ? 'this bank doesn’t share rates' : null,
    bank?.payoffDate ? `paid off by ${MONTH_LABEL(bank.payoffDate.slice(0, 7))}` : null,
    bank?.maturityDate ? `matures ${MONTH_LABEL(bank.maturityDate.slice(0, 7))}` : null,
  ].filter(Boolean);
  const otherAprs = bank?.aprs
    ? [['cash', bank.aprs.cash], ['balance transfer', bank.aprs.balanceTransfer], ['promotional', bank.aprs.special]]
      .filter(([, v]) => v != null).map(([k, v]) => `${k} ${v}%`)
    : [];

  return (
    <div className="debt-row">
      <span className="dr-ico"><Ico size={16} /></span>
      <span className="dr-name">
        {a.name}
        {bank?.overdue && <> <Chip tone="down">overdue</Chip></>}
        <span className="sub">{facts.join(' · ')}</span>
        {otherAprs.length > 0 && <span className="sub">Also {otherAprs.join(', ')}</span>}
      </span>

      <span className="dr-field">
        <span className="dr-cap">Rate</span>
        <span className={`pct-input${a.apr == null ? ' wanting' : ''}`}>
          <input type="text" inputMode="decimal" defaultValue={a.apr ?? ''} placeholder="—" key={`${a.apr}|${a.aprSource}`}
            aria-label={`Interest rate on ${a.name}`}
            onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') { e.currentTarget.value = a.apr ?? ''; e.currentTarget.blur(); } }}
            onBlur={(e) => { const v = e.target.value.trim(); if (v !== String(a.apr ?? '')) save({ apr: v === '' ? null : v }); }} />
          <span className="pct-sym">%</span>
        </span>
        <Source source={a.aprSource} bankHas={bank?.apr != null} revertLabel={`${bank?.apr}%`}
          onRevert={() => save({ apr: null })} />
      </span>

      <span className="dr-field">
        <span className="dr-cap">Minimum</span>
        <MoneyInput value={a.minimum_payment ?? ''} currency={currency} width={104}
          placeholder={a.minimumEstimated ? String(Math.round(a.minimum)) : '—'}
          onCommit={(n) => save({ minimum_payment: n })} />
        <Source source={a.minimumSource} bankHas={bank?.minimum != null}
          revertLabel={<span className="money">{fmtMoneyExact(bank?.minimum ?? 0, currency)}</span>}
          onRevert={() => save({ minimum_payment: null })} />
      </span>

      <span className="dr-field">
        <span className="dr-cap">Next due</span>
        <span className="pct-input" style={{ width: 132 }}>
          <input type="date" defaultValue={a.nextDueDate ?? ''} key={`${a.nextDueDate}|${a.nextDueSource}`}
            aria-label={`Next payment due on ${a.name}`}
            onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
            onBlur={(e) => { const v = e.target.value; if (v !== (a.nextDueDate ?? '')) save({ next_due_date: v || null }); }} />
        </span>
        <Source source={a.nextDueSource} bankHas={bank?.dueDate != null} revertLabel={fmtDay(bank?.dueDate)}
          onRevert={() => save({ next_due_date: null })} />
      </span>

      <span className="dr-amt">
        <span className="money">{fmtMoney(a.balance, currency, 0)}</span>
        <span className="sub">
          {a.monthlyInterest != null
            ? <><span className="money">{fmtMoneyExact(a.monthlyInterest, currency)}</span> a month in interest</>
            : 'interest unknown'}
          {cleared ? ` · clear by ${MONTH_LABEL(cleared)}` : ''}
          {leftOut ? ' · not in the payoff dates' : ''}
        </span>
        {bank?.lastStatement && (
          <span className="sub">
            Statement <span className="money">{fmtMoneyExact(bank.lastStatement.balance, currency)}</span>
            {bank.lastStatement.date ? ` on ${fmtDay(bank.lastStatement.date)}` : ''}
          </span>
        )}
      </span>
      {err && <span className="dr-err hint">{err}</span>}
    </div>
  );
}

/* ------------------------------- outcomes -------------------------------- */

function Outcome({ title, run, currency, note, tone }) {
  if (!run) return null;
  return (
    <div className={`outcome${tone ? ` ${tone}` : ''}`}>
      <div className="oc-title">{title}</div>
      <div className="oc-when">{run.never ? 'Never' : MONTH_LABEL(run.freeOn)}</div>
      <div className="oc-sub">{duration(run.months)}</div>
      <div className="oc-int">
        {/* No total, rather than the interest run up by the time the projection
            gave up: a run that never clears has no finishing figure to quote. */}
        {run.totalInterest == null
          ? 'no total — it never clears'
          : <><span className="money">{fmtMoney(run.totalInterest, currency, 0)}</span> <span>in interest</span></>}
      </div>
      {note && <div className="oc-note">{note}</div>}
    </div>
  );
}

function PayoffChart({ runs, currency, height = 220 }) {
  const pal = usePalette();
  const rows = useMemo(() => {
    const len = Math.max(...['minimums', 'avalanche', 'snowball'].map((k) => runs[k]?.timeline?.length || 0));
    // Everything is drawn to the length of the longest run, with the shorter ones
    // ending at zero rather than being cut off — a line that stops mid-chart looks
    // like missing data, when what happened is that the debt was gone.
    return Array.from({ length: Math.min(len, 12 * 30) }, (_, i) => ({
      month: i + 1,
      minimums: runs.minimums?.timeline?.[i]?.balance ?? (runs.minimums?.months && i >= runs.minimums.months ? 0 : null),
      avalanche: runs.avalanche?.timeline?.[i]?.balance ?? (runs.avalanche?.months && i >= runs.avalanche.months ? 0 : null),
      snowball: runs.snowball?.timeline?.[i]?.balance ?? (runs.snowball?.months && i >= runs.snowball.months ? 0 : null),
    }));
  }, [runs]);
  if (rows.length < 2) return null;

  const years = Math.ceil(rows.length / 12);
  const yearStep = years > 15 ? 5 : years > 8 ? 2 : 1;
  const tick = (m) => (m % (12 * yearStep) === 0 ? `${m / 12}y` : '');
  return (
    <>
      <ResponsiveContainer width="100%" height={height}>
        <LineChart data={rows} margin={{ top: 8, right: 12, bottom: 0, left: 0 }}>
          <CartesianGrid stroke={pal.grid} vertical={false} />
          <XAxis dataKey="month" tick={{ fill: pal.muted, fontSize: 11 }} axisLine={{ stroke: pal.baseline }}
            tickLine={false} tickFormatter={tick} interval={0} minTickGap={16} />
          <YAxis tick={{ fill: pal.muted, fontSize: 11 }} axisLine={false} tickLine={false}
            width={54} tickFormatter={(v) => fmtCompact(v, currency)} />
          <ReferenceLine y={0} stroke={pal.baseline} />
          <Tooltip
            content={({ active, payload, label }) => (active && payload?.length ? (
              <div className="tooltip-card">
                <div className="tt-label">{duration(label)} from now</div>
                {payload.filter((p) => p.value != null).map((p) => (
                  <div className="tt-row" key={p.dataKey}>
                    <span className="swatch" style={{ width: 8, height: 8, borderRadius: 2, background: p.stroke, display: 'inline-block' }} />
                    <span>{p.name}</span>
                    <span className="tt-val">{fmtMoney(p.value, currency, 0)}</span>
                  </div>
                ))}
              </div>
            ) : null)}
          />
          <Line type="monotone" dataKey="minimums" name="Minimums only" stroke={pal.dim} strokeWidth={1.6} dot={false} strokeDasharray="4 3" connectNulls={false} />
          <Line type="monotone" dataKey="snowball" name="Smallest first" stroke={pal.s2} strokeWidth={1.8} dot={false} connectNulls={false} />
          <Line type="monotone" dataKey="avalanche" name="Highest rate first" stroke={pal.s1} strokeWidth={2.2} dot={false} connectNulls={false} />
        </LineChart>
      </ResponsiveContainer>
      <ChartLegend items={[
        { label: 'Highest rate first', color: pal.s1, line: true },
        { label: 'Smallest first', color: pal.s2, line: true },
        { label: 'Minimums only', color: pal.dim, line: true },
      ]} />
    </>
  );
}

/* --------------------------------- page ---------------------------------- */

export default function Debt({ currency, multi = false, refreshKey }) {
  const [plan, setPlan] = useState(null);
  const [extra, setExtra] = useState(null);
  const [strategy, setStrategy] = useState('avalanche');
  const [error, setError] = useState(null);

  // `extra` starts as null meaning "nobody has chosen yet", which is different
  // from zero. The first response carries a suggestion drawn from the last six
  // months' surplus; adopting it means asking again with it applied, because a
  // number in the box that the outcomes below were not computed from is worse
  // than no suggestion at all.
  //
  // Only the latest request may land: typing a new extra while the last one is
  // in flight used to let the older answer arrive second, leaving outcomes on
  // screen computed for a number that was no longer in the box.
  const seq = React.useRef(0);
  const load = (amount) => {
    const n = ++seq.current;
    setError(null);
    return api(`/debt?currency=${currency}${amount != null ? `&extra=${amount}` : ''}`)
      .then((p) => {
        if (n !== seq.current) return null;
        if (amount == null && p.suggestedExtra) { setExtra(p.suggestedExtra.amount); return load(p.suggestedExtra.amount); }
        if (amount == null) setExtra(0);
        setPlan(p);
        return p;
      })
      .catch((e) => { if (n === seq.current) setError(e); });
  };

  useEffect(() => { setPlan(null); load(null); /* eslint-disable-next-line */ }, [currency, refreshKey]);

  if (error && !plan) return <div className="card"><ErrorState what="The payoff plan" error={error} onRetry={() => { setError(null); load(extra); }} /></div>;
  if (!plan) return <Loading what="the payoff plan" />;

  if (plan.reason === 'clear') {
    return (
      <div className="card">
        <h3>Debt</h3>
        <Empty>Nothing owed{multi ? ` in ${currency}` : ''}. A loan FinStore can’t link can be added under Accounts → “Added by you”.</Empty>
      </div>
    );
  }

  const applyExtra = (n) => { const v = Math.max(0, n || 0); setExtra(v); load(v); };
  const chosen = plan.runs?.[strategy];
  // What it costs and what it costs on average can only be worked out over the
  // debts that carry a rate. Sitting beside a total that covers every debt, they
  // read as covering the same money unless they name the part they do cover.
  const ratedPart = plan.missingRate.length
    ? ` on the ${fmtMoney(plan.totalRated, currency, 0)} with a rate`
    : '';
  const clearedBy = new Map((chosen?.accounts || []).map((a) => [a.id, a.clearedOn]));

  return (
    <>
      {error && (
        <div className="card">
          <ErrorState what="Updating the payoff plan" error={error} onRetry={() => { setError(null); load(extra); }} />
        </div>
      )}
      <div className="grid3 stat-cards" style={{ marginBottom: 18 }}>
        <div className="card"><Stat label={multi ? `Owed in ${currency}` : 'Owed'} value={fmtMoneyExact(plan.total, currency)}
          sub={`${plan.accounts.filter((a) => a.balance > 0).length} balance${plan.accounts.filter((a) => a.balance > 0).length === 1 ? '' : 's'}`} /></div>
        <div className="card"><Stat label="Costing you"
          value={plan.monthlyInterest != null ? `${fmtMoneyExact(plan.monthlyInterest, currency)}/mo` : '—'}
          sub={plan.dailyInterest != null
            ? `${fmtMoneyExact(plan.dailyInterest, currency)} a day${ratedPart || ', before you spend anything'}`
            : 'add a rate below to see this'} /></div>
        <div className="card"><Stat label="Average rate" value={plan.avgRate != null ? `${plan.avgRate}%` : '—'}
          sub={plan.avgRate != null ? `weighted by balance${ratedPart}` : 'no rates entered yet'} /></div>
      </div>

      {!!plan.missingRate.length && (
        <div className="card wanting-card">
          <h3>{plan.missingRate.length === plan.accounts.filter((a) => a.balance > 0).length
            ? 'FinStore needs one number per debt'
            : `${plan.missingRate.length} ${plan.missingRate.length === 1 ? 'debt has' : 'debts have'} no rate yet`}</h3>
          <p className="card-lede" style={{ marginBottom: 0 }}>
            Some banks send their rates with each sync, and those fill in by themselves. These don’t, and
            nothing added by hand ever does. The rate is on your statement, usually near the bottom. Type
            it into the row below and everything on this page starts working:{' '}
            {plan.missingRate.map((m) => m.name).join(', ')}.
          </p>
        </div>
      )}

      <div className="card">
        <h3>
          What you owe, and on what terms
          <Info label="Where these figures come from">
            A rate, minimum or due date marked “from your bank” arrived with the last sync. One you type
            wins over the bank’s and stays through every sync; “use the bank’s” puts the bank’s back.
            {plan.sources?.apr?.plaid ? ` ${plan.sources.apr.plaid} of the rates here came from your bank.` : ''}
          </Info>
        </h3>
        {plan.accounts.filter((a) => a.balance > 0).map((a) => (
          <DebtRow key={a.id} a={a} currency={currency} cleared={clearedBy.get(a.id)}
            leftOut={plan.available && plan.leftOut?.some((x) => x.id === a.id)} onSaved={() => load(extra)} />
        ))}
        <p className="hint" style={{ marginTop: 10 }}>
          {plan.minimumsEstimated
            ? `A minimum shown in grey is an estimate — 2% of the balance or ${fmtMoney(25, currency, 0)}, whichever is larger, which is the shape most issuers use. Type the real one over it.`
            : 'Rates, minimums and due dates are stored with everything else, on the server only.'}
        </p>
      </div>

      {plan.available && (
        <>
          <div className="card">
            <div className="row spread" style={{ flexWrap: 'wrap', gap: 12, marginBottom: 4 }}>
              <h3 style={{ margin: 0 }}>If you put a little extra towards it</h3>
              <div className="row" style={{ gap: 10 }}>
                <span className="hint">Extra each month</span>
                <MoneyInput value={extra ?? 0} currency={currency} width={116} onCommit={applyExtra} />
              </div>
            </div>
            <p className="card-lede">
              On top of <span className="money">{fmtMoney(plan.minimumsTotal, currency, 0)}</span> of minimums. Whenever a debt clears, its
              payment joins the next one in line rather than quietly disappearing into ordinary spending —
              that rolling is most of what makes a plan beat a habit.
              {/* The observed surplus comes from the server beside the suggestion.
                  Reconstructing it by doubling the suggestion back reported a
                  rounded, floored figure as if it were a thing the months showed. */}
              {plan.suggestedExtra && extra !== plan.suggestedExtra.amount && (
                <> Your recent months left about <span className="money">{fmtMoney(plan.suggestedExtra.observed, currency, 0)}</span> spare
                  {plan.suggestedExtra.debtPayments
                    ? <> after the <span className="money">{fmtMoney(plan.suggestedExtra.debtPayments, currency, 0)}</span> a month you already pay down</>
                    : ''}, so{' '}
                  <button className="link-btn money" onClick={() => applyExtra(plan.suggestedExtra.amount)}>
                    {fmtMoney(plan.suggestedExtra.amount, currency, 0)}
                  </button>{' '}— about half of it — is a figure you could hold to on a bad month.
                </>
              )}
            </p>

            <div className="outcome-row">
              <Outcome title="Minimums only" run={plan.runs.minimums} currency={currency}
                note="Each minimum, nothing more, and the freed-up money spent elsewhere." />
              <Outcome title="Highest rate first" run={plan.runs.avalanche} currency={currency} tone="best"
                note="The cheapest order there is — every spare dollar attacks the most expensive debt." />
              <Outcome title="Smallest first" run={plan.runs.snowball} currency={currency}
                note="Clears a whole debt sooner. Costs more, and for some people is the one they finish." />
            </div>

            {/* A debt the projection can't run is named, not silently left out
                of a date that reads as "debt-free". */}
            {plan.leftOut?.length > 0 && (
              <p className="hint" style={{ marginTop: 10 }}>
                These dates cover <span className="money">{fmtMoney(plan.totalPlanned, currency, 0)}</span> of the{' '}
                <span className="money">{fmtMoney(plan.total, currency, 0)}</span> you owe. Not included:{' '}
                <span className="money">{plan.leftOut.map((a) => `${a.name} (${fmtMoney(a.balance, currency, 0)}, ${a.reason === 'no-rate' ? 'no interest rate yet' : 'no monthly payment yet'})`).join(', ')}</span>.
                Add the missing figure above to bring it in.
              </p>
            )}

            {/* When the baseline never finishes there is no total to subtract
                from, so there is no saving to quote — and the comparison is
                worth more than usual rather than less, because the difference
                is between a plan that gets there and one that doesn't. */}
            {!plan.extraSaves && plan.runs.minimums?.never && plan.runs.avalanche && !plan.runs.avalanche.never && (
              <p className="debt-punch">
                Paying minimums never clears this. Following this plan clears it in{' '}
                <b>{duration(plan.runs.avalanche.months)}</b>, by {MONTH_LABEL(plan.runs.avalanche.freeOn)},
                for <span className="money">{fmtMoney(plan.runs.avalanche.totalInterest, currency, 0)}</span> in interest.
              </p>
            )}

            {plan.extraSaves?.interest > 1 && (
              <p className="debt-punch">
                Following this plan instead of paying minimums saves{' '}
                <b className="money">{fmtMoney(plan.extraSaves.interest, currency, 0)}</b> in interest
                {plan.extraSaves.months ? <> and gets you out <b>{duration(plan.extraSaves.months)}</b> sooner</> : null}.
                {plan.orderCosts?.interest > 1 && (
                  <> Paying smallest-first instead of highest-rate-first costs{' '}
                    <span className="money">{fmtMoney(plan.orderCosts.interest, currency, 0)}</span> more
                    {plan.orderCosts.months ? ` and ${duration(plan.orderCosts.months)} longer` : ''} — worth it only if
                    it’s the version you’ll actually keep to.</>
                )}
              </p>
            )}
          </div>

          <div className="card">
            <div className="row spread" style={{ flexWrap: 'wrap', gap: 12 }}>
              <h3 style={{ margin: 0 }}>The balance, month by month</h3>
              <div className="seg">
                <button className={strategy === 'avalanche' ? 'active' : ''} onClick={() => setStrategy('avalanche')}>Highest rate first</button>
                <button className={strategy === 'snowball' ? 'active' : ''} onClick={() => setStrategy('snowball')}>Smallest first</button>
              </div>
            </div>
            <PayoffChart runs={plan.runs} currency={currency} />
            {chosen && !chosen.never && (
              <div className="clear-order">
                {chosen.accounts.filter((a) => a.clearedOn).sort((a, b) => (a.clearedOn < b.clearedOn ? -1 : 1)).map((a, i) => (
                  <div className="co-row" key={a.id}>
                    <span className="co-n">{i + 1}</span>
                    <span className="co-name">{a.name}</span>
                    <span className="co-when">gone by {MONTH_LABEL(a.clearedOn)}</span>
                    <span className="co-int"><span className="money">{fmtMoney(a.interest, currency, 0)}</span> interest along the way</span>
                  </div>
                ))}
              </div>
            )}
            <p className="hint" style={{ marginTop: 10 }}>
              Monthly compounding, payments landing at the end of the month, no fees and no promotional
              rate expiring. Lenders differ on every one of those, so read this as accurate to the month
              rather than to the dollar.
            </p>
          </div>
        </>
      )}

      {!plan.available && plan.reason === 'no-minimum' && (
        <div className="card">
          <h3>One more number</h3>
          <p className="card-lede" style={{ marginBottom: 0 }}>
            A loan needs its monthly payment before anything can be projected — FinStore won’t guess at
            one, because a payoff date built on an invented payment is worse than no date at all. Add it
            to {plan.missingMin.map((m) => m.name).join(', ')} above.
          </p>
        </div>
      )}
    </>
  );
}
