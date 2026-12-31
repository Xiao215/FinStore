import React, { useEffect, useState } from 'react';
import { api } from '../api.js';
import { Tabs, PageHeader } from '../ui.jsx';
import NetWorth from '../networth.jsx';
import Investments from '../investments.jsx';
import AccountPage from '../account.jsx';
import Debt from '../debt.jsx';
import Equity from '../equity.jsx';
import { FindingsList, DEBT_KINDS } from '../findings.jsx';
import { fallbackFeatures } from '../profile.jsx';

// Wealth: am I getting richer?
//
// Net worth (every account, each with its own page), investments, and — only
// for someone carrying interest-bearing debt — the way out of it. Tax and
// contribution room moved to Plan.

const TABS = [
  { key: 'networth', label: 'Net worth' },
  { key: 'investments', label: 'Investments' },
  { key: 'equity', label: 'Equity' },
  { key: 'debt', label: 'Debt' },
];

function Findings({ kinds, refreshKey, onNavigate, currency, tab }) {
  const [data, setData] = useState(null);
  useEffect(() => { api('/insights').then(setData).catch(() => {}); }, [refreshKey]);
  if (!data) return null;
  const mine = data.insights.filter((i) => kinds.has(i.kind) && (!currency || i.currency === currency));
  if (!mine.length) return null;
  return (
    <div className="card">
      <h3>Worth knowing</h3>
      <FindingsList data={data} kinds={kinds} currency={currency} filters={false} onChanged={setData} onNavigate={onNavigate}
        here={(to) => to.page === 'Wealth' && to.params.tab === tab} />
    </div>
  );
}

export default function Wealth({ refreshKey, status, features: given, currency, args, onNavigate, onDataChanged }) {
  const tab = TABS.some((t) => t.key === args?.tab) ? args.tab : 'networth';
  const account = args?.account ? String(args.account) : null;
  const go = (params, opts) => onNavigate({ page: 'Wealth', params }, opts);
  const setTab = (t) => go({ tab: t }, { replace: true, keepScroll: true });
  // An account page is its own address, so Back returns to the list.
  const openAccount = (id) => go({ tab: 'networth', account: id });
  // The profile decides what shows (Settings → About you).
  const features = given || fallbackFeatures(status);
  // The Debt tab is for a loan or a card balance carried. A link straight to it
  // (a finding) still opens it.
  const tabs = TABS.filter((t) => t.key !== 'debt' || features.debt || tab === 'debt')
    // Equity: employer stock or unvested shares held, or a grant entered.
    .filter((t) => t.key !== 'equity' || features.equity || tab === 'equity');
  // Currency names and exchange rates only for someone holding more than one.
  const multi = !!features.multiCurrency;

  if (account) {
    return (
      <>
        <PageHeader title="Wealth" />
        <AccountPage id={account} refreshKey={refreshKey} onNavigate={onNavigate} onDataChanged={onDataChanged}
          onBack={() => go({ tab: 'networth' })} />
      </>
    );
  }

  return (
    <>
      <PageHeader title="Wealth" sub="What you own and owe, and how it's growing"
        tabs={<Tabs variant="page" value={tab} onChange={setTab} options={tabs} />} />

      {tab === 'networth' && <NetWorth refreshKey={refreshKey} currency={currency} multi={multi} onNavigate={onNavigate} onOpenAccount={openAccount} />}

      {tab === 'investments' && <Investments refreshKey={refreshKey} currency={currency} multi={multi} onOpenAccount={openAccount} />}

      {tab === 'equity' && <Equity refreshKey={refreshKey} multi={multi} onDataChanged={onDataChanged} />}

      {tab === 'debt' && (
        <>
          <Findings kinds={DEBT_KINDS} tab="debt" currency={currency} refreshKey={refreshKey} onNavigate={onNavigate} />
          <Debt key={`d-${currency}`} currency={currency} multi={multi} refreshKey={refreshKey} />
        </>
      )}
    </>
  );
}
