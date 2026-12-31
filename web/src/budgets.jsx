import React, { useEffect, useRef, useState } from 'react';
import { api, fmtMoney, catLabel } from './api.js';
import { ProgressBar, Sparkbars, Chip, MoneyInput, ErrorState, useMoneyTitle } from './ui.jsx';
import { useToast } from './toast.jsx';
import { fmtChange, fmtRange } from './review.jsx';

// The category table: one row per category with what it spent, against the
// other period, against its budget, against what it usually is by now, and a
// year of months beside it. Sub-categories open under their parent; a budget
// is typed straight into its row.
//
// This replaces three tellings of the same split (a split bar, a flow diagram
// and a budget list). A budget is a property of a category, so it lives on the
// category's line, and every row without one is already the menu for adding one.

const CAP = 12;

function Chevron({ open }) {
  return (
    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
      style={{ transform: open ? 'rotate(90deg)' : undefined, transition: 'transform 0.12s ease' }}>
      <path d="M9 6l6 6-6 6" />
    </svg>
  );
}

const changeClass = (n) => (Math.round(n) === 0 ? '' : n > 0 ? 'delta-text down' : 'delta-text up');

function BudgetCell({ c, budget, status, monthMode, pace, currency, onSet }) {
  const tone = status?.status === 'over' ? 'bad' : status?.status === 'at-risk' ? 'warn' : 'brand';
  const tip = useMoneyTitle();
  return (
    <div className="ct-budget">
      <MoneyInput value={budget} currency={currency} width={90}
        placeholder={budget != null ? '' : (status?.suggested != null ? String(Math.round(status.suggested)) : '—')}
        onCommit={(v) => onSet(c.category, v, budget)} />
      {monthMode && budget != null && (
        <span className="ct-bar" title={status?.projected != null ? tip(`Heading for ${fmtMoney(status.projected, currency, 0)}`) : undefined}>
          <ProgressBar pct={budget > 0 ? (c.a / budget) * 100 : 0} mark={pace} tone={tone} height={5} />
        </span>
      )}
    </div>
  );
}

export default function CategoryTable({ data, currency, monthMode, budgetMonth, refreshKey, onOpen, focused = false }) {
  const [budgets, setBudgets] = useState(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(() => new Set());
  const [showAll, setShowAll] = useState(false);
  const toast = useToast();
  const tip = useMoneyTitle();
  const card = useRef(null);

  // Only the latest request may land: a slow answer for the month just left
  // (or a save made before switching) must not replace the month on screen.
  const seq = useRef(0);
  const load = () => {
    const n = ++seq.current;
    return api(`/budgets?currency=${currency}&month=${budgetMonth}`)
      .then((d) => { if (n === seq.current) { setBudgets(d); setFailed(false); } })
      .catch(() => { if (n === seq.current) setFailed(true); });
  };
  useEffect(() => { load(); }, [currency, budgetMonth, refreshKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // Arriving from "Open budgets" scrolls here rather than to the top of the page.
  useEffect(() => { if (focused && budgets) card.current?.scrollIntoView({ block: 'start', behavior: 'smooth' }); }, [focused, !!budgets]); // eslint-disable-line react-hooks/exhaustive-deps

  const set = async (category, amount, previous) => {
    if (amount === previous) return;
    const n = ++seq.current;
    try {
      const d = await api(`/budgets?month=${budgetMonth}`, { method: 'PUT', body: { category, currency, amount } });
      if (n === seq.current) setBudgets(d);
    } catch (e) {
      toast(e.message, { tone: 'bad' });
      return;
    }
    if (amount == null && previous != null) {
      toast(`${catLabel(category)} budget removed.`, {
        undo: async () => {
          const m = ++seq.current;
          const back = await api(`/budgets?month=${budgetMonth}`, { method: 'PUT', body: { category, currency, amount: previous } });
          if (m === seq.current) setBudgets(back);
        },
      });
    }
  };
  const applyAll = async () => {
    try {
      const r = await api('/budgets/apply-suggestions', { method: 'POST', body: { currency } });
      await load();
      toast(`${r.applied} budget${r.applied === 1 ? '' : 's'} set from your own months.`);
    } catch (e) {
      toast(e.message || 'Could not apply suggested budgets.');
    }
  };

  const status = new Map((budgets?.categories || []).map((c) => [c.category, c]));
  const budgetOf = (cat) => status.get(cat)?.budget ?? null;
  const zeros = data.trendMonths.map((month) => ({ month, total: 0 }));
  // Every category with spending in either period, then budgeted ones with none.
  const rows = [...data.categories];
  for (const s of budgets?.categories || []) {
    if (s.budget != null && !rows.some((r) => r.category === s.category)) {
      rows.push({ category: s.category, label: catLabel(s.category), a: 0, b: 0, change: 0, countA: 0, usual: data.usual ? 0 : null, trend: zeros, subs: [] });
    }
  }
  const shown = showAll ? rows : rows.slice(0, CAP);
  const pace = monthMode && budgets?.isCurrent ? (budgets.dayOfMonth / budgets.daysInMonth) * 100 : null;
  const budgeted = rows.filter((r) => budgetOf(r.category) != null);
  const totalBudget = budgeted.reduce((s, r) => s + budgetOf(r.category), 0);
  const budgetedSpent = budgeted.reduce((s, r) => s + r.a, 0);
  const totalA = rows.reduce((s, r) => s + r.a, 0);
  const totalB = rows.reduce((s, r) => s + r.b, 0);
  const vsLabel = fmtRange(data.b.from, data.b.to);
  // What an opened category spent outside its sub-categories, so the lines
  // under it add up to it. Null when the sub-categories cover it all.
  const rest = (c) => {
    const a = c.a - (c.subs || []).reduce((t, x) => t + x.a, 0);
    const b = c.b - (c.subs || []).reduce((t, x) => t + x.b, 0);
    return Math.abs(a) >= 0.005 || Math.abs(b) >= 0.005 ? { a, b } : null;
  };
  const toggle = (cat) => setOpen((prev) => {
    const next = new Set(prev);
    if (next.has(cat)) next.delete(cat); else next.add(cat);
    return next;
  });

  return (
    <div className="card" ref={card} id="budgets">
      <div className="row spread" style={{ alignItems: 'baseline', flexWrap: 'wrap', gap: 8 }}>
        <h3 style={{ marginBottom: 0 }}>Categories</h3>
        {monthMode && budgeted.length > 0 && (
          <span className="hint money">
            {budgetedSpent > totalBudget
              ? `${fmtMoney(budgetedSpent - totalBudget, currency, 0)} over across ${budgeted.length} budget${budgeted.length === 1 ? '' : 's'}`
              : `${fmtMoney(totalBudget - budgetedSpent, currency, 0)} left across ${budgeted.length} budget${budgeted.length === 1 ? '' : 's'}`}
          </span>
        )}
      </div>

      {failed && <ErrorState what="Budgets" onRetry={load} />}
      {!budgeted.length && budgets?.suggestions?.length > 0 && (
        <div className="callout" style={{ margin: '12px 0 8px' }}>
          <div><b>Budgets from your own months.</b> Type into any row to set one by hand.</div>
          <button className="btn primary" onClick={applyAll}>Use {budgets.suggestions.length} suggested budgets</button>
        </div>
      )}

      {rows.length === 0 ? (
        <div className="empty">No spending in {fmtRange(data.a.from, data.a.to)}.</div>
      ) : (
        <div className="ct-scroll">
          <p className="hint ct-phone-key">Spent so far, and the change against {vsLabel}.</p>
          <table className="tx ct-table">
            <thead>
              <tr>
                <th>Category</th>
                <th className="num">Spent</th>
                <th className="num" title={`Against ${vsLabel}`}>Change</th>
                <th>{monthMode ? 'Budget' : 'Monthly budget'}</th>
                <th className="num" title={data.usual ? `Median of the ${data.usual.months} months before, over the same days` : 'Shown for a period within one month'}>Usual</th>
                <th>Trend</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((c) => {
                const st = status.get(c.category);
                const isOpen = open.has(c.category);
                return (
                  <React.Fragment key={c.category}>
                    <tr>
                      <td>
                        <span className="ct-name">
                          {c.subs?.length ? (
                            <button className="icon-btn ct-toggle" aria-expanded={isOpen}
                              aria-label={`${isOpen ? 'Hide' : 'Show'} ${c.label} sub-categories`} onClick={() => toggle(c.category)}>
                              <Chevron open={isOpen} />
                            </button>
                          ) : <span className="ct-toggle-space" />}
                          <button className="link-name" title="Show the charges" onClick={() => onOpen(c.category, c.label)}>{c.label}</button>
                          {monthMode && st?.status === 'over' && <Chip tone="down">over</Chip>}
                          {monthMode && st?.status === 'at-risk' && <Chip tone="down" title="On pace to finish the month over budget">on pace to overrun</Chip>}
                        </span>
                      </td>
                      <td className="num ct-spent">{fmtMoney(c.a, currency, 0)}</td>
                      <td className="num" title={tip(`${fmtMoney(c.b, currency, 0)} in ${vsLabel}`)}>
                        <span className={changeClass(c.change)}>{fmtChange(c.change, currency)}</span>
                      </td>
                      <td>
                        <BudgetCell c={c} budget={budgetOf(c.category)} status={st} monthMode={monthMode} pace={pace}
                          currency={currency} onSet={set} />
                      </td>
                      <td className="num">{c.usual == null ? '—' : fmtMoney(c.usual, currency, 0)}</td>
                      <td>
                        <span title={tip(c.trend.map((m) => `${m.month}: ${fmtMoney(m.total, currency, 0)}`).join('\n'))}>
                          <Sparkbars data={c.trend} budget={budgetOf(c.category)} color="var(--s1)" />
                        </span>
                      </td>
                    </tr>
                    {isOpen && c.subs.map((s) => (
                      <tr key={s.key} className="ct-sub">
                        <td>
                          <span className="ct-name ct-sub-name">
                            <button className="link-name" title="Show the charges" onClick={() => onOpen(s.key, `${c.label} › ${s.label}`)}>{s.label}</button>
                          </span>
                        </td>
                        <td className="num">{fmtMoney(s.a, currency, 0)}</td>
                        <td className="num" title={tip(`${fmtMoney(s.b, currency, 0)} in ${vsLabel}`)}>
                          <span className={changeClass(s.a - s.b)}>{fmtChange(s.a - s.b, currency)}</span>
                        </td>
                        <td /><td /><td />
                      </tr>
                    ))}
                    {isOpen && rest(c) && (
                      <tr className="ct-sub ct-rest">
                        <td><span className="ct-name ct-sub-name hint">No sub-category</span></td>
                        <td className="num">{fmtMoney(rest(c).a, currency, 0)}</td>
                        <td className="num" title={tip(`${fmtMoney(rest(c).b, currency, 0)} in ${vsLabel}`)}>
                          <span className={changeClass(rest(c).a - rest(c).b)}>{fmtChange(rest(c).a - rest(c).b, currency)}</span>
                        </td>
                        <td /><td /><td />
                      </tr>
                    )}
                  </React.Fragment>
                );
              })}
            </tbody>
            <tfoot>
              <tr className="ct-total">
                <td>Total</td>
                <td className="num">{fmtMoney(totalA, currency, 0)}</td>
                <td className="num"><span className={changeClass(totalA - totalB)}>{fmtChange(totalA - totalB, currency)}</span></td>
                <td className="num ct-total-budget">{budgeted.length ? fmtMoney(totalBudget, currency, 0) : ''}</td>
                <td className="num">{data.usual ? fmtMoney(data.usual.total, currency, 0) : '—'}</td>
                <td />
              </tr>
            </tfoot>
          </table>
        </div>
      )}
      {rows.length > CAP && (
        <button className="link-btn" style={{ marginTop: 10 }} onClick={() => setShowAll((v) => !v)}>
          {showAll ? 'Show fewer' : `${rows.length - CAP} smaller categories`}
        </button>
      )}
    </div>
  );
}
