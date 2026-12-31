import React, { useEffect, useMemo, useState } from 'react';
import { api, fmtMoney, today } from './api.js';
import { Field, MoneyInput, fmtDate } from './ui.jsx';
import { manualIcon, IconPlus, IconTrash, IconClose } from './icons.jsx';
import Select from './select.jsx';
import { useToast } from './toast.jsx';
import { useI18n } from './i18n.jsx';

// Everything a bank can't tell FinStore about: the condo, the car, the wallet,
// the loan from your parents. These are ordinary accounts once they're saved —
// the server files them under one synthetic institution — so the only thing this
// file has to get right is making them pleasant to enter and to revisit.

// A value you type once and never revisit stops being true. The prompt is gentle
// and only appears when it's earned: a property left alone for a year, a car for
// six months, cash for three.
const STALE_AFTER = { property: 365, vehicle: 180, valuable: 365, crypto: 30, investment: 30 };
const daysSince = (d) => (d ? Math.round((Date.now() - new Date(`${d}T12:00:00`).getTime()) / 86400000) : 0);

function KindGrid({ list, selected, onPick }) {
  return (
    <div className="kind-grid">
      {list.map((k) => {
        const Ico = manualIcon(k.key);
        return (
          <button key={k.key} type="button" className={`kind-tile${selected === k.key ? ' on' : ''}`}
            onClick={() => onPick(k)}>
            <Ico size={17} />
            <span className="kt-label">{k.label}</span>
            <span className="kt-blurb">{k.blurb}</span>
          </button>
        );
      })}
    </div>
  );
}

function AddForm({ kinds, currencies, onSaved, onCancel }) {
  const [kind, setKind] = useState(null);
  const [form, setForm] = useState({
    name: '', currency: currencies[0] || 'USD', value: '', asOf: today(), note: '', subtype: '', apr: '', minimum_payment: '',
  });
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const set = (k) => (v) => setForm((f) => ({ ...f, [k]: v }));

  const chosen = kinds.find((k) => k.key === kind);
  const assets = kinds.filter((k) => k.group === 'asset');
  const debts = kinds.filter((k) => k.group === 'debt');

  const save = async () => {
    setErr(null);
    setBusy(true);
    try {
      const saved = await api('/manual', {
        method: 'POST',
        body: {
          ...form, kind,
          value: Number(String(form.value).replace(/[^0-9.-]/g, '')),
          apr: form.apr === '' ? null : Number(form.apr),
          minimum_payment: form.minimum_payment === '' ? null : Number(form.minimum_payment),
          subtype: form.subtype || undefined,
        },
      });
      onSaved(saved);
    } catch (e) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  };

  const pickKind = (k) => {
    setKind(k.key);
    setForm((f) => ({ ...f, subtype: k.subtypes?.[0]?.[0] || '' }));
  };

  return (
    <div className="manual-add">
      <div className="row spread" style={{ marginBottom: 12 }}>
        <b style={{ fontSize: 14 }}>What are you adding?</b>
        <button className="icon-btn" onClick={onCancel} aria-label="Cancel"><IconClose size={15} /></button>
      </div>

      <div className="kind-head">Things you own</div>
      <KindGrid list={assets} selected={kind} onPick={pickKind} />
      <div className="kind-head">Things you owe</div>
      <KindGrid list={debts} selected={kind} onPick={pickKind} />

      {chosen && (
        <div className="manual-form">
          <div className="form-row">
            <Field label="Name">
              <input type="text" value={form.name} onChange={(e) => set('name')(e.target.value)}
                placeholder={chosen.group === 'debt' ? 'e.g. Mortgage on the condo' : 'e.g. Condo on Bay St'} />
            </Field>
            <Field label={chosen.group === 'debt' ? 'Amount owed' : 'What it’s worth'}>
              <MoneyInput value={form.value} currency={form.currency} width={130}
                onCommit={(n) => set('value')(n == null ? '' : n)} />
            </Field>
            <Field label="Currency">
              <Select value={form.currency} minWidth={92} onChange={set('currency')}
                options={[...new Set([...currencies, 'USD', 'CAD'])].map((c) => ({ value: c, label: c }))} />
            </Field>
          </div>

          <div className="form-row">
            <Field label="As of" hint="Backdate it if you’ve had this a while — the value holds flat from here.">
              <input type="date" max={today()} value={form.asOf} onChange={(e) => set('asOf')(e.target.value)} />
            </Field>
            {chosen.subtypes && (
              <Field label="Kind of account">
                <Select value={form.subtype} minWidth={140} onChange={set('subtype')}
                  options={chosen.subtypes.map(([v, l]) => ({ value: v, label: l }))} />
              </Field>
            )}
            {chosen.group === 'debt' && (
              <>
                <Field label="Interest rate" hint="Optional — powers the payoff plan.">
                  <span className="pct-input">
                    <input type="text" inputMode="decimal" value={form.apr} placeholder="0.0"
                      onChange={(e) => set('apr')(e.target.value.replace(/[^0-9.]/g, ''))} />
                    <span className="pct-sym">%</span>
                  </span>
                </Field>
                <Field label="Minimum payment">
                  <MoneyInput value={form.minimum_payment} currency={form.currency} width={110}
                    onCommit={(n) => set('minimum_payment')(n == null ? '' : n)} />
                </Field>
              </>
            )}
          </div>

          <Field label="Note" hint="Only you ever read this.">
            <input type="text" value={form.note} onChange={(e) => set('note')(e.target.value)}
              placeholder="Anything worth remembering next time" style={{ width: '100%' }} />
          </Field>

          <div className="row" style={{ marginTop: 14 }}>
            <button className="btn primary" disabled={busy || !form.name.trim() || form.value === ''} onClick={save}>
              {busy ? 'Saving…' : `Add ${chosen.label.toLowerCase()}`}
            </button>
            <button className="btn" onClick={onCancel}>Cancel</button>
            {err && <span className="hint" style={{ color: 'var(--bad-text)' }}>{err}</span>}
          </div>
        </div>
      )}
    </div>
  );
}

function Row({ acct, onChanged, onRemove }) {
  const [open, setOpen] = useState(false);
  const [newVal, setNewVal] = useState('');
  const [newDate, setNewDate] = useState(today());
  const [err, setErr] = useState(null);
  const Ico = manualIcon(acct.kind);
  const debt = acct.group === 'debt';
  const stale = STALE_AFTER[acct.kind] && daysSince(acct.asOf) > STALE_AFTER[acct.kind];

  const call = async (fn) => {
    setErr(null);
    try { await fn(); onChanged(); } catch (e) { setErr(e.message); }
  };

  const addValuation = () => call(async () => {
    const v = Number(String(newVal).replace(/[^0-9.-]/g, ''));
    if (!Number.isFinite(v)) throw new Error('enter a number');
    await api(`/manual/${acct.id}/valuations`, { method: 'POST', body: { date: newDate, value: v } });
    setNewVal('');
  });

  return (
    <div className={`manual-row${open ? ' open' : ''}`}>
      <button className="mr-head" onClick={() => setOpen(!open)}>
        <span className="mr-ico"><Ico size={16} /></span>
        <span className="mr-name">
          {acct.name}
          <span className="sub">{acct.kindLabel}{acct.asOf ? ` · valued ${fmtDate(acct.asOf)}` : ''}</span>
        </span>
        {stale && <span className="badge warn">worth a check</span>}
        <span className={`mr-amt${debt ? ' debt' : ''}`}>
          {debt ? '−' : ''}{fmtMoney(acct.value, acct.currency, 0)}
        </span>
      </button>

      {open && (
        <div className="mr-body">
          {acct.note && <p className="hint" style={{ marginTop: 0 }}>{acct.note}</p>}

          <div className="row" style={{ flexWrap: 'wrap', gap: 10, alignItems: 'flex-end' }}>
            <Field label={debt ? 'New balance' : 'New value'}>
              <MoneyInput value={newVal} currency={acct.currency} width={130} onCommit={(n) => setNewVal(n ?? '')} />
            </Field>
            <Field label="As of">
              <input type="date" max={today()} value={newDate} onChange={(e) => setNewDate(e.target.value)} />
            </Field>
            <button className="btn primary" disabled={newVal === ''} onClick={addValuation}>Record it</button>
          </div>
          <p className="hint" style={{ marginTop: 6 }}>
            Old values stay put. FinStore draws a straight line between the dates you gave it, so the
            history reflects what you said rather than the newest number pretending to have always been true.
          </p>

          {acct.valuations.length > 1 && (
            <div className="val-list">
              {[...acct.valuations].reverse().map((v) => (
                <div className="val-row" key={v.date}>
                  <span>{fmtDate(v.date)}</span>
                  <span className="val-amt">{fmtMoney(v.value, acct.currency, 0)}</span>
                  <button className="icon-btn" title="Remove this valuation" aria-label="Remove this valuation"
                    onClick={() => call(() => api(`/manual/${acct.id}/valuations/${v.date}`, { method: 'DELETE' }))}>
                    <IconTrash size={13} />
                  </button>
                </div>
              ))}
            </div>
          )}

          {debt && (
            <div className="form-row" style={{ marginTop: 12 }}>
              <Field label="Interest rate" hint="Feeds the payoff plan on Wealth → Debt.">
                <span className="pct-input">
                  <input type="text" inputMode="decimal" defaultValue={acct.apr ?? ''} placeholder="0.0"
                    onBlur={(e) => {
                      // Sent as typed: Number('19.99%') is NaN, which JSON turns into
                      // null — silently clearing the rate. The server validates it.
                      const v = e.target.value.trim();
                      if (v !== String(acct.apr ?? '')) call(() => api(`/manual/${acct.id}`, { method: 'PATCH', body: { apr: v === '' ? null : v } }));
                    }} />
                  <span className="pct-sym">%</span>
                </span>
              </Field>
              <Field label="Minimum payment">
                <MoneyInput value={acct.minimum_payment ?? ''} currency={acct.currency} width={110}
                  onCommit={(n) => call(() => api(`/manual/${acct.id}`, { method: 'PATCH', body: { minimum_payment: n } }))} />
              </Field>
            </div>
          )}

          <div className="row" style={{ marginTop: 14 }}>
            <button className="btn danger" onClick={() => onRemove(acct)}>Remove</button>
            {err && <span className="hint" style={{ color: 'var(--bad-text)' }}>{err}</span>}
          </div>
        </div>
      )}
    </div>
  );
}

export default function ManualAccounts({ onDataChanged, refreshKey }) {
  const { t } = useI18n();
  const [data, setData] = useState(null);
  const [adding, setAdding] = useState(false);

  const load = () => api('/manual').then(setData).catch(() => setData({ kinds: [], accounts: [], currencies: [] }));
  useEffect(() => {
    let live = true;
    api('/manual')
      .then((d) => { if (live) setData(d); })
      .catch(() => { if (live) setData({ kinds: [], accounts: [], currencies: [] }); });
    return () => { live = false; };
  }, [refreshKey]);

  const changed = () => { load(); onDataChanged?.(); };

  // Removing takes the account and its value history with it, and the server
  // can't put that back. So the row goes from the list at once and the delete
  // is the toast's `commit`: it is sent when the toast goes, and Undo means it
  // never is (toast.jsx).
  const toast = useToast();
  const [hidden, setHidden] = useState(() => new Set());
  const remove = (acct) => {
    setHidden((s) => new Set(s).add(acct.id));
    const show = () => setHidden((s) => { const n = new Set(s); n.delete(acct.id); return n; });
    toast(`Removing “${acct.name}”…`, {
      undo: show,
      commit: async () => {
        try { await api(`/manual/${acct.id}`, { method: 'DELETE' }); changed(); }
        catch (e) { show(); toast(e.message || `Couldn’t remove “${acct.name}”.`, { tone: 'bad' }); }
      },
    });
  };

  const totals = useMemo(() => {
    const by = {};
    for (const a of data?.accounts || []) {
      const t = (by[a.currency] ||= { assets: 0, debts: 0 });
      if (a.group === 'debt') t.debts += a.value; else t.assets += a.value;
    }
    return by;
  }, [data]);

  if (!data) return null;
  const owned = data.accounts.filter((a) => a.group === 'asset' && !hidden.has(a.id));
  const owed = data.accounts.filter((a) => a.group === 'debt' && !hidden.has(a.id));

  return (
    <div className="card">
      <h3>{t('manual.title')}</h3>
      <p className="card-lede">A home, a car, a wallet, a loan: anything a bank feed can’t see. It counts everywhere a linked account does.</p>

      {!!data.accounts.length && (
        <div className="manual-totals">
          {Object.entries(totals).map(([cur, t]) => (
            <span key={cur} className="mt-pill">
              {t.assets > 0 && <b className="money">+{fmtMoney(t.assets, cur, 0)}</b>}
              {t.assets > 0 && t.debts > 0 && <span className="mt-sep">·</span>}
              {t.debts > 0 && <b className="neg money">−{fmtMoney(t.debts, cur, 0)}</b>}
              {Object.keys(totals).length > 1 && <span className="mt-cur">{cur}</span>}
            </span>
          ))}
        </div>
      )}

      {!!owned.length && <div className="kind-head">What you own</div>}
      {owned.map((a) => <Row key={a.id} acct={a} onChanged={changed} onRemove={remove} />)}
      {!!owed.length && <div className="kind-head">What you owe</div>}
      {owed.map((a) => <Row key={a.id} acct={a} onChanged={changed} onRemove={remove} />)}

      {adding ? (
        <AddForm kinds={data.kinds} currencies={data.currencies}
          onCancel={() => setAdding(false)}
          onSaved={() => { setAdding(false); changed(); }} />
      ) : (
        <button className="btn primary" style={{ marginTop: data.accounts.length ? 14 : 4 }} onClick={() => setAdding(true)}>
          <IconPlus size={14} /> {t('manual.add')}
        </button>
      )}
    </div>
  );
}
