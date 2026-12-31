import React, { useEffect, useRef, useState } from 'react';
import { api } from '../api.js';
import { Field } from '../ui.jsx';
import { IconCopy, IconCheck, IconEye, IconEyeOff } from '../icons.jsx';

// The address FinStore is configured to be reached at (FINSTORE_PUBLIC_URL,
// from /api/status), which is what Plaid sends OAuth banks back to. The
// browser's own address is only a fallback for a server too old to say.
const addressOf = (publicUrl) => (publicUrl || window.location.origin).replace(/\/+$/, '');

function CopyValue({ value }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = () => {
    const done = () => {
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1600);
    };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(value).then(done, () => {});
    } else {
      const ta = document.createElement('textarea');
      ta.value = value;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); done(); } finally { ta.remove(); }
    }
  };

  return (
    <div className="copy-box">
      <code>{value}</code>
      <button type="button" className="copy-btn" onClick={copy}>
        {copied ? <IconCheck size={12} aria-hidden="true" /> : <IconCopy size={12} aria-hidden="true" />}
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}

// Concise, production-only Plaid setup guide shared between the first-run
// wizard and the login screen's "where do I find my keys?" toggle.
export function GuideCards({ publicUrl }) {
  const redirectUri = `${addressOf(publicUrl)}/`;
  return (
    <div className="card">
      <h3>How to get your Plaid keys</h3>
      <ol className="setup-steps">
        <li className="setup-step">
          <span className="setup-num">1</span>
          <div className="setup-body">
            <div className="setup-title">Create a free Plaid account</div>
            Sign up at{' '}
            <a href="https://dashboard.plaid.com/signup" target="_blank" rel="noreferrer">
              dashboard.plaid.com/signup
            </a>.
          </div>
        </li>

        <li className="setup-step">
          <span className="setup-num">2</span>
          <div className="setup-body">
            <div className="setup-title">Apply for the free Trial plan</div>
            Enable <b>Transactions</b>, <b>Investments</b>, and <b>Liabilities</b> (plus <b>Canada</b> under Countries if needed).
            <div className="setup-warn">
              Apply for the <b>Trial plan</b>, not general &ldquo;Production access&rdquo; — a pending Production application locks you out of the free Trial.
            </div>
          </div>
        </li>

        <li className="setup-step">
          <span className="setup-num">3</span>
          <div className="setup-body">
            <div className="setup-title">Add your redirect URI</div>
            In <b>Developers → API → Allowed redirect URIs</b>, add this exact address (trailing slash required):
            <div><CopyValue value={redirectUri} /></div>
          </div>
        </li>

        <li className="setup-step">
          <span className="setup-num">4</span>
          <div className="setup-body">
            <div className="setup-title">Copy your keys</div>
            In <b>Developers → Keys</b>, copy your <b>client_id</b> and <b>Production secret</b> and paste them below.
          </div>
        </li>
      </ol>
    </div>
  );
}

// Production client_id + secret entry, verified against Plaid via POST /api/setup.
// `extra` renders beside the submit button (the wizard puts its demo escape there).
export function KeyEntry({ onConfigured, extra }) {
  const [clientId, setClientId] = useState('');
  const [secret, setSecret] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);

  const submit = async (e) => {
    e?.preventDefault();
    if (busy || !clientId.trim() || !secret.trim()) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await api('/setup', {
        method: 'POST',
        body: { client_id: clientId.trim(), secret: secret.trim(), env: 'production' },
      });
      onConfigured(r.mode);
    } catch (err) {
      setMsg(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit}>
      <div className="key-grid">
        <Field label="Client ID">
          <input
            type="text"
            autoComplete="off"
            spellCheck="false"
            placeholder="Paste client_id"
            value={clientId}
            onChange={(e) => setClientId(e.target.value)}
          />
        </Field>
        <Field label="Production secret">
          <div className="secret-wrap">
            <input
              type={showSecret ? 'text' : 'password'}
              autoComplete="off"
              spellCheck="false"
              placeholder="Paste Production secret"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
            />
            <button
              type="button"
              className="secret-eye"
              onClick={() => setShowSecret((v) => !v)}
              aria-label={showSecret ? 'Hide secret' : 'Show secret'}
              title={showSecret ? 'Hide secret' : 'Show secret'}
            >
              {showSecret ? <IconEyeOff size={15} /> : <IconEye size={15} />}
            </button>
          </div>
        </Field>
      </div>
      <div className="row" style={{ flexWrap: 'wrap', gap: 10 }}>
        <button type="submit" className="btn primary" disabled={busy || !clientId.trim() || !secret.trim()}>
          {busy ? 'Checking with Plaid…' : 'Save & verify'}
        </button>
        {extra}
        {msg && <span className="hint" style={{ color: 'var(--bad-text)' }}>{msg}</span>}
      </div>
    </form>
  );
}

export default function Setup({ onConfigured, onExplore, publicUrl }) {
  return (
    <>
      <div className="page-title">Connect Plaid</div>
      <div className="page-sub">
        Link your banks through your own free Plaid account. Keys and data stay on your server at <b>{addressOf(publicUrl)}</b>.
      </div>

      <GuideCards publicUrl={publicUrl} />

      <div className="card">
        <h3>Paste your keys</h3>
        <KeyEntry
          onConfigured={onConfigured}
          extra={<button type="button" className="btn" onClick={onExplore}>Explore with demo data first</button>}
        />
        <p className="hint" style={{ marginTop: 10 }}>
          Verified against Plaid and stored only on this server. Bank logins happen on your bank&rsquo;s own pages — FinStore never sees a password.
        </p>
      </div>
    </>
  );
}
