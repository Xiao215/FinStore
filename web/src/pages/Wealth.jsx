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
import { useI18n } from '../i18n.jsx';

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
  const { t } = useI18n();
  const [data, setData] = useState(null);
  useEffect(() => { api('/insights').then(setData).catch(() => {}); }, [refreshKey]);
  if (!data) return null;
  const mine = data.insights.filter((i) => kinds.has(i.kind) && (!currency || i.currency === currency));
  if (!mine.length) return null;
  return (
    <div className="card">
      <h3>{t('wealth.worthKnowing')}</h3>
      <FindingsList data={data} kinds={kinds} currency={currency} filters={false} onChanged={setData} onNavigate={onNavigate}
        here={(to) => to.page === 'Wealth' && to.params.tab === tab} />
    </div>
  );
}

export default function Wealth({ refreshKey, status, features: given, currency, args, onNavigate, onDataChanged }) {
  const { t } = useI18n();
  const tab = TABS.some((x) => x.key === args?.tab) ? args.tab : 'networth';
  const account = args?.account ? String(args.account) : null;
  const go = (params, opts) => onNavigate({ page: 'Wealth', params }, opts);
  const setTab = (next) => go({ tab: next }, { replace: true, keepScroll: true });
  const openAccount = (id) => go({ tab: 'networth', account: id });
  const features = given || fallbackFeatures(status);
  const tabs = TABS
    .filter((x) => x.key !== 'debt' || features.debt || tab === 'debt')
    .filter((x) => x.key !== 'equity' || features.equity || tab === 'equity')
    .map((x) => ({ key: x.key, label: t(`wealth.tab.${x.key}`) }));
  const multi = !!features.multiCurrency;

  if (account) {
    return (
      <>
        <PageHeader title={t('wealth.title')} />
        <AccountPage id={account} refreshKey={refreshKey} onNavigate={onNavigate} onDataChanged={onDataChanged}
          onBack={() => go({ tab: 'networth' })} />
      </>
    );
  }

  return (
    <>
      <PageHeader title={t('wealth.title')} sub={t('wealth.sub')}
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
