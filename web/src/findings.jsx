import React, { useState } from 'react';
import { api, catLabel, fmtMonth } from './api.js';
import { resolveRoute } from './routes.js';
import { useTxDrawer } from './drawer.jsx';
import { useToast } from './toast.jsx';
import { Empty } from './ui.jsx';
import { IconAlert, IconEye, IconSpark, IconInfo, IconClose, IconArrow } from './icons.jsx';

// Findings — what the insights engine noticed — no longer live on a page of
// their own. They show up where you would act on them: the urgent ones on Home,
// the month's on Month, debt findings beside the payoff plan. This file is the
// one way any of those places draws a finding, so "dismiss", "not now" and "show
// me" work the same everywhere.

export const SEV = {
  alert: { icon: IconAlert, label: 'Needs attention' },
  watch: { icon: IconEye, label: 'Worth watching' },
  good: { icon: IconSpark, label: 'Going well' },
  info: { icon: IconInfo, label: 'Good to know' },
};

// Which findings belong to which place. Anything not listed is a whole-picture
// finding and stays on Home.
export const MONTH_KINDS = new Set([
  'spend_pace', 'category_shift', 'price_increase', 'ended_subscription', 'new_subscription',
  'duplicate_charge', 'fees', 'budget',
]);
export const DEBT_KINDS = new Set(['debt_cost', 'debt_overdue', 'debt_no_rate', 'credit_utilization']);
export const TAX_KINDS = new Set(['contribution_room', 'registered_room']);

// The verb on the button says what happens, which "See transactions" on a
// finding about a debt rate never did.
function actionLabel(link) {
  const to = resolveRoute(link);
  if (!to) return null;
  if (to.page === 'Transactions') return 'Show the charges';
  if (to.page === 'Wealth' && to.params.tab === 'debt') return 'Open the payoff plan';
  if (to.page === 'Wealth') return 'Open Wealth';
  if (to.page === 'Month') return to.params.focus === 'budgets' ? 'Open budgets' : 'Open the month';
  if (to.page === 'Accounts') return 'Update it';
  if (to.page === 'Plan') return to.params.tab === 'room' ? 'Open contribution room' : to.params.tab === 'tax' ? 'Open the tax year' : 'Open goals';
  return null; // a link back to Home, from Home, goes nowhere
}

function drawerTitle(params) {
  const bits = [];
  if (params.q) bits.push(params.q);
  if (params.category) bits.push(catLabel(params.category));
  if (params.month) bits.push(`in ${fmtMonth(params.month)}`);
  return bits.join(' ') || 'The charges behind this';
}


export function InsightCard({ item, onChanged, onNavigate, showCurrency, compact = false, here = null }) {
  const Icon = SEV[item.severity]?.icon || IconInfo;
  const { openTx } = useTxDrawer();
  const toast = useToast();
  // No button to the place you're already standing in — "Open contribution
  // room" on the contribution-room tab is a button that does nothing.
  // A broken connection's finding fixes it in place: straight into the bank's
  // sign-in, not to a list where you'd have to find the right row.
  const reconnect = item.action?.kind === 'reconnect' && item.action.itemId
    ? { page: 'Accounts', params: { tab: 'sources', reconnect: item.action.itemId } }
    : null;
  const target = reconnect || (item.link ? resolveRoute(item.link) : null);
  const label = reconnect ? 'Reconnect' : target && !here?.(target) ? actionLabel(item.link) : null;

  const act = () => {
    if (reconnect) return onNavigate(reconnect);
    const to = resolveRoute(item.link);
    // The evidence for a finding opens over the finding — reading the charges
    // shouldn't cost you the list you were working down.
    if (to.page === 'Transactions') openTx({ currency: item.currency, ...to.params }, drawerTitle(to.params));
    else onNavigate(to);
  };
  // Undo brings back this finding and no other — it used to restore every
  // finding ever dismissed.
  const undo = async () => {
    try { onChanged(await api('/insights/restore', { method: 'POST', body: { id: item.id } })); }
    catch (e) { toast(e.message || 'Could not restore finding.', { tone: 'bad' }); }
  };
  const dismiss = async () => {
    try {
      onChanged(await api('/insights/dismiss', { method: 'POST', body: { id: item.id } }));
      toast('Dismissed until it changes.', { undo });
    } catch (e) { toast(e.message || 'Could not dismiss finding.', { tone: 'bad' }); }
  };
  const snooze = async () => {
    try {
      onChanged(await api('/insights/snooze', { method: 'POST', body: { id: item.id, days: 30 } }));
      toast('Snoozed for 30 days.', { undo });
    } catch (e) { toast(e.message || 'Could not snooze finding.', { tone: 'bad' }); }
  };

  return (
    <div className={`insight sev-${item.severity}${compact ? ' compact' : ''}`}>
      <span className="insight-icon"><Icon size={15} /></span>
      <div className="insight-body">
        <div className="insight-title">
          {item.title}
          {showCurrency && <span className="cur-tag">{item.currency}</span>}
        </div>
        <div className="insight-detail">{item.detail}</div>
        <div className="insight-actions">
          {label && (
            <button className="btn small" onClick={act}>{label} <IconArrow size={11} /></button>
          )}
          {(item.severity === 'alert' || item.severity === 'watch') && (
            <button className="link-btn" onClick={snooze} title="Hide for 30 days; back then if it's still true">not now</button>
          )}
        </div>
      </div>
      <button className="insight-x" title="Dismiss until it changes" aria-label="Dismiss" onClick={dismiss}>
        <IconClose size={13} />
      </button>
    </div>
  );
}

/**
 * A filterable list of findings. `data` is the /api/insights response; `kinds`
 * narrows it to the ones that belong where it's drawn.
 */
export function FindingsList({ data, onChanged, onNavigate, kinds = null, currency = null, filters = true, empty, limit, here = null }) {
  const [filter, setFilter] = useState('all');
  const toast = useToast();
  if (!data) return null;
  const pool = data.insights.filter((i) => (!kinds || kinds.has(i.kind)) && (!currency || i.currency === currency));
  const shown = (filter === 'all' ? pool : pool.filter((i) => i.severity === filter)).slice(0, limit || undefined);
  const count = (sev) => pool.filter((i) => i.severity === sev).length;
  const multiCurrency = new Set(pool.map((i) => i.currency)).size > 1;
  const restore = async () => {
    try { onChanged(await api('/insights/restore', { method: 'POST' })); }
    catch (e) { toast(e.message || 'Could not restore findings.', { tone: 'bad' }); }
  };
  const hidden = (data.counts.dismissed || 0) + (data.counts.snoozed || 0);

  return (
    <>
      {filters && pool.length > 3 && (
        <div className="seg" style={{ marginBottom: 10 }}>
          {[
            { k: 'all', label: `All ${pool.length}` },
            { k: 'alert', label: `Attention ${count('alert')}` },
            { k: 'watch', label: `Watch ${count('watch')}` },
            { k: 'good', label: `Good ${count('good')}` },
          ].map((f) => (
            <button key={f.k} className={filter === f.k ? 'active' : ''} onClick={() => setFilter(f.k)}>{f.label}</button>
          ))}
        </div>
      )}
      <div className="insight-list">
        {shown.length ? shown.map((i) => (
          <InsightCard key={i.id} item={i} onChanged={onChanged} onNavigate={onNavigate} showCurrency={multiCurrency} here={here} />
        )) : <Empty>{empty || 'Nothing to report here right now.'}</Empty>}
      </div>
      {filters && hidden > 0 && (
        <p className="hint" style={{ marginTop: 10 }}>
          {hidden} dismissed or snoozed. <button className="link-btn" onClick={restore}>Bring them back</button>
        </p>
      )}
    </>
  );
}
