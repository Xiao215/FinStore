import React, { useEffect, useState } from 'react';
import { api } from './api.js';
import Select from './select.jsx';
import { MoneyInput, Info } from './ui.jsx';
import { useToast } from './toast.jsx';

// The profile: who the ledger belongs to, as far as deciding what to show
// goes. Asked once — the first-run card below, or Settings at any time — and
// read by the server into feature flags (GET /api/profile → features), which
// the pages use instead of guessing from the currencies held.

export const COUNTRY_LABELS = { US: 'United States', CA: 'Canada' };
const FILING = [
  { value: null, label: 'Not said' },
  { value: 'single', label: 'Single' },
  { value: 'married_joint', label: 'Married, filing jointly' },
  { value: 'married_separate', label: 'Married, filing separately' },
  { value: 'head_of_household', label: 'Head of household' },
  { value: 'qualifying_surviving_spouse', label: 'Qualifying surviving spouse' },
];
const COMMON_CURRENCIES = ['USD', 'CAD', 'EUR', 'GBP', 'JPY', 'CHF', 'AUD'];

// What the pages fall back on when the server predates the profile: the old
// currency gates, so nothing disappears.
export function fallbackFeatures(status) {
  const cur = status?.currencies || [];
  const countries = [...(cur.includes('USD') ? ['US'] : []), ...(cur.includes('CAD') ? ['CA'] : [])];
  const taxCountries = countries.length ? countries : ['US', 'CA'];
  return {
    taxCountries,
    usTax: taxCountries.includes('US'),
    caTax: taxCountries.includes('CA'),
    usRetirement: cur.includes('USD'),
    caRegistered: true,
    fbar: false,
    estimatedTax: true,
    debt: true,
    multiCurrency: cur.length > 1,
  };
}

export function useProfile(refreshKey) {
  const [data, setData] = useState(null);
  useEffect(() => {
    let live = true;
    api('/profile').then((d) => { if (live) setData(d); }).catch(() => { if (live) setData(false); });
    return () => { live = false; };
  }, [refreshKey]);
  return [data, setData];
}

const describe = (p) => {
  const bits = [p.countries.map((c) => COUNTRY_LABELS[c] || c).join(' and ')];
  bits.push(p.employment === 'self_employed' ? 'self-employed' : 'employee');
  bits.push(p.paysCardsInFull ? 'cards paid in full' : 'carrying a card balance');
  bits.push(`home currency ${p.homeCurrency}`);
  return bits.join(' · ');
};

// The first-run card: shown until the profile has been saved once, or "not now".
export function ProfilePrompt({ data, onSaved, onEdit, onDismissed }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  if (!data || data.isSet || data.promptDismissed) return null;
  const p = data.profile;
  const confirm = async () => {
    setBusy(true);
    setErr(null);
    try {
      onSaved(await api('/profile', { method: 'PUT', body: {
        countries: p.countries, employment: p.employment, paysCardsInFull: p.paysCardsInFull,
        filingStatus: p.filingStatus, workplacePlan: p.workplacePlan,
      } }));
    } catch (e) { setErr(e.message); setBusy(false); }
  };
  const dismiss = async () => {
    try { onDismissed(await api('/profile/dismiss', { method: 'POST', body: { dismissed: true } })); } catch (e) { setErr(e.message); }
  };
  return (
    <div className="card profile-prompt">
      <h3>A few things about you</h3>
      <p className="hint" style={{ marginBottom: 8 }}>
        FinStore shows the tax, retirement and debt tools that fit you. From your accounts it guessed:
      </p>
      <p style={{ fontSize: 13.5, marginBottom: 10 }}><b>{describe(p)}</b></p>
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <button className="btn primary" disabled={busy} onClick={confirm}>That's right</button>
        <button className="btn" onClick={onEdit}>Change it</button>
        <button className="link-btn" onClick={dismiss}>not now</button>
      </div>
      {err && <p className="hint bad" style={{ marginTop: 6 }}>{err}</p>}
    </div>
  );
}

function Row({ label, hint, children }) {
  return (
    <div className="acct-row" style={{ alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
      <span>
        <span className="name">{label}</span>
        {hint && <span className="sub">{hint}</span>}
      </span>
      <span className="row" style={{ gap: 8, flexWrap: 'wrap' }}>{children}</span>
    </div>
  );
}

function Seg({ value, options, onChange }) {
  return (
    <div className="seg">
      {options.map(([v, l]) => (
        <button key={String(v)} className={value === v ? 'active' : ''} onClick={() => onChange(v)}>{l}</button>
      ))}
    </div>
  );
}

const numOrNull = (s) => (String(s ?? '').trim() === '' ? null : Number(s));

// Settings → Preferences: every answer, editable.
export function ProfileCard({ status, onDataChanged }) {
  const toast = useToast();
  const [data, setData] = useProfile(0);
  const [form, setForm] = useState(null);
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!data) return;
    const p = data.profile;
    const m = p.workplacePlan?.match;
    setForm({
      countries: p.countries,
      filingStatus: p.filingStatus,
      employment: p.employment,
      afterTax: !!p.workplacePlan?.afterTax,
      matchType: m?.type || 'none',
      percent: m?.type === 'formula' ? String(m.percent) : '',
      upTo: m?.type === 'formula' && m.upToPercentOfPay != null ? String(m.upToPercentOfPay) : '',
      annual: m?.type === 'dollars' ? String(m.annual) : '',
      paysCardsInFull: p.paysCardsInFull,
      homeCurrency: p.homeCurrency,
      cashBuffer: p.cashBuffer?.isDefault ? null : p.cashBuffer?.amount ?? null,
      label: status?.label && status.label !== 'FinStore' ? status.label : '',
    });
  }, [data]); // eslint-disable-line react-hooks/exhaustive-deps

  if (data === false) return null; // a server from before the profile
  if (!data || !form) return null;
  const set = (patch) => setForm({ ...form, ...patch });
  const toggleCountry = (c) => {
    const has = form.countries.includes(c);
    const next = has ? form.countries.filter((x) => x !== c) : [...form.countries, c];
    if (next.length) set({ countries: next });
  };
  const held = status?.currencies || [];
  const currencies = held.length ? held : COMMON_CURRENCIES;
  const match = form.matchType === 'formula'
    ? { type: 'formula', percent: numOrNull(form.percent), upToPercentOfPay: numOrNull(form.upTo) }
    : form.matchType === 'dollars' ? { type: 'dollars', annual: numOrNull(form.annual) } : null;

  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      const next = await api('/profile', { method: 'PUT', body: {
        countries: form.countries,
        filingStatus: form.filingStatus,
        employment: form.employment,
        workplacePlan: { afterTax: form.afterTax, match },
        paysCardsInFull: form.paysCardsInFull,
        homeCurrency: form.homeCurrency,
        cashBuffer: form.cashBuffer,
      } });
      setData(next);
      // The sidebar's name for this FinStore is a shell preference, not part
      // of the profile the server gates features on.
      const label = form.label.trim();
      if (label !== (status?.label && status.label !== 'FinStore' ? status.label : '')) {
        await api('/prefs', { method: 'PUT', body: { label } });
      }
      toast('Profile saved.');
      onDataChanged?.();
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  const guessed = new Set(data.inferred || []);
  const g = (k) => (guessed.has(k) && !data.isSet ? 'guessed from your accounts' : undefined);
  return (
    <div className="card" id="profile">
      <h3>
        About you
        <Info>Decides which tax, retirement and debt tools show. Nothing here leaves this FinStore.</Info>
      </h3>
      <Row label="Name" hint="What the sidebar calls this FinStore">
        <input type="text" value={form.label} maxLength={24} placeholder="FinStore" style={{ width: 200 }}
          aria-label="Name for this FinStore" onChange={(e) => set({ label: e.target.value })} />
      </Row>
      <Row label="Tax residence" hint={g('countries')}>
        {Object.entries(COUNTRY_LABELS).map(([k, l]) => (
          <label key={k} className="row" style={{ gap: 6, fontSize: 13.5 }}>
            <input type="checkbox" checked={form.countries.includes(k)} onChange={() => toggleCountry(k)} /> {l}
          </label>
        ))}
      </Row>
      {form.countries.includes('US') && (
        <Row label="US filing status">
          <Select value={form.filingStatus} options={FILING} minWidth={210} onChange={(v) => set({ filingStatus: v })} />
        </Row>
      )}
      <Row label="Work" hint={g('employment')}>
        <Seg value={form.employment} onChange={(v) => set({ employment: v })}
          options={[['employee', 'Employee'], ['self_employed', 'Self-employed']]} />
      </Row>
      <Row label="Workplace plan" hint="What your 401(k) or pension offers">
        <label className="row" style={{ gap: 6, fontSize: 13.5 }}>
          <input type="checkbox" checked={form.afterTax} onChange={(e) => set({ afterTax: e.target.checked })} /> After-tax contributions
        </label>
      </Row>
      <Row label="Employer match">
        <Seg value={form.matchType} onChange={(v) => set({ matchType: v })}
          options={[['none', 'None'], ['formula', 'A share of pay'], ['dollars', 'A dollar figure']]} />
        {form.matchType === 'formula' && (
          <span className="row" style={{ gap: 6, fontSize: 13.5 }}>
            <input type="number" min="0" step="1" value={form.percent} onChange={(e) => set({ percent: e.target.value })} style={{ width: 64 }} aria-label="Match percent" />
            % of what you put in, up to
            <input type="number" min="0" step="0.5" value={form.upTo} onChange={(e) => set({ upTo: e.target.value })} style={{ width: 64 }} placeholder="any" aria-label="Up to percent of pay" />
            % of pay
          </span>
        )}
        {form.matchType === 'dollars' && (
          <MoneyInput value={numOrNull(form.annual)} currency={form.homeCurrency} width={120} placeholder="a year"
            onCommit={(v) => set({ annual: v == null ? '' : String(v) })} />
        )}
      </Row>
      <Row label="Credit cards" hint={g('paysCardsInFull')}>
        <Seg value={form.paysCardsInFull} onChange={(v) => set({ paysCardsInFull: v })}
          options={[[true, 'Paid in full every month'], [false, 'I carry a balance']]} />
      </Row>
      <Row label="Home currency" hint="What every page opens on">
        <Select value={form.homeCurrency} minWidth={100} onChange={(v) => set({ homeCurrency: v })}
          options={[...new Set([...currencies, form.homeCurrency])].map((c) => ({ value: c, label: c }))} />
      </Row>
      <Row label="Cash buffer" hint={form.cashBuffer == null ? `default, ${data.profile.cashBuffer?.amount ?? 500}` : 'kept back from safe to spend'}>
        <MoneyInput value={form.cashBuffer} currency={form.homeCurrency} width={120} placeholder={String(data.profile.cashBuffer?.amount ?? 500)}
          onCommit={(v) => set({ cashBuffer: v })} />
      </Row>
      <div className="row" style={{ gap: 8, marginTop: 12 }}>
        <button className="btn primary" disabled={busy} onClick={save}>{data.isSet ? 'Save' : 'Save — this is me'}</button>
        {err && <span className="hint bad">{err}</span>}
      </div>
    </div>
  );
}
