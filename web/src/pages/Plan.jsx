import React, { useEffect, useState } from 'react';
import { api } from '../api.js';
import { Tabs, Empty, PageHeader } from '../ui.jsx';
import { GoalsSection } from './Goals.jsx';
import Retirement from '../retirement.jsx';
import RegisteredRoom from '../registered.jsx';
import TaxHelper from '../tax.jsx';
import { FindingsList, TAX_KINDS } from '../findings.jsx';
import { fallbackFeatures } from '../profile.jsx';
import { PLAN_TABS } from '../routes.js';

// Plan: what you're aiming at and what the year asks of you. Goals, the
// contribution room of the plans in your profile, and the tax season's
// checklist and dates. ?tab= is goals, room or tax.

const LABELS = { goals: 'Goals', room: 'Contribution room', tax: 'Tax season' };

function RoomFindings({ refreshKey, onNavigate }) {
  const [data, setData] = useState(null);
  useEffect(() => { api('/insights').then(setData).catch(() => {}); }, [refreshKey]);
  if (!data || !data.insights.some((i) => TAX_KINDS.has(i.kind))) return null;
  return (
    <div className="card">
      <h3>Worth knowing</h3>
      <FindingsList data={data} kinds={TAX_KINDS} filters={false} onChanged={setData} onNavigate={onNavigate}
        here={(to) => to.page === 'Plan' && to.params.tab === 'room'} />
    </div>
  );
}

export default function Plan({ refreshKey, status, features: given, currency, args, onNavigate, onDataChanged }) {
  const features = given || fallbackFeatures(status);
  const hasRoom = !!(features.usRetirement || features.caRegistered);
  const hasTax = (features.taxCountries || []).length > 0 || features.usTax || features.caTax;
  const asked = PLAN_TABS.includes(args?.tab) ? args.tab : 'goals';
  // A tab the profile doesn't call for is hidden, but a link straight to it
  // still opens it.
  const tabs = PLAN_TABS
    .filter((k) => k === 'goals' || k === asked || (k === 'room' ? hasRoom : hasTax))
    .map((key) => ({ key, label: LABELS[key] }));
  const tab = asked;
  const setTab = (t) => onNavigate({ page: 'Plan', params: { tab: t } }, { replace: true, keepScroll: true });

  return (
    <>
      <PageHeader title="Plan" sub="Goals, contribution room and tax season"
        tabs={tabs.length > 1 ? <Tabs variant="page" value={tab} onChange={setTab} options={tabs} /> : null} />

      {tab === 'goals' && <GoalsSection currency={currency} refreshKey={refreshKey} />}

      {tab === 'room' && (
        <>
          <RoomFindings refreshKey={refreshKey} onNavigate={onNavigate} />
          {/* US room for a US filer, Canadian room for a Canadian one, whatever
              currency their accounts are in. */}
          {features.usRetirement && <Retirement key={`r-${refreshKey}`} onDataChanged={onDataChanged} />}
          {features.caRegistered && <RegisteredRoom key={`cra-${refreshKey}`} refreshKey={refreshKey} onDataChanged={onDataChanged} />}
          {!hasRoom && (
            <div className="card">
              <Empty action={<button className="btn" onClick={() => onNavigate({ page: 'Accounts', params: { tab: 'preferences' } })}>Edit your profile</button>}>
                No contribution room to track for the countries in your profile.
              </Empty>
            </div>
          )}
        </>
      )}

      {tab === 'tax' && <TaxHelper refreshKey={refreshKey} features={features} onNavigate={onNavigate} />}
    </>
  );
}
