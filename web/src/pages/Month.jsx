import React, { useEffect, useState } from 'react';
import { api, fmtMoney, fmtMonth, round2, catLabel, today as serverToday, shiftMonth, monthEnd } from '../api.js';
import { IncomeSpendChart, CumulativeSpendChart, ChartLegend, usePalette, seriesFor } from '../charts.jsx';
import Select from '../select.jsx';
import MoneyFlow from '../flow.jsx';
import CategoryTable from '../budgets.jsx';
import { PeriodSummary, fmtRange, fmtChange } from '../review.jsx';
import { Bills, UpcomingBills } from '../bills.jsx';
import { FindingsList, MONTH_KINDS } from '../findings.jsx';
import { useTxDrawer } from '../drawer.jsx';
import { fmtDate, MonthNav, Loading, Empty, ErrorState, useMoneyTitle, PageHeader, Tabs } from '../ui.jsx';
import { MonthStory } from '../ai.jsx';
import YearReview from '../yearreview.jsx';
import { useI18n } from '../i18n.jsx';
import '../spending.css';

// Spending (the page key stays "Month", so every link into it still lands).
//
// Where did it go, and how does that compare? One period, picked from this
// month, last month, any month, the year so far or a range; measured against
// a second one, on like-for-like days by default (the server works those out,
// compare.js). One category table carries the split, the budgets and the
// usual; the year view reads twelve months at once; the flow diagram is there
// on request. The year in review (yearreview.jsx) shares the year picker.
// Recurring charges and what's due next close the page.

const dayIndex = (from, d) => Math.round((Date.parse(`${d}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);

const A_KINDS = [
  { value: 'this_month', label: 'This month' },
  { value: 'last_month', label: 'Last month' },
  { value: 'month', label: 'A month' },
  { value: 'ytd', label: 'Year to date' },
  { value: 'custom', label: 'Custom range' },
];
const B_KINDS = [
  { value: 'previous', label: 'The period before' },
  { value: 'year', label: 'A year earlier' },
  { value: 'month', label: 'A month' },
  { value: 'custom', label: 'Custom range' },
];
const VIEWS = [
  { key: 'table', label: 'Categories' },
  { key: 'year', label: 'Year' },
  { key: 'review', label: 'Year in review' },
  { key: 'flow', label: 'Flow' },
];

// The period asked for, as dates. Nothing has happened after today, so this
// month and the year so far stop there.
function resolvePeriod(p, todayIso) {
  const thisMonth = todayIso.slice(0, 7);
  switch (p.kind) {
    case 'last_month': { const m = shiftMonth(thisMonth, -1); return { from: `${m}-01`, to: monthEnd(m) }; }
    case 'month': return { from: `${p.month}-01`, to: p.month === thisMonth ? todayIso : monthEnd(p.month) };
    case 'ytd': return { from: `${todayIso.slice(0, 4)}-01-01`, to: todayIso };
    case 'custom': return p.from && p.to ? { from: p.from, to: p.to } : null;
    default: return { from: `${thisMonth}-01`, to: todayIso };
  }
}

// The second period, as query parameters (null while a custom range is half set).
function vsParams(v) {
  if (v.kind === 'previous' || v.kind === 'year') return { vs: v.kind };
  if (v.kind === 'month') return { vsFrom: `${v.month}-01`, vsTo: monthEnd(v.month) };
  return v.from && v.to ? { vsFrom: v.from, vsTo: v.to } : null;
}

function RangeInputs({ value, onChange }) {
  return (
    <>
      <input type="date" aria-label="From" value={value.from || ''} onChange={(e) => onChange({ ...value, from: e.target.value })} />
      <span className="vs">to</span>
      <input type="date" aria-label="To" value={value.to || ''} onChange={(e) => onChange({ ...value, to: e.target.value })} />
    </>
  );
}

// A custom range starts from the dates on screen, not from two empty boxes.
const startCustom = (p, kind, shown) => (kind === 'custom' && !(p.from && p.to) && shown
  ? { ...p, kind, from: shown.from, to: shown.to } : { ...p, kind });

function PeriodBar({ period, setPeriod, vs, setVs, months, shownA, shownB }) {
  return (
    <div className="period-bar">
      <Select value={period.kind} minWidth={130} options={A_KINDS}
        onChange={(kind) => setPeriod(startCustom(period, kind, shownA))} />
      {period.kind === 'month' && (
        <MonthNav months={months} value={period.month} onChange={(month) => setPeriod({ ...period, month })} />
      )}
      {period.kind === 'custom' && <RangeInputs value={period} onChange={setPeriod} />}
      <span className="vs">vs</span>
      <Select value={vs.kind} minWidth={150} options={B_KINDS} onChange={(kind) => setVs(startCustom(vs, kind, shownB))} />
      {vs.kind === 'month' && <MonthNav months={months} value={vs.month} onChange={(month) => setVs({ ...vs, month })} />}
      {vs.kind === 'custom' && <RangeInputs value={vs} onChange={setVs} />}
    </div>
  );
}

function cumulative(daily, from, days) {
  const byDay = new Map(daily.map((d) => [dayIndex(from, d.date), d.total]));
  let run = 0;
  return Array.from({ length: days }, (_, i) => { run += byDay.get(i) || 0; return round2(run); });
}

function Merchants({ data, onOpen }) {
  const { currency } = data;
  const tip = useMoneyTitle();
  return (
    <div className="card">
      <h3>Merchants</h3>
      {data.merchants.length ? data.merchants.map((m) => (
        <button className="acct-row row-btn" key={m.merchant} onClick={() => onOpen(m.merchant)}
          title={tip(`${fmtMoney(m.vs, currency, 0)} in ${fmtRange(data.b.from, data.b.to)}`)}>
          <span><span className="name">{m.merchant}</span><span className="sub">×{m.count}</span></span>
          <span className="row" style={{ gap: 10 }}>
            <span className={`hint money delta-text ${m.total - m.vs > 0.5 ? 'down' : m.total - m.vs < -0.5 ? 'up' : ''}`}>{fmtChange(m.total - m.vs, currency)}</span>
            <span className="amt">{fmtMoney(m.total, currency, 0)}</span>
          </span>
        </button>
      )) : <Empty>No spending in this period.</Empty>}
    </div>
  );
}

function DayByDay({ data, stopsAt }) {
  const pal = usePalette();
  const { a, b, currency } = data;
  const aDays = stopsAt ? Math.max(0, dayIndex(a.from, stopsAt) + 1) : a.days;
  const curCum = cumulative(data.daily.a, a.from, a.days);
  const prevCum = cumulative(data.daily.b, b.from, b.days);
  const len = Math.max(a.days, b.days);
  const points = Array.from({ length: len }, (_, i) => ({
    day: i + 1,
    cur: i < aDays ? curCum[i] : null,
    prev: i < b.days ? prevCum[i] : null,
    currency,
  }));
  return (
    <div className="card">
      <h3>Day by day</h3>
      <CumulativeSpendChart data={points} currency={currency} />
      <ChartLegend items={[
        { label: fmtRange(a.from, a.to), color: pal[seriesFor(currency)], line: true },
        { label: fmtRange(b.from, b.to), color: pal.dim, line: true },
      ]} />
    </div>
  );
}

// ---------- the year ----------
function YearView({ currency, year, onYear, refreshKey, openTx }) {
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(null);
  const [mode, setMode] = useState('categories');
  const [open, setOpen] = useState(() => new Set());
  const [retry, setRetry] = useState(0);
  const pal = usePalette();
  useEffect(() => {
    let live = true;
    setFailed(null);
    api(`/spending/year?currency=${currency}&year=${year}`)
      .then((d) => { if (live) setData(d); })
      .catch((e) => { if (live) setFailed(e); });
    return () => { live = false; };
  }, [currency, year, refreshKey, retry]);

  if (failed) return <div className="card"><ErrorState what="The year" error={failed} onRetry={() => setRetry((n) => n + 1)} /></div>;
  if (!data || data.year !== Number(year) || data.currency !== currency) return <div className="card"><Loading what="the year" /></div>;

  const live = data.months.map((m, i) => data.totals.spend[i] != null);
  const counted = live.filter(Boolean).length || 1;
  const hasSubs = data.categories.some((c) => c.subs.length > 0);
  const short = (m) => fmtMonth(m).split(' ')[0];
  const cell = (v, month, category, label) => (v == null
    ? <td key={month} className="num empty-cell" />
    : (
      <td key={month} className="num">
        {v === 0 ? <span className="hint">–</span> : (
          <button className="cell-btn" title={`${label} · ${fmtMonth(month)}`}
            onClick={() => openTx({ month, category, currency }, `${label} · ${fmtMonth(month)}`)}>
            {fmtMoney(v, currency, 0)}
          </button>
        )}
      </td>
    ));
  const toggle = (cat) => setOpen((prev) => {
    const next = new Set(prev);
    if (next.has(cat)) next.delete(cat); else next.add(cat);
    return next;
  });
  // An opened category's spending outside its sub-categories, month by month,
  // so the lines under it add up to it. Null when the subs cover it all.
  const rest = (c) => {
    const months = c.months.map((v, i) => (v == null ? null : round2(v - c.subs.reduce((t, s) => t + (s.months[i] || 0), 0))));
    const total = round2(c.total - c.subs.reduce((t, s) => t + s.total, 0));
    return Math.abs(total) >= 0.005 || months.some((v) => v != null && Math.abs(v) >= 0.005) ? { months, total } : null;
  };

  return (
    <div className="card">
      <div className="row spread" style={{ alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <h3 style={{ marginBottom: 0 }}>{data.year}{data.through ? ' so far' : ''}</h3>
        <div className="row" style={{ gap: 8 }}>
          <Select value={data.year} minWidth={90} onChange={onYear}
            options={data.years.map((y) => ({ value: y, label: String(y) }))} />
          <div className="seg">
            <button className={mode === 'categories' ? 'active' : ''} onClick={() => setMode('categories')}>By category</button>
            <button className={mode === 'totals' ? 'active' : ''} onClick={() => setMode('totals')}>Totals</button>
          </div>
        </div>
      </div>

      {mode === 'totals' ? (
        <div style={{ marginTop: 12 }}>
          <IncomeSpendChart currency={currency}
            data={data.months.map((month, i) => ({ month, income: data.totals.income[i], spend: data.totals.spend[i], currency })).filter((_, i) => live[i])} />
          <ChartLegend items={[{ label: 'Money in', color: pal.s3 }, { label: 'Spent', color: pal.s2 }]} />
        </div>
      ) : !data.categories.length ? (
        <Empty>No spending in {data.year}.</Empty>
      ) : null}

      {(mode === 'totals' || data.categories.length > 0) && (
        <div className="ct-scroll">
          <table className="tx year-table">
            <thead>
              <tr>
                <th>{mode === 'totals' ? '' : 'Category'}</th>
                {data.months.map((m) => <th key={m} className="num">{short(m)}</th>)}
                <th className="num">Total</th>
                <th className="num" title={`Over the ${counted} month${counted === 1 ? '' : 's'} with figures`}>Per month</th>
              </tr>
            </thead>
            {mode === 'categories' && (
              <tbody>
                {data.categories.map((c) => (
                  <React.Fragment key={c.category}>
                    <tr>
                      <td>
                        <span className="ct-name">
                          {hasSubs && (c.subs.length ? (
                            <button className="icon-btn ct-toggle" aria-expanded={open.has(c.category)}
                              aria-label={`Show ${c.label} sub-categories`} onClick={() => toggle(c.category)}>
                              {open.has(c.category) ? '▾' : '▸'}
                            </button>
                          ) : <span className="ct-toggle-space" />)}
                          {c.label}
                        </span>
                      </td>
                      {c.months.map((v, i) => cell(v, data.months[i], c.category, c.label))}
                      <td className="num"><b>{fmtMoney(c.total, currency, 0)}</b></td>
                      <td className="num">{fmtMoney(c.total / counted, currency, 0)}</td>
                    </tr>
                    {open.has(c.category) && c.subs.map((s) => (
                      <tr key={s.key} className="ct-sub">
                        <td><span className="ct-sub-name">{s.label}</span></td>
                        {s.months.map((v, i) => cell(v, data.months[i], s.key, `${c.label} › ${s.label}`))}
                        <td className="num">{fmtMoney(s.total, currency, 0)}</td>
                        <td className="num">{fmtMoney(s.total / counted, currency, 0)}</td>
                      </tr>
                    ))}
                    {open.has(c.category) && rest(c) && (
                      <tr className="ct-sub ct-rest">
                        <td><span className="ct-sub-name hint">No sub-category</span></td>
                        {rest(c).months.map((v, i) => (
                          <td key={data.months[i]} className="num">{v == null ? '' : Math.abs(v) < 0.5 ? <span className="hint">–</span> : fmtMoney(v, currency, 0)}</td>
                        ))}
                        <td className="num">{fmtMoney(rest(c).total, currency, 0)}</td>
                        <td className="num">{fmtMoney(rest(c).total / counted, currency, 0)}</td>
                      </tr>
                    )}
                  </React.Fragment>
                ))}
              </tbody>
            )}
            <tfoot>
              {[['Spent', data.totals.spend, data.totals.spendTotal],
                ['Money in', data.totals.income, data.totals.incomeTotal]].map(([label, xs, total]) => (
                <tr key={label}>
                  <td>{label}</td>
                  {xs.map((v, i) => <td key={i} className="num">{v == null ? '' : fmtMoney(v, currency, 0)}</td>)}
                  <td className="num">{fmtMoney(total, currency, 0)}</td>
                  <td className="num">{fmtMoney(total / counted, currency, 0)}</td>
                </tr>
              ))}
              <tr>
                <td>Kept</td>
                {data.totals.spend.map((v, i) => (
                  <td key={i} className="num">{v == null ? '' : fmtMoney(data.totals.income[i] - v, currency, 0)}</td>
                ))}
                <td className="num">{fmtMoney(data.totals.incomeTotal - data.totals.spendTotal, currency, 0)}</td>
                <td className="num">{fmtMoney((data.totals.incomeTotal - data.totals.spendTotal) / counted, currency, 0)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </div>
  );
}

export default function Month({ refreshKey, status, currency, args, navSeq, onNavigate, onDataChanged }) {
  const { t } = useI18n();
  // Recomputed each render, so a tab left open across midnight moves with it.
  // The server's calendar wins over the browser's (see /api/status).
  const todayIso = status?.today || serverToday();
  const thisMonth = todayIso.slice(0, 7);
  const months = Array.from({ length: 36 }, (_, i) => shiftMonth(thisMonth, -i));
  const fromArgs = (a) => (a?.month && /^\d{4}-\d{2}$/.test(a.month) && a.month !== thisMonth
    ? { kind: 'month', month: a.month } : { kind: 'this_month', month: thisMonth });
  const [period, setPeriod] = useState(() => fromArgs(args));
  const [vs, setVs] = useState({ kind: 'previous', month: shiftMonth(thisMonth, -1) });
  const [view, setViewState] = useState(['year', 'review', 'flow'].includes(args?.view) ? args.view : 'table');
  const [year, setYear] = useState(Number(todayIso.slice(0, 4)));
  useEffect(() => {
    setPeriod(fromArgs(args));
    if (args?.view !== undefined) setViewState(['year', 'review', 'flow'].includes(args.view) ? args.view : 'table');
  }, [navSeq]); // eslint-disable-line react-hooks/exhaustive-deps
  const setView = (v) => {
    setViewState(v);
    const params = { ...(args || {}), view: v === 'table' ? undefined : v };
    onNavigate?.({ page: 'Month', params }, { replace: true, keepScroll: true });
  };

  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(null);
  const [retry, setRetry] = useState(0);
  const [findings, setFindings] = useState(null);
  const { openTx } = useTxDrawer();

  const range = resolvePeriod(period, todayIso);
  const vsQuery = vsParams(vs);
  const query = range && vsQuery ? new URLSearchParams({ currency, ...range, ...vsQuery }).toString() : null;

  useEffect(() => {
    if (!query) return undefined;
    // `live` keeps a slow answer for the period just left from landing beside
    // the one just picked.
    let live = true;
    setFailed(null);
    api(`/spending/compare?${query}`)
      .then((d) => { if (live) setData({ query, d }); })
      .catch((e) => { if (live) setFailed(e); });
    return () => { live = false; };
  }, [query, refreshKey, retry]);
  useEffect(() => { api('/insights').then(setFindings).catch(() => {}); }, [refreshKey]);

  // A single month, from its 1st: budgets and the flow diagram are monthly.
  const singleMonth = range && range.from.endsWith('-01') && range.from.slice(0, 7) === range.to.slice(0, 7)
    ? range.from.slice(0, 7) : null;
  const budgetMonth = singleMonth || (range ? range.to.slice(0, 7) : thisMonth);

  const fresh = status?.freshness?.byCurrency?.[currency];
  // When syncing stopped inside the period, everything after the last sync is
  // missing, not zero: the line stops there and a note says so.
  const dataStops = fresh?.stale && fresh.dataAsOf && range && fresh.dataAsOf < range.to && fresh.dataAsOf >= range.from
    ? fresh.dataAsOf : null;

  const current = query && data?.query === query ? data.d : null;
  const openRange = (filter, label) => current && openTx(
    { from: current.a.from, to: current.a.to, currency, ...filter },
    `${label} · ${fmtRange(current.a.from, current.a.to)}`,
  );
  const monthFindings = period.kind === 'this_month' && findings
    ? findings.insights.filter((i) => MONTH_KINDS.has(i.kind) && i.currency === currency) : [];

  const viewOptions = [
    { key: 'table', label: t('spending.tab.table') },
    { key: 'year', label: t('spending.tab.year') },
    { key: 'review', label: t('spending.tab.review') },
    { key: 'flow', label: t('spending.tab.flow') },
  ];

  return (
    <>
      <PageHeader title={t('spending.title')} sub={t('spending.sub')}
        tabs={<Tabs variant="page" value={view} onChange={setView} options={viewOptions} />} />

      {view === 'year' ? (
        <YearView currency={currency} year={year} onYear={setYear} refreshKey={refreshKey} openTx={openTx} />
      ) : view === 'review' ? (
        <YearReview currency={currency} year={year} onYear={setYear} refreshKey={refreshKey} openTx={openTx} />
      ) : (
        <>
          <PeriodBar period={period} setPeriod={setPeriod} vs={vs} setVs={setVs} months={months}
            shownA={range} shownB={current?.b} />
          {!range && <Empty>Pick both dates of the range.</Empty>}
          {range && !vsQuery && <Empty>Pick both dates of the range to compare with.</Empty>}

          {dataStops && (
            <div className="fresh-banner warn" role="status">
              <div>
                <b>Transactions stop at {fmtDate(dataStops)}</b>
                <span>Anything after that hasn't arrived yet, so these totals are low.</span>
              </div>
              <button className="btn small" onClick={() => onNavigate({ page: 'Accounts', params: { tab: 'sources' } })}>Check connections</button>
            </div>
          )}

          {query && failed && <div className="card"><ErrorState what="Spending" error={failed} onRetry={() => setRetry((n) => n + 1)} /></div>}
          {query && !failed && !current && <div className="card"><Loading what="spending" /></div>}

          {current && !failed && view === 'flow' && (
            <div className="card">
              <h3>Flow · {fmtMonth(budgetMonth)}</h3>
              {!singleMonth && <p className="hint" style={{ marginBottom: 8 }}>The flow is drawn a month at a time: the last month of the period.</p>}
              <MoneyFlow currency={currency} month={budgetMonth} refreshKey={refreshKey}
                onNavigate={(to) => {
                  const p = to?.params || {};
                  if (to?.page === 'Transactions') openTx({ currency, ...p }, `${catLabel(p.category)} · ${fmtMonth(budgetMonth)}`);
                  else onNavigate(to);
                }} />
            </div>
          )}

          {current && !failed && view === 'table' && (
            <>
              <div className="card">
                <div className="row spread" style={{ alignItems: 'baseline', gap: 12, flexWrap: 'wrap' }}>
                  <h3 style={{ marginBottom: 0 }}>{fmtRange(current.a.from, current.a.to)}</h3>
                  <span className="hint">
                    vs {fmtRange(current.b.from, current.b.to)}{current.b.sameDays ? ', same days' : ''}
                  </span>
                </div>
                {current.a.spend === 0 && current.a.income === 0 && (
                  <p className="hint" style={{ marginTop: 10 }}>Nothing recorded in this period yet.</p>
                )}
                <PeriodSummary data={current} />
              </div>

              {singleMonth && <MonthStory month={singleMonth} currency={currency} />}

              {monthFindings.length > 0 && (
                <div className="card">
                  <h3>Noticed</h3>
                  <FindingsList data={findings} kinds={MONTH_KINDS} currency={currency}
                    onChanged={setFindings} onNavigate={onNavigate} here={(to) => to.page === 'Month' && !to.params.focus} />
                </div>
              )}

              <CategoryTable data={current} currency={currency} monthMode={!!singleMonth} budgetMonth={budgetMonth}
                refreshKey={refreshKey} focused={args?.focus === 'budgets'}
                onOpen={(category, label) => openRange({ category }, label)} />

              <div className="grid2">
                <Merchants data={current} onOpen={(m) => openRange({ q: m.slice(0, 20) }, m)} />
                <DayByDay data={current} stopsAt={dataStops} />
              </div>
            </>
          )}
        </>
      )}

      <UpcomingBills currency={currency} refreshKey={refreshKey} />
      {/* What repeats, with the say over it: "repeats", "doesn't", add a bill. */}
      <Bills currency={currency} refreshKey={refreshKey} onDataChanged={onDataChanged} />
    </>
  );
}
