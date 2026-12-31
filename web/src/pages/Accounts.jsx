import React, { useEffect, useState } from 'react';
import { Tabs, PageHeader } from '../ui.jsx';
import Sources from '../sources.jsx';
import CsvImport from '../importer.jsx';
import Settings, { AutoSyncCard, ExportCard, SetupChecklist } from '../settings.jsx';
import { AiCard } from '../ai.jsx';
import { ProfileCard } from '../profile.jsx';
import { CategoriesCard } from '../categories.jsx';

// Accounts & data: the plumbing, in one place.
//
// Connections (where the numbers come from) and Settings (how FinStore behaves,
// and how to leave) were two destinations for one kind of visit — the rare one
// where you're configuring rather than looking at money. They share a page so
// the main navigation can be only about money.

const TABS = [
  { key: 'sources', label: 'Sources' },
  { key: 'preferences', label: 'Preferences' },
  { key: 'data', label: 'Your data' },
];

export default function Accounts({ status, args, navSeq, refreshKey, onDataChanged, onNavigate, slots = {} }) {
  const [tab, setTabState] = useState(args?.tab || 'sources');
  useEffect(() => { setTabState(args?.tab || 'sources'); }, [navSeq]); // eslint-disable-line react-hooks/exhaustive-deps
  // The tab is part of the address, so a reload or Back lands on it again.
  // ?reconnect=<item> is a one-shot instruction: Sources opens the bank's
  // sign-in (its effect runs before this one), then the address drops it so a
  // reload or Back doesn't open sign-in again.
  useEffect(() => {
    if (args?.reconnect) onNavigate?.({ page: 'Accounts', params: { tab: args?.tab || 'sources' } }, { replace: true, keepScroll: true });
  }, [navSeq]); // eslint-disable-line react-hooks/exhaustive-deps
  const setTab = (t) => { setTabState(t); onNavigate?.({ page: 'Accounts', params: { tab: t } }, { replace: true, keepScroll: true }); };
  const pureDemo = !!status?.demo;

  return (
    <>
      <PageHeader title="Accounts & data" sub="Sources, preferences and your data"
        tabs={<Tabs variant="page" value={tab} onChange={setTab} options={TABS} />} />

      {tab === 'sources' && (
        <>
          {/* Arriving from Transactions' "Import a CSV" puts the importer first —
              that's the one thing you came here to do. */}
          {args?.import && <CsvImport key={`imp-${navSeq}`} onDataChanged={onDataChanged} defaultAccountId={args.account_id} />}
          <Sources status={status} onDataChanged={onDataChanged} refreshKey={refreshKey}
            reconnect={args?.reconnect ? { itemId: Number(args.reconnect), seq: navSeq } : null}
            importer={args?.import ? null : <CsvImport onDataChanged={onDataChanged} />} />
        </>
      )}

      {tab === 'preferences' && (
        <>
          {/* Who you are decides what shows; the home currency and cash buffer
              are part of it. Asked once at first run, changeable here. */}
          <ProfileCard status={status} onDataChanged={onDataChanged} />
          <CategoriesCard onDataChanged={onDataChanged} />
          {slots.notifications}
          {!pureDemo && <AutoSyncCard />}
          <AiCard />
        </>
      )}

      {tab === 'data' && (
        <>
          {/* The setup checklist's home (Home shows it only at first run). */}
          <SetupChecklist onNavigate={onNavigate} refreshKey={refreshKey} />
          <ExportCard />
          <Settings status={status} />
        </>
      )}
    </>
  );
}
