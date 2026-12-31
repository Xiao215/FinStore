import React, { useState } from 'react';
import { api } from '../api.js';
import { LogoMark } from '../icons.jsx';
import { useToast } from '../toast.jsx';
import { GuideCards, KeyEntry } from './Setup.jsx';

// Full-screen login: shown whenever keys are absent but real data exists.
// The dashboard is unreachable in this state — logged out means logged out.
export default function Login({ onLoggedIn, publicUrl }) {
  const toast = useToast();
  const [showGuide, setShowGuide] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);

  // Nothing is erased until the toast has gone without an Undo (toast.jsx).
  const erase = () => {
    setBusy(true);
    toast('Erasing everything on this server in 10 seconds. Plaid connections are only removed here, not revoked.', {
      ms: 10000,
      tone: 'bad',
      commit: async () => {
        try {
          await api('/reset', { method: 'POST' });
          window.localStorage.clear();
          window.location.reload();
        } catch (e) {
          setMsg(`Erase failed: ${e.message}`);
          setBusy(false);
        }
      },
      undo: () => setBusy(false),
    });
  };

  return (
    <div className="login-wrap">
      <div className="login-col">
        <div className="wordmark login-brand"><LogoMark size={30} /><span>FinStore<i className="dot">.</i></span></div>

        <div className="card">
          <h3>Log in</h3>
          <p style={{ fontSize: 13.5, color: 'var(--ink-2)', lineHeight: 1.7, marginBottom: 12 }}>
            You're logged out. Your data and bank connections are intact — enter the same Plaid
            client_id and secret you used before, and syncing resumes where it left off.
            Each environment keeps its own separate data: <b>production</b> opens your real ledger,{' '}
            <b>sandbox</b> opens a play space with fake banks.
          </p>
          <KeyEntry onConfigured={onLoggedIn} />
        </div>

        <div className="row" style={{ justifyContent: 'center', marginBottom: 18 }}>
          <button className="link-btn" onClick={() => setShowGuide((v) => !v)}>
            {showGuide ? 'Hide the key guide' : 'Where do I find my keys?'}
          </button>
        </div>
        {showGuide && <GuideCards publicUrl={publicUrl} />}

        <div className="row" style={{ justifyContent: 'center', marginTop: 8 }}>
          <button className="link-btn danger" disabled={busy} onClick={erase}>
            Erase all data on this server instead…
          </button>
        </div>
        {msg && <p className="hint" style={{ color: 'var(--bad-text)', textAlign: 'center', marginTop: 8 }}>{msg}</p>}
      </div>
    </div>
  );
}
