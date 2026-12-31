import React, { useState } from 'react';
import { api } from '../api.js';

const S = { fontSize: 13.5, color: 'var(--ink-2)', lineHeight: 1.7 };

// The address FinStore is configured to be reached at (FINSTORE_PUBLIC_URL,
// from /api/status), which is what Plaid sends OAuth banks back to. The
// browser's own address is only a fallback for a server too old to say.
const addressOf = (publicUrl) => (publicUrl || window.location.origin).replace(/\/+$/, '');

// Steps 1–4: how to get Plaid keys. Shared between the first-run wizard and the
// login screen's "where do I find my keys?" toggle.
export function GuideCards({ publicUrl }) {
  const address = addressOf(publicUrl);
  const elsewhere = window.location.origin !== address;
  return (
    <>
      <div className="card">
        <h3>1 · Create a Plaid account (~2 min)</h3>
        <p style={S}>
          Sign up at <b>dashboard.plaid.com/signup</b>. This is a <i>developer</i> account — Plaid is the
          plumbing apps like Venmo use to talk to banks; regular users never see it. You'll use it once
          for keys and rarely again.
        </p>
      </div>

      <div className="card">
        <h3>2 · Try it with the fake bank first (recommended)</h3>
        <p style={S}>
          In the dashboard: <b>Developers → Keys</b>. Copy your <b>client_id</b> and the <b>Sandbox</b> secret,
          paste them below with "sandbox" selected, and connect Plaid's test institution ("First Platypus Bank",
          any username, password <code>pass_good</code>). You'll see the whole app working before touching
          anything real.
        </p>
      </div>

      <div className="card">
        <h3>3 · Request the free Trial plan for real banks</h3>
        <p style={S}>
          In the dashboard, apply for the <b>Trial plan</b> — free forever, capped at 10 connected
          institutions, real bank data. <b style={{ color: 'var(--bad-text)' }}>Careful:</b> do NOT submit
          the general "Production access" application — a pending Production application disqualifies you
          from the free Trial, with no self-service way back.
        </p>
        <p style={S}>
          When asked which products: check <b>Transactions</b>, <b>Investments</b>, and <b>Liabilities</b> only.
          Skip Balance and the "Refresh" add-ons — they bill per call and FinStore deliberately doesn't use them.
          If you use Canadian banks, make sure <b>Canada</b> is enabled under Regions/Countries in the Plaid dashboard
          (and for Canadian brokerages Plaid doesn't cover, like Wealthsimple or Questrade, FinStore also imports their CSV statements directly).
        </p>
      </div>

      <div className="card">
        <h3>4 · One dashboard setting for OAuth banks</h3>
        <p style={S}>
          Once approved: <b>Developers → API → Allowed redirect URIs</b> → add exactly{' '}
          <code>{address}/</code> (trailing slash matters) — the address this FinStore is set up to be
          reached at{elsewhere ? <>, not the one in your address bar right now</> : null}. Chase-style
          banks bounce you to their own login page and need to know where to send you back.
        </p>
      </div>
    </>
  );
}

// client_id + secret + env entry, verified against Plaid via POST /api/setup.
// `extra` renders beside the submit button (the wizard puts its demo escape there).
export function KeyEntry({ onConfigured, extra }) {
  const [clientId, setClientId] = useState('');
  const [secret, setSecret] = useState('');
  const [env, setEnv] = useState('sandbox');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);

  const submit = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await api('/setup', { method: 'POST', body: { client_id: clientId.trim(), secret: secret.trim(), env } });
      onConfigured(r.mode);
    } catch (e) {
      setMsg(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="row" style={{ flexWrap: 'wrap', gap: 10, marginBottom: 10 }}>
        <input type="text" placeholder="client_id" value={clientId} onChange={(e) => setClientId(e.target.value)} />
        <input type="password" autoComplete="off" placeholder="secret (sandbox or production)" value={secret} onChange={(e) => setSecret(e.target.value)} style={{ minWidth: 300 }} />
        <div className="seg">
          {['sandbox', 'production'].map((v) => (
            <button key={v} className={env === v ? 'active' : ''} onClick={() => setEnv(v)}>{v}</button>
          ))}
        </div>
      </div>
      <div className="row">
        <button className="btn primary" onClick={submit} disabled={busy || !clientId.trim() || !secret.trim()}>
          {busy ? 'Checking with Plaid…' : 'Save & verify'}
        </button>
        {extra}
        {msg && <span className="hint" style={{ color: 'var(--bad-text)' }}>{msg}</span>}
      </div>
    </>
  );
}

export default function Setup({ onConfigured, onExplore, publicUrl }) {
  return (
    <>
      <div className="page-title">Welcome to FinStore</div>
      <div className="page-sub">
        Your accounts, on your own server at <b>{addressOf(publicUrl)}</b>. FinStore talks to your banks
        through Plaid using <b>your own</b> free Plaid developer account — nothing is shared with anyone,
        and the data stays in FinStore's database on that server.
      </div>

      <GuideCards publicUrl={publicUrl} />

      <div className="card">
        <h3>5 · Paste your keys</h3>
        <KeyEntry
          onConfigured={onConfigured}
          extra={<button className="btn" onClick={onExplore}>Explore with demo data first</button>}
        />
        <p className="hint" style={{ marginTop: 10 }}>
          Keys are verified against Plaid, then stored only in FinStore's keys file on the server at{' '}
          {addressOf(publicUrl)}. Bank logins happen on your bank's own pages; FinStore never sees a password.
        </p>
      </div>
    </>
  );
}
