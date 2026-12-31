import React, { useEffect, useState } from 'react';
import { api } from './api.js';
import Select from './select.jsx';
import { fmtAgo, parseUtc, ErrorState, Loading, ProgressBar, Info } from './ui.jsx';
import { useToast } from './toast.jsx';
import { IconArrow, IconCheck } from './icons.jsx';
import { useI18n, LANGUAGES, THEMES } from './i18n.jsx';

const P = { fontSize: 13.5, color: 'var(--ink-2)', lineHeight: 1.7 };

function InfoRow({ label, children }) {
  return (
    <div className="row" style={{ justifyContent: 'space-between', padding: '7px 0', borderBottom: '1px solid var(--border)' }}>
      <span style={{ fontSize: 13, color: 'var(--muted)' }}>{label}</span>
      <span style={{ fontSize: 13.5 }}>{children}</span>
    </div>
  );
}

const HOURS = Array.from({ length: 24 }, (_, h) => ({
  value: h,
  label: h === 0 ? '12:00 AM' : h < 12 ? `${h}:00 AM` : h === 12 ? '12:00 PM' : `${h - 12}:00 PM`,
}));

const when = (iso) => (iso ? new Date(iso).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'never');

// App-wide preferences: language, appearance (light/dark/system), and privacy.
// Saved immediately to localStorage and persisted to the FinStore server.
export function AppSettingsCard({ onDataChanged, privacy = false, onTogglePrivacy }) {
  const { lang, setLang, theme, setTheme, t } = useI18n();
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  const savePref = async (patch, applyLocal) => {
    applyLocal();
    setBusy(true);
    try {
      await api('/prefs', { method: 'PUT', body: patch });
      onDataChanged?.();
    } catch (e) {
      toast(e.message || 'Could not save setting.', { tone: 'bad' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card">
      <h3>
        {t('settings.app.title')}
        <Info>{t('settings.app.info')}</Info>
      </h3>
      <div className="acct-row" style={{ alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <span>
          <span className="name">{t('settings.app.language')}</span>
          <span className="sub">{t('settings.app.languageHint')}</span>
        </span>
        <div className="seg" role="group" aria-label={t('settings.app.language')}>
          {LANGUAGES.map((l) => (
            <button key={l.key} type="button" disabled={busy} className={lang === l.key ? 'active' : ''}
              onClick={() => { if (lang !== l.key) savePref({ language: l.key }, () => setLang(l.key)); }}>
              {l.label}
            </button>
          ))}
        </div>
      </div>

      <div className="acct-row" style={{ alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <span>
          <span className="name">{t('settings.app.appearance')}</span>
          <span className="sub">{t('settings.app.appearanceHint')}</span>
        </span>
        <div className="seg" role="group" aria-label={t('settings.app.appearance')}>
          {THEMES.map((k) => (
            <button key={k} type="button" disabled={busy} className={theme === k ? 'active' : ''}
              onClick={() => { if (theme !== k) savePref({ theme: k }, () => setTheme(k)); }}>
              {t(`settings.app.theme.${k}`)}
            </button>
          ))}
        </div>
      </div>

      {onTogglePrivacy && (
        <div className="acct-row" style={{ alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <span>
            <span className="name">{t('settings.app.privacy')}</span>
            <span className="sub">{t('settings.app.privacyHint')}</span>
          </span>
          <div className="seg" role="group" aria-label={t('settings.app.privacy')}>
            <button type="button" className={!privacy ? 'active' : ''} onClick={() => onTogglePrivacy(false)}>{t('shell.off')}</button>
            <button type="button" className={privacy ? 'active' : ''} onClick={() => onTogglePrivacy(true)}>{t('shell.on')}</button>
          </div>
        </div>
      )}
    </div>
  );
}

// Daily background sync — server-side scheduler; this card is just its dial.
export function AutoSyncCard() {
  const { t } = useI18n();
  const toast = useToast();
  const [as, setAs] = useState(null);
  const [error, setError] = useState(null);

  const load = () => { setError(null); api('/autosync').then(setAs).catch(setError); };
  useEffect(load, []);
  const save = async (patch) => {
    try { setAs(await api('/autosync', { method: 'POST', body: patch })); }
    catch (e) { toast(e.message || 'Could not update automatic sync.', { tone: 'bad' }); }
  };

  if (error) return <div className="card"><h3>{t('data.autoSync')}</h3><ErrorState what={t('data.autoSync')} error={error} onRetry={load} /></div>;
  if (!as) return <div className="card"><h3>{t('data.autoSync')}</h3><Loading /></div>;
  return (
    <div className="card">
      <h3>
        {t('data.autoSync')}
        <Info>
          Fetches balances and transactions once a day; each day's snapshot is what builds net-worth
          history. A missed time catches up when FinStore next runs, and a failed run retries every
          minute. Plaid bills per institution per month, not per sync.
        </Info>
      </h3>
      <div className="row" style={{ gap: 14, alignItems: 'center', margin: '10px 0 4px' }}>
        <div className="seg">
          <button className={as.enabled ? 'active' : ''} onClick={() => save({ enabled: true })}>{t('shell.on')}</button>
          <button className={!as.enabled ? 'active' : ''} onClick={() => save({ enabled: false })}>{t('shell.off')}</button>
        </div>
        {as.enabled && (
          <>
            <span style={{ fontSize: 13.5, color: 'var(--ink-2)' }}>{t('data.everyDayAt')}</span>
            <Select value={as.hour} options={HOURS} minWidth={110} onChange={(hour) => save({ hour })} />
          </>
        )}
      </div>
      {as.enabled && (
        <>
          <InfoRow label={t('data.nextSync')}>{as.overdue ? 'within a minute — catching up' : when(as.nextRun)}</InfoRow>
          <InfoRow label={t('data.lastRun')}>
            {as.lastResult
              ? `${when(as.lastResult.at)} · ${as.lastResult.ok ? `${as.lastResult.synced} institution${as.lastResult.synced === 1 ? '' : 's'} ok` : (as.lastResult.error || `${as.lastResult.errors?.length} failed`)}${as.lastResult.auto ? '' : ' (manual)'}`
              : t('data.noneYet')}
          </InfoRow>
        </>
      )}
    </div>
  );
}

const TABLE_LABELS = {
  transactions: 'Transactions',
  accounts: 'Accounts & balances',
  holdings: 'Investment holdings',
  balances: 'Daily balance history',
  investment_transactions: 'Investment transactions',
};

// Your data, in files anything can read. The point of a self-hosted ledger is
// that leaving is always possible; a download button is what makes that true
// rather than merely stated.
export function ExportCard() {
  const { t } = useI18n();
  const [tables, setTables] = useState(null);
  useEffect(() => { api('/export').then((d) => setTables(d.tables)).catch(() => setTables([])); }, []);
  if (!tables) return null;
  const withRows = tables.filter((t) => t.rows > 0);
  if (!withRows.length) return null;

  return (
    <div className="card">
      <h3>
        {t('data.export')}
        <Info>
          CSV opens in any spreadsheet; the JSON file holds everything, for a backup. It leaves out bank
          access tokens: those are credentials, and a backup file shouldn't be able to reach your accounts.
        </Info>
      </h3>
      <div className="row" style={{ flexWrap: 'wrap', gap: 8, marginTop: 12 }}>
        {withRows.map((tb) => (
          <a className="btn" key={tb.name} href={`/api/export/${tb.name}.csv`} download>
            {TABLE_LABELS[tb.name] || tb.name}
            <span style={{ color: 'var(--muted)', marginLeft: 6 }}>{tb.rows.toLocaleString()}</span>
          </a>
        ))}
        <a className="btn primary" href="/api/export/all.json" download>{t('data.exportAll')}</a>
      </div>
    </div>
  );
}

// "Finish setting up": the inputs no bank feed carries, in one list. Each item
// is complete because the data now exists, so it ticks itself when you come
// back from entering the APR, not because you clicked a box. It lives here, in
// Settings → Your data; Home shows it only at first run (`onHome`, server
// checklist.js), with "Finish later" to send it here.
export function SetupChecklist({ onNavigate, onHome = false, refreshKey }) {
  const toast = useToast();
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const load = () => { setError(null); api('/checklist').then(setData).catch(setError); };
  useEffect(load, [refreshKey]); // eslint-disable-line react-hooks/exhaustive-deps

  if (onHome && (!data || !data.onHome)) return null;
  if (error) return <div className="card"><h3>Finish setting up</h3><ErrorState what="The setup list" error={error} onRetry={load} /></div>;
  if (!data) return <div className="card"><h3>Finish setting up</h3><Loading /></div>;

  const open = data.items.filter((i) => !i.done && !i.skipped);
  const done = data.items.filter((i) => i.done);
  const skip = async (key) => {
    try {
      setData(await api('/checklist/skip', { method: 'POST', body: { key, skip: true } }));
      toast('Skipped.', {
        undo: async () => {
          try { setData(await api('/checklist/skip', { method: 'POST', body: { key, skip: false } })); }
          catch (e) { toast(e.message || 'Could not restore checklist item.', { tone: 'bad' }); }
        },
      });
    } catch (e) { toast(e.message || 'Could not skip item.', { tone: 'bad' }); }
  };
  const later = async () => {
    try {
      setData(await api('/checklist/home', { method: 'POST', body: { hidden: true } }));
      toast('It\'s in Accounts & data → Your data.', {
        undo: async () => {
          try { setData(await api('/checklist/home', { method: 'POST', body: { hidden: false } })); }
          catch (e) { toast(e.message || 'Could not restore checklist.', { tone: 'bad' }); }
        },
      });
    } catch (e) { toast(e.message || 'Could not hide checklist.', { tone: 'bad' }); }
  };
  const bringBack = async (key) => {
    try { setData(await api('/checklist/skip', { method: 'POST', body: { key, skip: false } })); }
    catch (e) { toast(e.message || 'Could not restore checklist item.', { tone: 'bad' }); }
  };
  const skippedItems = data.items.filter((i) => i.skipped && !i.done);

  return (
    <div className="card checklist">
      <div className="row spread" style={{ alignItems: 'baseline' }}>
        <h3 style={{ marginBottom: 0 }}>
          Finish setting up
          <Info>A few numbers no bank sends. Each one makes another part of FinStore start answering.</Info>
        </h3>
        <span className="hint">{done.length} of {data.total} done</span>
      </div>
      <ProgressBar pct={(done.length / Math.max(1, data.total)) * 100} tone="good" height={5} />
      {!open.length && <p className="hint" style={{ marginTop: 10 }}>Nothing left to set up.</p>}
      {open.map((it) => (
        <div className="check-row" key={it.key}>
          <span className="check-box" aria-hidden="true" />
          <span className="check-text">
            <span className="name">{it.label}</span>
            <span className="sub">{it.why}</span>
          </span>
          <span className="row" style={{ gap: 8, flexShrink: 0 }}>
            {it.skippable && <button className="link-btn" onClick={() => skip(it.key)}>skip</button>}
            <button className="btn small" onClick={() => onNavigate?.(it.action)}>Do it <IconArrow size={11} /></button>
          </span>
        </div>
      ))}
      {done.length > 0 && (
        <div className="check-done">
          {done.map((i) => <span key={i.key} className="done-pill"><IconCheck size={11} /> {i.label}</span>)}
        </div>
      )}
      {onHome ? (
        <div style={{ marginTop: 10 }}><button className="link-btn" onClick={later}>Finish later</button></div>
      ) : skippedItems.length > 0 && (
        <p className="hint" style={{ marginTop: 10 }}>
          Skipped: {skippedItems.map((i) => i.label).join(', ')}.{' '}
          {skippedItems.map((i) => (
            <button key={i.key} className="link-btn" onClick={() => bringBack(i.key)}>
              bring back “{i.label}”
            </button>
          ))}
        </p>
      )}
    </div>
  );
}

// Who's logged in, and the two ways out: log out (keep everything) or erase.
// Neither asks "are you sure?": each waits behind a toast with Undo, and only
// runs once the toast has gone (toast.jsx).
export default function Settings({ status }) {
  const { t } = useI18n();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);

  // Logged out never reaches this page — App swaps the whole shell for the login screen.
  const pureDemo = !!status?.demo;

  const later = (message, run, ms = 7000) => {
    setBusy(true);
    setMsg(null);
    toast(message, { ms, tone: 'bad', commit: run, undo: () => setBusy(false) });
  };

  const logout = () => later('Logging out in a few seconds. Your data and bank connections are kept.', async () => {
    try {
      await api('/logout', { method: 'POST' });
      window.location.reload(); // status.loggedOut now → App renders the login screen
    } catch (e) {
      setMsg(`Log out failed: ${e.message}`);
      toast(`Log out failed: ${e.message}`, { tone: 'bad' });
      setBusy(false);
    }
  });

  const erase = (message) => later(message, async () => {
    try {
      await api('/reset', { method: 'POST' });
      window.localStorage.clear();
      window.location.reload();
    } catch (e) {
      setMsg(`Erase failed: ${e.message}`);
      toast(`Erase failed: ${e.message}`, { tone: 'bad' });
      setBusy(false);
    }
  }, 10000);

  const server = status?.deployment?.publicUrl;
  return (
    <>
      <div className="card">
        <h3>
          {t('data.account')}
          <Info>
            FinStore runs on your own server{server ? ` at ${server}` : ''}. Nothing leaves it except the calls
            to Plaid that fetch your data, and AI requests if you switch AI on. Plaid keys and bank tokens are
            stored there in files only FinStore's own user can read. Bank passwords are typed on the bank's
            own pages and never seen.
          </Info>
        </h3>
        <InfoRow label={t('data.status')}>
          {pureDemo ? t('data.statusDemo') : t('data.statusLoggedIn', { mode: status?.mode })}
        </InfoRow>
        {status?.clientId && <InfoRow label="Plaid client_id">{status.clientId}</InfoRow>}
        <InfoRow label={t('data.linkedInstitutions')}>{pureDemo ? t('data.demoInstitutions') : (status?.realItemCount ?? 0)}</InfoRow>
        {status?.deployment?.hosted && (
          <InfoRow label="Server">
            release {status.deployment.release} · started {fmtAgo(status.deployment.startedAt.replace('T', ' ').replace(/\.\d+Z$/, ''))}
          </InfoRow>
        )}
        <InfoRow label={t('data.lastBackup')}>
          {status?.lastBackup ? fmtAgo(status.lastBackup.replace('T', ' ').replace('Z', '')) : t('data.noneYet')}
          {status?.backupOverdue ? ' — the nightly copy is overdue: check the server\'s disk and logs' : ''}
        </InfoRow>
        {status?.deployment?.hosted && (
          <InfoRow label="Off-device backup">
            {status.offsite ? fmtAgo(status.offsite.at.replace('T', ' ').replace(/\.\d+Z$/, '')) : t('data.never')}
            {status.offsiteOverdue ? ' — run scripts/install-backup-pull.sh on your backup machine; until then the only copies are on this server' : ''}
          </InfoRow>
        )}
        <InfoRow label={t('data.lastSync')}>{status?.lastSync ? `${fmtAgo(status.lastSync)} · ${parseUtc(status.lastSync).toLocaleString()}` : t('data.never')}</InfoRow>
      </div>

      <div className="card">
        <h3>
          {t('data.logOut')}
          {!pureDemo && (
            <Info>
              Removes your Plaid keys from the server and pauses syncing. Accounts, history and
              transactions stay, and so do your connections at Plaid; logging back in with the same keys
              picks up where you left off.
            </Info>
          )}
        </h3>
        {pureDemo ? (
          <p style={P}>{t('data.logOutDemo')}</p>
        ) : (
          <button className="btn" disabled={busy} onClick={logout}>{t('data.logOutBtn')}</button>
        )}
      </div>

      {/* Danger framing only where there's real danger: production holds real bank
          connections; sandbox and demo are consequence-free playgrounds. */}
      {!pureDemo && status?.mode === 'production' ? (
        <div className="card danger-zone">
          <h3>{t('data.eraseProd')}</h3>
          <p style={P}>
            Revokes your bank connections at Plaid, deletes all production data, its backups on the server,
            and your keys. Sandbox data is untouched. Copies already pulled off the server are yours to delete.
          </p>
          <button className="btn danger" disabled={busy}
            onClick={() => erase('Erasing production data in 10 seconds: connections revoked, data and backups deleted.')}>
            {t('data.eraseProd')}
          </button>
        </div>
      ) : (
        <div className="card">
          <h3>{t('data.startFresh')}</h3>
          <p style={P}>
            {pureDemo
              ? 'Clears the demo data and returns to the setup wizard.'
              : 'Unlinks the test banks, clears the sandbox database and logs you out of it. Production data is untouched.'}
          </p>
          <button className="btn" disabled={busy}
            onClick={() => erase(pureDemo ? 'Resetting demo data in a few seconds.' : 'Resetting the sandbox in a few seconds.')}>
            {pureDemo ? t('data.resetDemo') : t('data.resetSandbox')}
          </button>
        </div>
      )}
      {msg && <p className="hint" style={{ color: 'var(--bad-text)', marginTop: 8 }}>{msg}</p>}
    </>
  );
}
