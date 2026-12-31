import React, { useCallback, useEffect, useState } from 'react';
import { api, fmtMoney, today as serverToday, addDays, addingUp } from '../api.js';
import { NetWorthChart } from '../charts.jsx';
import {
  ProgressBar, Chip, Loading, Empty, ErrorState, CardLabel, PageHeader, CountUp, fmtDate, fmtDateShort, fmtMonthLong,
} from '../ui.jsx';
import { Forecast } from '../forecast.jsx';
import { FindingsList, InsightCard } from '../findings.jsx';
import { SetupChecklist } from '../settings.jsx';
import { IconArrow, IconClose } from '../icons.jsx';
import { SavingsRateLine } from '../yearreview.jsx';
import { useI18n, dateLocale } from '../i18n.jsx';

// Home answers four questions, in this order, and nothing else:
//
//   1. What do I have?         net worth, and how it moved over 1 day, 7 days, 30 days, 90
//                              days or a year: saved, market, accounts added
//                              (GET /api/networth/change)
//   2. How is this month going? spent against the same days of a usual month,
//                              money in, what's kept, and the savings rate
//                              (GET /api/month/pace)
//   3. What's coming?          next paydays and bills, and safe to spend when
//                              the forecast has something to go on
//                              (GET /api/forecast)
//   4. Does anything need me?  the review queue (GET /api/review-queue),
//                              broken connections and the few findings that
//                              ask for something (GET /api/insights)
//
// Goals show as one strip when there are any (GET /api/goals). The setup list
// appears only at first run (settings.jsx SetupChecklist). Everything else
// lives on the page that goes deeper.

const PERIODS = [{ days: 1, label: '1d' }, { days: 7, label: '7d' }, { days: 30, label: '30d' }, { days: 90, label: '90d' }, { days: 365, label: '1y' }];
const PERIOD_KEY = 'finstore_home_period';
const PERIOD_WORDS = { 1: 'day', 7: '7 days', 30: '30 days', 90: '90 days', 365: 'year' };
const readPeriod = () => {
  try { const v = Number(window.localStorage.getItem(PERIOD_KEY)); return PERIODS.some((p) => p.days === v) ? v : 30; } catch { return 30; }
};

// One request, its answer, its failure and a retry. A late answer to an old
// request (the currency changed meanwhile) is dropped, and so is an answer to
// a different request: a new period or currency shows Loading until its own
// figures arrive, rather than the old ones under the new label. A refresh of
// the same request keeps what is on screen until the new answer lands.
function useLoad(path, deps) {
  const [state, setState] = useState({ path: null, data: null, error: null });
  const [seq, setSeq] = useState(0);
  useEffect(() => {
    if (!path) return undefined;
    let live = true;
    setState((s) => ({ ...s, error: null }));
    api(path).then((data) => { if (live) setState({ path, data, error: null }); })
      .catch((error) => { if (live) setState({ path, data: null, error }); });
    return () => { live = false; };
  }, [path, seq, ...deps]); // eslint-disable-line react-hooks/exhaustive-deps
  const retry = useCallback(() => setSeq((n) => n + 1), []);
  const mine = state.path === path;
  return [mine ? state.data : null, mine ? state.error : null, retry, (data) => setState({ path, data, error: null })];
}

// Signed, with a formatter from addingUp so a row of parts adds up as shown.
const signedWith = (fmt, n) => `${n >= 0 ? '+' : '−'}${fmt(Math.abs(n))}`;

// When the data stopped arriving, every figure below would read the gap as
// "you spent nothing". Say so first; the month and what's coming wait.
function StaleBanner({ fresh, currency, multi, onNavigate }) {
  if (!fresh?.stale) return null;
  const whose = multi ? `Your ${currency} accounts` : 'Your accounts';
  return (
    <div className="fresh-banner" role="status">
      <div style={{ minWidth: 0, flex: '1 1 320px' }}>
        <b>{fresh.dataAsOf ? `${whose} stop at ${fmtDate(fresh.dataAsOf)}` : `${whose} haven't synced yet`}</b>
        <span>This month and what's coming are held back until they catch up.</span>
      </div>
      <button className="btn small" onClick={() => onNavigate({ page: 'Accounts', params: { tab: 'sources' } })}>Sources</button>
    </div>
  );
}

function HeldBack() {
  const { t } = useI18n();
  return <p className="held-back">{t('home.waitingSync')}</p>;
}

/* ---------- 1. What do I have? ---------- */
function NetWorth({ currency, multi, refreshKey, onNavigate }) {
  const { t, isZh } = useI18n();
  const [days, setDays] = useState(readPeriod);
  const [c, error, retry] = useLoad(`/networth/change?currency=${currency}&days=${days}`, [refreshKey]);
  const pick = (d) => { setDays(d); try { window.localStorage.setItem(PERIOD_KEY, String(d)); } catch { /* private window */ } };
  const period = (
    <div className="seg small" role="group" aria-label="Period">
      {PERIODS.map((p) => (
        <button key={p.days} className={days === p.days ? 'active' : ''} aria-pressed={days === p.days} onClick={() => pick(p.days)}>{t(`home.period.${p.days}`)}</button>
      ))}
    </div>
  );
  return (
    <div className="card home-q">
      <CardLabel right={period}
        info={(
          <>
            <b>{t('home.saved')}</b> is what pay, spending and paying down debt added. <b>{t('home.market')}</b> is what investment
            accounts and things you value by hand did beyond the money moved into or out of them.
            {' '}<b>{t('home.accountsAdded')}</b> is what newly linked accounts arrived with: counting began, nothing was earned.
          </>
        )}>
        {t('home.netWorth')}{multi ? ` · ${currency}` : ''}
      </CardLabel>
      {error ? <ErrorState what={t('home.netWorth')} error={error} onRetry={retry} /> : !c ? <Loading /> : (
        <>
          <button className="home-hero" onClick={() => onNavigate('Wealth')} title={t('home.openWealth')}>
            <span className="stat-value hero"><CountUp value={c.current} format={(n) => fmtMoney(n, currency)} /></span>
          </button>
          {c.available ? (() => {
            // Each row shown only when it isn't nothing; the ones shown add up
            // to the change as written (addingUp).
            const rows = [
              [t('home.saved'), c.saved, true],
              [t('home.market'), c.market, true],
              [t('home.accountsAdded'), c.added ?? c.joined, Math.abs(c.added ?? c.joined) >= 0.005],
              [isZh ? '已关闭账户' : 'Accounts closed', -(c.closed ?? 0), Math.abs(c.closed ?? 0) >= 0.005],
            ].filter((r) => r[2]);
            const fmt = addingUp(c.change, rows.map((r) => r[1]), currency);
            return (
            <>
              <div className="stat-delta">
                <span className={c.change >= 0 ? 'up' : 'down'}>{signedWith(fmt, c.change)}</span>
                {' '}{c.partial
                  ? (isZh ? `自 ${fmtDateShort(c.from)} 起` : `since ${fmtDateShort(c.from)}`)
                  : (isZh ? `近 ${t(`home.period.${days}`)}` : `over ${days === 365 || days === 1 ? 'the' : 'the last'} ${PERIOD_WORDS[days]}`)}
              </div>
              <div className="nw-split">
                {rows.map(([label, v]) => (
                  <span key={label}><span className="stat-label">{label}</span><b className="money">{signedWith(fmt, v)}</b></span>
                ))}
              </div>
              {c.series.length > 1 && (
                <div className="home-spark"><NetWorthChart data={c.series} currency={currency} height={84} fit /></div>
              )}
            </>
            );
          })() : <div className="stat-delta">{c.reason}</div>}
        </>
      )}
    </div>
  );
}

/* ---------- 2. How is this month going? ---------- */
function ThisMonth({ currency, multi, stale, refreshKey, onNavigate }) {
  const { t, isZh } = useI18n();
  const [p, error, retry] = useLoad(stale ? null : `/month/pace?currency=${currency}`, [refreshKey]);
  const label = (
    <CardLabel right={<button className="link-btn" onClick={() => onNavigate('Month')}>{t('nav.spending')} <IconArrow size={10} /></button>}
      info="Spent is set against the same days of your last six months (the 1st to today in each), not against whole months.">
      {p ? (isZh ? `${fmtMonthLong(p.month)}至今` : `${fmtMonthLong(p.month).split(' ')[0]} so far`) : t('home.thisMonth')}{multi ? ` · ${currency}` : ''}
    </CardLabel>
  );
  if (stale) return <div className="card home-q">{label}<HeldBack /></div>;
  if (error) return <div className="card home-q">{label}<ErrorState what={t('home.thisMonth')} error={error} onRetry={retry} /></div>;
  if (!p) return <div className="card home-q">{label}<Loading /></div>;
  const vsUsual = p.usual != null && p.usual > 0 ? (p.spent - p.usual) / p.usual : null;
  const tone = vsUsual == null ? 'brand' : vsUsual > 0.1 ? 'warn' : 'good';
  const fmt = addingUp(p.saved, [p.income, -p.spent], currency);
  return (
    <div className="card home-q">
      {label}
      <div className="home-trio">
        <div><span className="stat-label">{t('home.spent')}</span><b>{fmt(p.spent)}</b></div>
        <div><span className="stat-label">{t('home.moneyIn')}</span><b>{fmt(p.income)}</b></div>
        <div><span className="stat-label">{t('home.kept')}</span><b className={p.saved >= 0 ? 'up' : 'down'}>{fmt(p.saved)}</b></div>
      </div>
      {p.usual != null ? (
        <>
          <ProgressBar pct={p.usualMonth ? (p.spent / p.usualMonth) * 100 : 0}
            mark={p.usualMonth ? (p.usual / p.usualMonth) * 100 : null} tone={tone} height={7} />
          <p className="hint" style={{ marginTop: 6 }}>
            {isZh ? `平时第 ${p.day} 天：` : `Usual by day ${p.day}: `}<span className="money">{fmtMoney(p.usual, currency)}</span>
            {vsUsual != null && Math.abs(vsUsual) >= 0.05 && (
              <> · <Chip tone={vsUsual > 0.1 ? 'down' : 'up'}>{isZh ? `${vsUsual > 0 ? '高出' : '低于'} ${Math.round(Math.abs(vsUsual) * 100)}%` : `${Math.round(Math.abs(vsUsual) * 100)}% ${vsUsual > 0 ? 'above' : 'below'}`}</Chip></>
            )}
          </p>
        </>
      ) : <p className="hint">{isZh ? '需要至少两个完整月份的支出记录才能计算平时水平。' : 'A usual month needs two earlier months of spending.'}</p>}
      <SavingsRateLine rates={p.savings} currency={currency} />
    </div>
  );
}

/* ---------- 3. What's coming? ---------- */
function ComingUp({ forecast: [f, error, retry], currency, multi, stale, todayIso, open, setOpen }) {
  const { t, isZh } = useI18n();
  const label = (
    <CardLabel right={f?.available ? <button className="link-btn" onClick={() => setOpen((v) => !v)}>{open ? (isZh ? '收起预测' : 'Close forecast') : (isZh ? '现金流预测' : 'Forecast')}</button> : null}
      info="Paydays and bills come from deposits and charges that repeat on a rhythm. Safe to spend shows only when there is a regular pay deposit to count to.">
      {t('home.whatsComing')}{multi ? ` · ${currency}` : ''}
    </CardLabel>
  );
  if (stale) return <div className="card home-q">{label}<HeldBack /></div>;
  if (error) return <div className="card home-q">{label}<ErrorState what={t('home.whatsComing')} error={error} onRetry={retry} /></div>;
  if (!f) return <div className="card home-q">{label}<Loading /></div>;
  if (!f.available) {
    return <div className="card home-q">{label}<Empty>{isZh ? '暂无足够的历史账单用于预测。' : 'Nothing to forecast yet: it needs a spending account and a couple of months of history.'}</Empty></div>;
  }
  const s = f.confidence !== 'none' && f.safeToSpend && f.safeToSpend.confidence !== 'none' ? f.safeToSpend : null;
  const horizon = addDays(todayIso, 14);
  const paydays = f.events.filter((e) => e.direction === 'in' && e.salary).slice(0, 2);
  const bills = f.events.filter((e) => e.direction === 'out' && e.date <= horizon);
  const rows = [...paydays, ...bills].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return (
    <div className="card home-q">
        {label}
        {s && (
          <div className="sts-line">
            <span className="stat-label">{isZh ? `${fmtDateShort(s.until)} 前${t('home.safeToSpend')}` : `Safe to spend until ${fmtDateShort(s.until)}`}</span>
            <span className={`stat-value${s.shortfall > 0 ? ' down' : ''}`}><CountUp value={s.amount} format={(n) => fmtMoney(n, currency)} /></span>
            {s.shortfall > 0 && <span className="stat-delta"><span className="down">{isZh ? `发薪前可能缺口 ${fmtMoney(s.shortfall, currency)}` : `${fmtMoney(s.shortfall, currency)} short before payday`}</span></span>}
          </div>
        )}
        {rows.length ? rows.slice(0, 6).map((e, i) => (
          <div className="acct-row compact" key={`${e.date}-${e.merchant}-${i}`}>
            <span className="row" style={{ gap: 8, minWidth: 0 }}>
              <span className="date-pill">{fmtDateShort(e.date)}</span>
              <span className="name ellipsis" title={e.merchant}>{e.merchant}</span>
              {e.direction === 'in' && <Chip tone="up">{isZh ? '发薪日' : 'payday'}</Chip>}
              {e.variable && <span className="sub" style={{ marginLeft: 0 }} title="Varies">≈</span>}
            </span>
            <span className={`amt${e.direction === 'out' ? ' debt' : ' pos-text'}`}>
              {e.direction === 'in' ? '+' : '−'}{fmtMoney(e.amount, currency)}
            </span>
          </div>
        )) : <Empty>{isZh ? '未来两周暂无预计发薪或账单。' : 'No paydays or bills in the next two weeks.'}</Empty>}
        {rows.length > 6 && <p className="hint" style={{ marginTop: 6 }}>{isZh ? `另有 ${rows.length - 6} 项` : `+ ${rows.length - 6} more`}</p>}
    </div>
  );
}

/* ---------- 4. Does anything need me? ---------- */
function NeedsYou({ status, refreshKey, showAll, setShowAll, onNavigate }) {
  const { t, isZh } = useI18n();
  const [queue] = useLoad('/review-queue?limit=1', [refreshKey]);
  const [findings, error, retry, setFindings] = useLoad('/insights', [refreshKey]);
  const urgent = findings
    ? findings.insights.filter((i) => (i.severity === 'alert' || i.severity === 'watch') && i.kind !== 'stale_data')
    : [];
  const multi = new Set(urgent.map((i) => i.currency).filter(Boolean)).size > 1;
  const toReview = queue?.total || 0;
  const backup = status?.backupOverdue
    ? (isZh ? '每晚自动备份已停止。' : 'The nightly backup has stopped.')
    : status?.offsiteOverdue ? (isZh ? '异地备份已过期。' : `Backups haven't left the server ${status.offsite ? 'in days' : 'yet'}.`) : null;
  const nothing = !toReview && !backup && findings && !urgent.length;

  return (
    <div className="card home-q">
      <CardLabel right={findings && findings.insights.length > 0 ? (
        <button className="link-btn" onClick={() => setShowAll((v) => !v)}>
          {showAll ? (isZh ? '仅看重要提醒' : 'Just what needs me') : (isZh ? `全部提醒 (${findings.insights.length})` : `All findings (${findings.insights.length})`)}
        </button>
      ) : null}>
        {showAll ? (isZh ? '全部提醒' : 'Findings') : t('home.needsYou')}
      </CardLabel>
      {!showAll && toReview > 0 && (
        <button className="needs-row" onClick={() => onNavigate({ page: 'Transactions', params: { tab: 'review' } })}>
          <span>{isZh ? <><b>{toReview}</b> 笔交易待核对</> : <><b>{toReview}</b> transaction{toReview === 1 ? '' : 's'} to review</>}</span>
          <IconArrow size={12} />
        </button>
      )}
      {!showAll && backup && (
        <button className="needs-row" onClick={() => onNavigate({ page: 'Accounts', params: { tab: 'data' } })}>
          <span>{backup}</span>
          <IconArrow size={12} />
        </button>
      )}
      {error ? <ErrorState what={t('home.needsYou')} error={error} onRetry={retry} />
        : !findings ? <Loading />
        : showAll ? (
          <FindingsList data={findings} onChanged={setFindings} onNavigate={onNavigate} empty={isZh ? '暂无提醒。' : 'Nothing noticed.'} />
        ) : urgent.length ? (
          <div className="insight-list" style={{ marginTop: 8 }}>
            {urgent.slice(0, 3).map((i) => (
              <InsightCard key={i.id} item={i} onChanged={setFindings} onNavigate={onNavigate} showCurrency={multi} compact />
            ))}
            {urgent.length > 3 && (
              <button className="link-btn" onClick={() => setShowAll(true)}>{isZh ? `展开其余 ${urgent.length - 3} 项` : `${urgent.length - 3} more`}</button>
            )}
          </div>
        ) : nothing ? <Empty>{isZh ? '目前一切正常，无需处理。' : 'Nothing needs you.'}</Empty> : null}
    </div>
  );
}

/* ---------- goals: one strip ---------- */
function GoalStrip({ currency, refreshKey, onNavigate }) {
  const { t, isZh } = useI18n();
  const [g] = useLoad(`/goals?currency=${currency}`, [refreshKey]);
  const goals = g?.goals || [];
  if (!goals.length) return null;
  return (
    <button className="card goal-strip" onClick={() => onNavigate('Plan')} title={t('nav.plan')}>
      <span className="card-label">{t('home.goals')}</span>
      {goals.slice(0, 4).map((x) => (
        <span className="goal-chip" key={x.id}>
          <span className="name ellipsis" title={x.name}>{x.name}</span>
          <ProgressBar pct={x.pct} height={5} tone={x.reached ? 'good' : x.deadline?.onTrack === false ? 'warn' : 'brand'} />
          <span className="sub">{x.reached ? (isZh ? '已达成' : 'reached') : `${Math.round(x.pct)}%`}</span>
        </span>
      ))}
      {goals.length > 4 && <span className="sub">+{goals.length - 4}</span>}
    </button>
  );
}

// The greeting goes by the clock on this device; the date by the server's day.
const greeting = (zh, h = new Date().getHours()) => (
  zh
    ? (h < 5 ? '晚上好' : h < 12 ? '早上好' : h < 18 ? '下午好' : '晚上好')
    : (h < 5 ? 'Good evening' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening')
);

export default function Home({ refreshKey, status, features, currency, args, navSeq, onNavigate, onDataChanged }) {
  const { isZh } = useI18n();
  const [showAll, setShowAll] = useState(!!args?.findings);
  useEffect(() => { if (args?.findings) setShowAll(true); }, [navSeq]); // eslint-disable-line react-hooks/exhaustive-deps

  const todayIso = status?.today || serverToday();
  const multi = !!features?.multiCurrency;
  const fresh = status?.freshness?.byCurrency?.[currency];
  const stale = !!fresh?.stale;
  const shared = { currency, multi, refreshKey, onNavigate };
  const forecast = useLoad(stale ? null : `/forecast?days=30&currency=${currency}`, [refreshKey]);
  const [forecastOpen, setForecastOpen] = useState(false);

  return (
    <>
      <PageHeader title={greeting(isZh)}
        sub={new Date(`${todayIso}T12:00:00`).toLocaleDateString(dateLocale(), { weekday: 'long', month: 'long', day: 'numeric' })} />
      <StaleBanner fresh={fresh} currency={currency} multi={multi} onNavigate={onNavigate} />
      <SetupChecklist onHome onNavigate={onNavigate} refreshKey={refreshKey} />

      {/* Wide left column: what you have, and what needs you — the two cards
          worth reading first. Right: the two you glance at. */}
      <div className="home-grid">
        <NetWorth {...shared} />
        <ThisMonth {...shared} stale={stale} />
        <NeedsYou status={status} refreshKey={refreshKey} showAll={showAll} setShowAll={setShowAll} onNavigate={onNavigate} />
        <ComingUp {...shared} forecast={forecast} stale={stale} todayIso={todayIso} open={forecastOpen} setOpen={setForecastOpen} />
      </div>
      {forecastOpen && !stale && forecast[0]?.available && (
        <div className="expand">
          <button className="icon-btn expand-x" title="Close" onClick={() => setForecastOpen(false)}><IconClose size={14} /></button>
          <Forecast f={forecast[0]} onDataChanged={onDataChanged} />
        </div>
      )}
      <GoalStrip currency={currency} refreshKey={refreshKey} onNavigate={onNavigate} />
    </>
  );
}
