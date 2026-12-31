import React, { useEffect, useState } from 'react';
import { Tabs, PageHeader } from '../ui.jsx';
import Sources from '../sources.jsx';
import CsvImport from '../importer.jsx';
import Settings, { AppSettingsCard, AutoSyncCard, ExportCard, SetupChecklist } from '../settings.jsx';
import { AiCard } from '../ai.jsx';
import { ProfileCard } from '../profile.jsx';
import { CategoriesCard } from '../categories.jsx';
import { useI18n } from '../i18n.jsx';

// Accounts & settings: bank sources, app settings (language, theme, profile,
// categories, notifications, auto-sync, AI), and local data/account controls.

export default function Accounts({ status, args, navSeq, refreshKey, onDataChanged, onNavigate, slots = {}, privacy, onTogglePrivacy }) {
  const { t } = useI18n();
  const [tab, setTabState] = useState(args?.tab || 'sources');
  useEffect(() => { setTabState(args?.tab || 'sources'); }, [navSeq]); // eslint-disable-line react-hooks/exhaustive-deps
  // The tab is part of the address, so a reload or Back lands on it again.
  // ?reconnect=<item> is a one-shot instruction: Sources opens the bank's
  // sign-in (its effect runs before this one), then the address drops it so a
  // reload or Back doesn't open sign-in again.
  useEffect(() => {
    if (args?.reconnect) onNavigate?.({ page: 'Accounts', params: { tab: args?.tab || 'sources' } }, { replace: true, keepScroll: true });
  }, [navSeq]); // eslint-disable-line react-hooks/exhaustive-deps
  const setTab = (next) => { setTabState(next); onNavigate?.({ page: 'Accounts', params: { tab: next } }, { replace: true, keepScroll: true }); };
  const pureDemo = !!status?.demo;

  const tabs = [
    { key: 'sources', label: t('accounts.tab.sources') },
    { key: 'preferences', label: t('accounts.tab.preferences') },
    { key: 'data', label: t('accounts.tab.data') },
  ];

  return (
    <>
      <PageHeader title={t('accounts.title')} sub={t('accounts.sub')}
        tabs={<Tabs variant="page" value={tab} onChange={setTab} options={tabs} />} />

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
          <AppSettingsCard onDataChanged={onDataChanged} privacy={privacy} onTogglePrivacy={onTogglePrivacy} />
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
