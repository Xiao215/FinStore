import React, { useEffect, useState } from 'react';
import { usePlaidLink } from 'react-plaid-link';
import { api } from './api.js';
import { InstLogo } from './icons.jsx';
import ManualAccounts from './manual.jsx';
import { fmtAgo, Empty, Info } from './ui.jsx';
import { useToast } from './toast.jsx';
import { useI18n } from './i18n.jsx';

const LINK_KEY = 'finstore_link';

// OAuth banks (Chase, Capital One, …) navigate the whole page to the bank and
// then back to FinStore's address with ?oauth_state_id=…. Link must be
// re-created with the ORIGINAL link_token plus receivedRedirectUri to finish,
// so the token — and, when repairing, which institution it was for — is kept in
// localStorage while the page is away.
const readPending = () => {
  try { return JSON.parse(window.localStorage.getItem(LINK_KEY) || 'null'); } catch { return null; }
};
const writePending = (v) => {
  try { if (v) window.localStorage.setItem(LINK_KEY, JSON.stringify(v)); else window.localStorage.removeItem(LINK_KEY); } catch { /* private window */ }
};

function LinkLauncher({ token, receivedRedirectUri, onSuccess, onDone }) {
  const { open, ready } = usePlaidLink({
    token,
    receivedRedirectUri,
    onSuccess: (public_token, metadata) => onSuccess(public_token, metadata),
    onExit: onDone,
  });
  useEffect(() => { if (ready) open(); }, [ready, open]);
  return null;
}

// What an institution's sync state means for the person, in words and a tone.
function statusLine(it) {
  if (it.status === 'ok') return null;
  if (it.status === 'disconnected') return { tone: 'muted', text: 'Disconnected — history kept. Reconnect to start syncing again.', fix: true };
  if (it.status === 'reauth') return { tone: 'err', text: 'Sign in again to keep syncing', fix: true };
  if (it.status === 'retrying') {
    const next = it.next_retry_at ? new Date(it.next_retry_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : null;
    return { tone: 'warn', text: `${it.status_detail || 'Temporarily unavailable.'}${next ? ` Next try ${next}.` : ''}`, fix: false };
  }
  return { tone: 'err', text: it.status_detail || 'Sync failed.', fix: true };
}

export default function Sources({ status, onDataChanged, importer, refreshKey, reconnect }) {
  const { t } = useI18n();
  const toast = useToast();
  const [items, setItems] = useState([]);
  // Institutions waiting behind an Undo toast: hidden from the list until the
  // toast goes and the server has done it, or back if Undo was pressed.
  const [leaving, setLeaving] = useState(() => new Set());
  const hold = (id, on) => setLeaving((s) => { const n = new Set(s); if (on) n.add(id); else n.delete(id); return n; });
  // itemId: repairing that item in place (update mode). replaces: a fresh link
  // that takes that item over, because there was nothing left to repair.
  const [link, setLink] = useState(null); // { token, itemId?, replaces?, redirectUri? }
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);

  // The manual institution has its own card below — it isn't a connection, and a
  // Remove button next to it would offer to delete everything you typed by hand.
  const loadItems = () => api('/items').then((rows) => setItems(rows.filter((r) => !r.is_manual))).catch((e) => setMsg(e.message));
  useEffect(() => { loadItems(); }, [refreshKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Returning from an OAuth bank: resume Link with the token stashed on the way out.
  useEffect(() => {
    if (!window.location.search.includes('oauth_state_id')) return;
    const pending = readPending();
    if (pending?.token) {
      setLink({ ...pending, redirectUri: window.location.href });
      setMsg('Finishing bank sign-in…');
    } else {
      setMsg('Sign-in came back but the session had expired — try again.');
      window.history.replaceState(window.history.state, '', window.location.pathname);
    }
  }, []);

  const clearOauthState = () => {
    writePending(null);
    if (window.location.search.includes('oauth_state_id')) window.history.replaceState(window.history.state, '', window.location.pathname);
  };

  const start = async (itemId = null) => {
    setMsg(null);
    try {
      const r = await api('/plaid/link_token', { method: 'POST', body: itemId ? { itemId } : {} });
      const pending = { token: r.link_token, itemId: r.mode === 'update' ? r.itemId : null, replaces: r.replaces ?? null };
      writePending(pending);
      setLink(pending);
    } catch (e) {
      setMsg(e.message);
    }
  };

  // Another page asked to repair one institution (a finding's Reconnect button).
  useEffect(() => { if (reconnect?.itemId) start(reconnect.itemId); }, [reconnect?.seq]); // eslint-disable-line react-hooks/exhaustive-deps

  const onLinkSuccess = async (public_token, metadata) => {
    const itemId = link?.itemId;
    const replaces = link?.replaces;
    setLink(null);
    clearOauthState();
    setBusy(true);
    try {
      if (itemId) {
        await api('/plaid/reconnected', { method: 'POST', body: { itemId } });
        setMsg(`${metadata.institution?.name || 'Institution'} is reconnected.`);
      } else {
        const r = await api('/plaid/exchange', { method: 'POST', body: { public_token, institution: metadata.institution, replaces } });
        const name = metadata.institution?.name || 'Institution';
        setMsg(r.relinked
          ? `${name} is linked again; ${r.carriedAccounts} account${r.carriedAccounts === 1 ? '' : 's'} kept ${r.carriedAccounts === 1 ? 'its' : 'their'} history.`
          : `Connected ${name}.`);
      }
      await loadItems();
      onDataChanged();
    } catch (e) {
      setMsg(e.code === 'ALREADY_LINKED' ? e.message : `Connect failed: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };

  // Neither asks first. Each waits behind a toast with Undo and runs only once
  // the toast has gone: the server can't put back a removed institution's
  // history, and a disconnect needs the bank's sign-in to undo.
  const later = (item, message, run, failed) => {
    hold(item.id, true);
    toast(message, {
      tone: 'bad',
      commit: async () => {
        try {
          await run();
          await loadItems();
          onDataChanged();
        } catch (e) {
          setMsg(`${failed}: ${e.message}`);
          toast(`${failed}: ${e.message}`, { tone: 'bad' });
        } finally {
          hold(item.id, false);
        }
      },
      undo: () => hold(item.id, false),
    });
  };

  const disconnect = (item) => later(item,
    `Disconnecting ${item.institution_name}. Its history stays; its accounts stop counting toward net worth.`,
    () => api(`/items/${item.id}/disconnect`, { method: 'POST' }), 'Disconnect failed');

  const remove = (item) => later(item,
    `Removing ${item.institution_name} and everything it brought in.`,
    () => api(`/items/${item.id}`, { method: 'DELETE' }), 'Remove failed');

  const sync = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api('/sync', { method: 'POST' });
      const failed = r.results?.filter((x) => !x.ok) || [];
      setMsg(r.demo ? 'Demo data refreshed.' : failed.length ? `${failed.length} of ${r.results.length} couldn't sync — see below.` : 'All institutions synced.');
      await loadItems();
      onDataChanged();
    } catch (e) {
      setMsg(`Sync failed: ${e.message}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {status?.demo && (
        <div className="card">
          <h3>Demo data</h3>
          <p style={{ fontSize: 13.5, color: 'var(--ink-2)', lineHeight: 1.6 }}>
            <b>Set up real accounts</b>, in the banner above, walks through getting free Plaid keys.
          </p>
        </div>
      )}

      <div className="row" style={{ marginBottom: 14 }}>
        <button className="btn primary" onClick={() => start()} disabled={busy || status?.demo}>{t('sources.connect')}</button>
        <button className="btn" onClick={sync} disabled={busy}>{busy ? t('sources.working') : t('sources.syncNow')}</button>
        {msg && <span className="hint" role="status">{msg}</span>}
      </div>

      {link && (
        <LinkLauncher
          token={link.token}
          receivedRedirectUri={link.redirectUri || undefined}
          onSuccess={onLinkSuccess}
          onDone={() => { setLink(null); clearOauthState(); }}
        />
      )}

      <div className="card">
        <h3>
          {t('sources.linkedTitle')}
          <Info>Disconnect stops syncing and keeps the history. Remove deletes the institution and everything it brought in.</Info>
        </h3>
        {items.filter((it) => !leaving.has(it.id)).map((it) => {
          const st = statusLine(it);
          return (
            <div className="acct-row" key={it.id}>
              <span className="row" style={{ gap: 10, minWidth: 0 }}>
                <InstLogo name={it.institution_name} logo={it.logo} color={it.primary_color} size={28} />
                <span style={{ minWidth: 0 }}>
                  <span className="name">{it.institution_name}</span>
                  <span className="sub">
                    {it.account_count} account{it.account_count === 1 ? '' : 's'}
                    {it.is_demo ? ' · demo' : ''} · last synced {fmtAgo(it.last_sync)}
                  </span>
                  {st && <span className={`sync-note ${st.tone}`}>{st.text}</span>}
                </span>
              </span>
              <span className="row" style={{ gap: 6, flexShrink: 0 }}>
                {st?.fix && !it.is_demo && <button className="btn primary small" onClick={() => start(it.id)} disabled={busy}>Reconnect</button>}
                {!it.is_demo && it.status !== 'disconnected' && (
                  <button className="btn small" onClick={() => disconnect(it)} title="Stop syncing, keep the history">Disconnect</button>
                )}
                <button className="btn small" onClick={() => remove(it)} title="Delete it and everything it brought in">Remove</button>
              </span>
            </div>
          );
        })}
        {!items.filter((it) => !leaving.has(it.id)).length && <Empty>Nothing connected yet.</Empty>}
      </div>

      {/* CSV import sits with the other ways money gets in — for the bank
          Plaid can't reach, a file is the connection. */}
      {importer}

      <ManualAccounts onDataChanged={onDataChanged} refreshKey={refreshKey} />

    </>
  );
}
