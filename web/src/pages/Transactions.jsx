import React, { useEffect, useRef, useState } from 'react';
import { api, makeTxLoader, TX_PAGE, fmtMoney, fmtMoneyExact, fmtMonth, catLabel, catPath, today, shiftMonth } from '../api.js';
import { useCategoryOptions } from '../categories.jsx';
import Select from '../select.jsx';
import { Tabs, Loading, Empty, ErrorState, Info, usePrivacy, PageHeader } from '../ui.jsx';
import { TxList, TxDetailDrawer } from '../drawer.jsx';
import { ReviewQueue, AddTransaction, describeRule, kindOptions, KIND_LABELS } from '../ledger.jsx';
import { useToast } from '../toast.jsx';
import { fmtRange } from '../review.jsx';
import { IconFilter } from '../icons.jsx';
import { useI18n } from '../i18n.jsx';
import '../spending.css';

// Transactions: the evidence. Every other page is a sum of these rows, so this
// is where you go to check a number, find a charge, or correct one. Three
// tabs: every row, the rows FinStore wasn't sure of, and the rules that
// correct them. Any row opens the edit drawer. A set of filters can be named
// and kept, and applied again with one click.

// The filters this page holds, in the order a saved filter stores them
// (routes/filters.js). Each is a string here; numbers go to the server as numbers.
const KEYS = ['q', 'account_id', 'category', 'kind', 'currency', 'month', 'from', 'to', 'min', 'max'];
const NUMERIC = new Set(['account_id', 'min', 'max']);
const EMPTY = Object.fromEntries(KEYS.map((k) => [k, '']));

const fromArgs = (args) => Object.fromEntries(KEYS.map((k) => [k, args?.[k] == null ? '' : String(args[k])]));

// What would be saved: only the filters that are set, typed.
function toSaved(f) {
  const out = {};
  for (const k of KEYS) {
    const v = String(f[k] ?? '').trim();
    if (!v) continue;
    out[k] = NUMERIC.has(k) ? Number(v) : v;
  }
  return out;
}
const sameFilter = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function sumLine(sums) {
  return (sums || []).map((s) => (s.net >= 0
    ? `${fmtMoney(s.net, s.currency)} out`
    : `${fmtMoney(-s.net, s.currency)} in`)).join(' · ');
}

// ---------- rules ----------
const DIRECTIONS = [{ value: '', label: 'In or out' }, { value: 'out', label: 'Money out' }, { value: 'in', label: 'Money in' }];
const ruleBody = (r) => ({
  match_type: r.match_type, pattern: r.pattern, label: r.label, category: r.category, set_kind: r.set_kind,
  set_name: r.set_name, amount_min: r.amount_min, amount_max: r.amount_max, account_id: r.account_id, direction: r.direction,
});

function RuleEditor({ rule, accounts, onSaved, onCancel }) {
  const [form, setForm] = useState({
    category: rule.category || '', set_kind: rule.set_kind || '', set_name: rule.set_name || '',
    amount_min: rule.amount_min ?? '', amount_max: rule.amount_max ?? '',
    account_id: rule.account_id == null ? '' : String(rule.account_id), direction: rule.direction || '',
  });
  const [err, setErr] = useState(null);
  const [busy, setBusy] = useState(false);
  const categories = useCategoryOptions({ current: form.category || null });
  const set = (k) => (v) => setForm({ ...form, [k]: v?.target ? v.target.value : v });
  const merchant = rule.match_type === 'merchant';
  const save = async () => {
    setBusy(true);
    setErr(null);
    const num = (v) => (v === '' || v == null ? null : Number(v));
    try {
      await api(`/rules/${rule.id}`, {
        method: 'PUT',
        body: {
          category: form.category || null, set_kind: form.set_kind || null, set_name: form.set_name.trim() || null,
          ...(merchant ? {
            amount_min: num(form.amount_min), amount_max: num(form.amount_max),
            account_id: form.account_id ? Number(form.account_id) : null, direction: form.direction || null,
          } : {}),
        },
      });
      onSaved();
    } catch (e) {
      setErr(e.message);
      setBusy(false);
    }
  };
  return (
    <div className="rule-edit">
      <div className="row">
        <span className="hint" style={{ minWidth: 64 }}>File under</span>
        <Select value={form.category} onChange={set('category')} minWidth={180}
          options={[{ value: '', label: 'Leave the category' }, ...categories]} />
        <Select value={form.set_kind} onChange={set('set_kind')} minWidth={150}
          options={[{ value: '', label: 'Leave the kind' }, ...kindOptions]} />
        <input type="text" value={form.set_name} maxLength={80} placeholder="Call it (optional)" onChange={set('set_name')} />
      </div>
      {merchant && (
        <div className="row">
          <span className="hint" style={{ minWidth: 64 }}>When</span>
          <span className="amount-range">
            <input type="number" min="0" step="0.01" placeholder="from" aria-label="Lowest amount" value={form.amount_min} onChange={set('amount_min')} />
            –
            <input type="number" min="0" step="0.01" placeholder="to" aria-label="Highest amount" value={form.amount_max} onChange={set('amount_max')} />
          </span>
          <Select value={form.direction} onChange={set('direction')} minWidth={120} options={DIRECTIONS} />
          {accounts.length > 1 && (
            <Select value={form.account_id} onChange={set('account_id')} minWidth={180}
              options={[{ value: '', label: 'Any account' }, ...accounts]} />
          )}
        </div>
      )}
      <div className="row">
        <button className="btn small primary" disabled={busy} onClick={save}>Save</button>
        <button className="link-btn" onClick={onCancel}>cancel</button>
      </div>
      {err && <p className="hint bad">{err}</p>}
    </div>
  );
}

function Rules({ rules, failed, onChanged, onRetry, accounts, currency }) {
  const [editing, setEditing] = useState(null);
  const toast = useToast();
  const accountName = (id) => accounts.find((a) => a.value === String(id))?.label;
  const accountCurrency = (id) => accounts.find((a) => a.value === String(id))?.currency;
  const remove = async (r) => {
    try {
      await api(`/rules/${r.id}`, { method: 'DELETE' });
    } catch (e) {
      toast(e.message, { tone: 'bad' });
      return;
    }
    onChanged();
    toast(`Rule for ${r.label || r.pattern} removed.`, {
      undo: async () => { await api('/rules', { method: 'POST', body: ruleBody(r) }); onChanged(); },
    });
  };
  if (failed) return <div className="card"><ErrorState what="Rules" onRetry={onRetry} /></div>;
  if (!rules) return <div className="card"><Loading what="rules" /></div>;
  return (
    <>
      <div className="card">
        <h3>
          Rules{' '}
          <Info>Rules re-apply after every sync, so charges that arrive later are treated the same way. Removing one puts back what the bank said.</Info>
        </h3>
        {rules.rules.length ? rules.rules.map((r) => (
          <div key={r.id}>
            <div className="acct-row">
              <span>
                <span className="name">{r.label || r.pattern}</span>
                <span className="sub">
                  {describeRule(r, accountName, accountCurrency, currency)} · {r.matches} transaction{r.matches === 1 ? '' : 's'}
                </span>
              </span>
              <span className="row" style={{ gap: 12 }}>
                <button className="link-btn" onClick={() => setEditing(editing === r.id ? null : r.id)}>{editing === r.id ? 'close' : 'edit'}</button>
                <button className="link-btn" onClick={() => remove(r)}>remove</button>
              </span>
            </div>
            {editing === r.id && (
              <RuleEditor rule={r} accounts={accounts} onCancel={() => setEditing(null)}
                onSaved={() => { setEditing(null); onChanged(); toast('Rule saved.'); }} />
            )}
          </div>
        )) : <Empty>No rules yet. Change a row's category or kind and pick "every time" to make one.</Empty>}
      </div>

      {rules.reversals?.length > 0 && (
        <div className="card">
          <h3>
            Matched refunds{' '}
            <Info>Money that came back, filed under the category of the charge it cancels so the two net out. Matched only on an identical amount from the same merchant within 60 days.</Info>
          </h3>
          {rules.reversals.map((r) => (
            <div className="acct-row" key={r.id}>
              <span>
                <span className="name">{r.name}</span>
                <span className="sub">{r.date} · now {catLabel(r.category)}, bank said {catLabel(r.category_original)}</span>
              </span>
              <span className="amt pos-text">+{fmtMoneyExact(-r.amount, r.currency)}</span>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

// ---------- saved filters ----------
function SavedFilters({ saved, current, onApply, onChanged }) {
  const hidden = usePrivacy();
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  const [err, setErr] = useState(null);
  const toast = useToast();
  const now = toSaved(current);
  const canSave = Object.keys(now).length > 0;
  const save = async () => {
    setErr(null);
    try {
      await api('/filters', { method: 'POST', body: { name, filter: now } });
      setNaming(false);
      setName('');
      onChanged();
    } catch (e) { setErr(e.message); }
  };
  const remove = async (f) => {
    try {
      await api(`/filters/${f.id}`, { method: 'DELETE' });
    } catch (e) {
      toast(e.message, { tone: 'bad' });
      return;
    }
    onChanged();
    toast(`"${f.name}" deleted.`, {
      // Back in its old place: same id, same date.
      undo: async () => {
        await api('/filters', { method: 'POST', body: { name: f.name, filter: f.filter, id: f.id, created_at: f.created_at } });
        onChanged();
      },
    });
  };
  if (!saved.filters.length && !canSave) return null;
  return (
    <div className="saved-chips">
      {saved.filters.map((f) => (
        <span key={f.id} className={`saved-chip${sameFilter(f.filter, now) ? ' active' : ''}`}>
          <button title={describeFilter(f.filter, hidden)} onClick={() => onApply(f.filter)}>{f.name}</button>
          <button className="x" aria-label={`Delete ${f.name}`} title="Delete" onClick={() => remove(f)}>×</button>
        </span>
      ))}
      {canSave && !saved.filters.some((f) => sameFilter(f.filter, now)) && (naming ? (
        <span className="save-filter">
          <input type="text" value={name} maxLength={60} placeholder="Name this filter" aria-label="Filter name" autoFocus
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && name.trim()) save(); if (e.key === 'Escape') setNaming(false); }} />
          <button className="btn small primary" disabled={!name.trim()} onClick={save}>Save</button>
          <button className="link-btn" onClick={() => { setNaming(false); setErr(null); }}>cancel</button>
        </span>
      ) : (
        <button className="link-btn" disabled={saved.filters.length >= saved.max}
          title={saved.filters.length >= saved.max ? `At most ${saved.max} saved filters` : undefined}
          onClick={() => setNaming(true)}>Save this filter</button>
      ))}
      {err && <span className="hint" style={{ color: 'var(--bad-text)' }}>{err}</span>}
    </div>
  );
}

export default function Transactions({ refreshKey, status, features, args, navSeq, onNavigate }) {
  const { t, isZh } = useI18n();
  const [data, setData] = useState(null);
  const [loadErr, setLoadErr] = useState(null);
  const [f, setF] = useState(() => fromArgs(args));
  const [manual, setManual] = useState([]);
  const [reviewCount, setReviewCount] = useState(0);
  const [limit, setLimit] = useState(TX_PAGE);
  const [rules, setRules] = useState(null);
  const [rulesFailed, setRulesFailed] = useState(false);
  const [saved, setSaved] = useState({ filters: [], max: 50 });
  const [accounts, setAccounts] = useState([]);
  const [tab, setTab] = useState(args?.tab || 'list');
  const [dateMode, setDateMode] = useState(() => (args?.from || args?.to ? 'custom' : ''));
  const [reload, setReload] = useState(0);
  const [openRow, setOpenRow] = useState(null);
  // Phones fold every filter but the search box behind one button.
  const [moreFilters, setMoreFilters] = useState(false);
  const load = useRef(makeTxLoader());
  const categoryOptions = useCategoryOptions({ current: f.category || null });
  // A currency filter only means something with more than one currency held.
  const heldCurrencies = status?.currencies || [];
  const multiCurrency = features ? features.multiCurrency : heldCurrencies.length > 1;
  const bump = () => setReload((n) => n + 1);

  // Arriving from a finding, the palette or a drawer lands here with the
  // filters already set. Keyed on navSeq, not the values: arriving twice with
  // the same filter after editing it by hand must reset it, or the numbers on
  // screen answer a question nobody asked.
  useEffect(() => {
    setF(fromArgs(args));
    setDateMode(args?.from || args?.to ? 'custom' : '');
    setLimit(TX_PAGE);
    // "review" and "rules" were the old tab keys, and still arrive in links.
    setTab(args?.tab || 'list');
  }, [navSeq]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    // The debounce only cancels requests that haven't started; `live` drops the
    // answer to a filter that has since changed, so a slow "am" can't land on
    // top of "amazon".
    let live = true;
    const t = setTimeout(() => {
      load.current({ ...f }, limit, `${refreshKey}:${reload}`)
        .then((d) => { if (live) { setData(d); setLoadErr(null); } })
        .catch((e) => { if (live) setLoadErr(e); });
    }, f.q || f.min || f.max ? 250 : 0);
    return () => { live = false; clearTimeout(t); };
  }, [f, limit, refreshKey, reload]);

  useEffect(() => {
    let live = true;
    api('/rules').then((r) => { if (live) { setRules(r); setRulesFailed(false); } }).catch(() => { if (live) setRulesFailed(true); });
    return () => { live = false; };
  }, [refreshKey, reload]);
  useEffect(() => {
    let live = true;
    api('/filters').then((r) => { if (live) setSaved(r); }).catch(() => {});
    return () => { live = false; };
  }, [refreshKey, reload]);
  useEffect(() => {
    let live = true;
    api('/review-queue?limit=1').then((r) => { if (live) setReviewCount(r.total); }).catch(() => {});
    return () => { live = false; };
  }, [refreshKey, reload]);
  useEffect(() => {
    let live = true;
    // Cash, bank and card accounts the person added: the ones a row can be added
    // to by hand (the server takes no others).
    api('/manual').then((m) => {
      if (live) {
        setManual(m.accounts
          .filter((a) => a.type === 'depository' || a.type === 'credit')
          .map((a) => ({ value: String(a.id), label: a.name })));
      }
    }).catch(() => {});
    return () => { live = false; };
  }, [refreshKey]);
  useEffect(() => {
    let live = true;
    api('/overview').then((o) => {
      if (live) {
        setAccounts(o.institutions.flatMap((inst) => inst.accounts.map((a) => ({
          value: String(a.id), label: `${inst.name} · ${a.name}${a.mask ? ` ···${a.mask}` : ''}`, currency: a.currency,
        }))));
      }
    }).catch(() => {});
    return () => { live = false; };
  }, [refreshKey]);

  const thisMonth = today().slice(0, 7);
  const months = Array.from({ length: 24 }, (_, i) => shiftMonth(thisMonth, -i));
  const filtered = Object.keys(toSaved(f)).length > 0;
  // How many filters the folded panel holds — a range counts once.
  const nMore = [f.month || f.from || f.to, f.category, f.kind, f.account_id, f.min || f.max, f.currency].filter(Boolean).length;
  const set = (k) => (v) => { setF((prev) => ({ ...prev, [k]: v?.target ? v.target.value : v })); setLimit(TX_PAGE); };
  const apply = (saved) => {
    setF({ ...EMPTY, ...Object.fromEntries(Object.entries(saved).map(([k, v]) => [k, String(v)])) });
    setDateMode(saved.from || saved.to ? 'custom' : '');
    setLimit(TX_PAGE);
    setTab('list');
  };
  // One date control: any time, a month, or a range.
  const dateValue = dateMode === 'custom' ? 'custom' : f.month;
  const setDate = (v) => {
    if (v === 'custom') {
      setDateMode('custom');
      setF((prev) => ({ ...prev, month: '' }));
    } else {
      setDateMode('');
      setF((prev) => ({ ...prev, month: v, from: '', to: '' }));
    }
    setLimit(TX_PAGE);
  };
  const total = data?.total ?? 0;

  return (
    <>
      <PageHeader title={t('tx.title')}
        sub={data ? <>
          {isZh ? `${total.toLocaleString()} 笔交易${filtered ? '匹配' : ''}` : `${total.toLocaleString()} transaction${total === 1 ? '' : 's'}${filtered ? ' match' : ''}`}
          {filtered && data.sums?.length ? <> · <span className="money">{sumLine(data.sums)}</span></> : ''}
        </> : '\u00a0'}
        actions={<>
          <AddTransaction accounts={manual} onDone={bump} />
          <button className="btn small"
            onClick={() => onNavigate({ page: 'Accounts', params: { tab: 'sources', import: true, account_id: f.account_id ? Number(f.account_id) : undefined } })}>
            {t('tx.importCsv')}
          </button>
        </>}
        tabs={<Tabs variant="page" value={tab} onChange={(next) => {
          setTab(next);
          onNavigate?.({ page: 'Transactions', params: { ...(args || {}), tab: next === 'list' ? undefined : next } }, { replace: true, keepScroll: true });
        }} options={[
          { key: 'list', label: t('tx.tab.all') },
          { key: 'review', label: t('tx.tab.review'), badge: reviewCount || null },
          { key: 'rules', label: t('tx.tab.rules'), badge: rules?.rules.length || null },
        ]} />} />

      {tab === 'review' ? <ReviewQueue refreshKey={refreshKey} onChanged={bump} onOpen={setOpenRow} />
        : tab === 'rules' ? <Rules rules={rules} failed={rulesFailed} accounts={accounts} currency={status?.homeCurrency} onChanged={bump} onRetry={bump} /> : (
        <>
          <div className="row filters" style={{ marginBottom: 10, flexWrap: 'wrap' }}>
            <div className="filters-search">
              <input type="text" placeholder="Search merchant, description or note…" value={f.q} onChange={set('q')} />
              <button className={`btn filters-toggle${moreFilters ? ' on' : ''}`} aria-expanded={moreFilters}
                onClick={() => setMoreFilters((v) => !v)}>
                <IconFilter size={15} />Filters{nMore ? <span className="filters-count">{nMore}</span> : null}
              </button>
            </div>
            <div className={`filters-more${moreFilters ? ' open' : ''}`}>
            <Select value={dateValue} onChange={setDate} minWidth={130}
              options={[{ value: '', label: 'Any time' }, ...months.map((m) => ({ value: m, label: fmtMonth(m) })), { value: 'custom', label: 'Date range…' }]} />
            {dateMode === 'custom' && (
              <span className="amount-range">
                <input type="date" aria-label="From" value={f.from} onChange={set('from')} />
                –
                <input type="date" aria-label="To" value={f.to} onChange={set('to')} />
              </span>
            )}
            <Select value={f.category} onChange={set('category')}
              options={[{ value: '', label: 'All categories' }, ...categoryOptions]} />
            <Select value={f.kind} onChange={set('kind')} minWidth={140}
              options={[{ value: '', label: 'Any kind' }, ...kindOptions]} />
            {accounts.length > 1 && (
              <Select value={f.account_id} onChange={set('account_id')} minWidth={180}
                options={[{ value: '', label: 'All accounts' }, ...accounts]} />
            )}
            <span className="amount-range" title="The size of the row, money in or out">
              <input type="number" min="0" step="0.01" placeholder="min $" aria-label="Smallest amount" value={f.min} onChange={set('min')} />
              –
              <input type="number" min="0" step="0.01" placeholder="max $" aria-label="Largest amount" value={f.max} onChange={set('max')} />
            </span>
            {(multiCurrency || f.currency) && (
              <div className="seg">
                {['', ...new Set([...heldCurrencies, ...(f.currency ? [f.currency] : [])])].map((c) => (
                  <button key={c || 'all'} className={f.currency === c ? 'active' : ''} onClick={() => set('currency')(c)}>{c || 'All'}</button>
                ))}
              </div>
            )}
            </div>
            {filtered && <button className="link-btn filters-clear" onClick={() => apply({})}>clear</button>}
          </div>

          <SavedFilters saved={saved} current={f} onApply={apply} onChanged={bump} />

          <div className="card">
            {loadErr && <ErrorState what="Transactions" error={loadErr} onRetry={bump} />}
            {!loadErr && !data && <Loading what="transactions" />}
            {!loadErr && data && (data.rows.length
              ? <TxList rows={data.rows} onChanged={bump} onOpen={setOpenRow} />
              : <Empty>{filtered ? 'Nothing matches.' : 'No transactions yet.'}</Empty>)}
            {!loadErr && data && data.rows.length < data.total && (
              <div style={{ textAlign: 'center', paddingTop: 12 }}>
                <button className="btn" onClick={() => setLimit(data.rows.length + 200)}>Show more</button>
              </div>
            )}
          </div>
        </>
      )}

      <TxDetailDrawer tx={openRow} onClose={() => setOpenRow(null)} onChanged={bump} />
    </>
  );
}

// A filter set in words: what a saved chip holds, on hover.
function describeFilter(filter, hideAmounts = false) {
  const bits = [];
  if (filter.q) bits.push(`"${filter.q}"`);
  if (filter.category) bits.push(catPath(filter.category));
  if (filter.kind) bits.push(KIND_LABELS[filter.kind] || filter.kind);
  if (filter.month) bits.push(fmtMonth(filter.month));
  if (filter.from || filter.to) bits.push(filter.from && filter.to ? fmtRange(filter.from, filter.to) : filter.from ? `from ${filter.from}` : `to ${filter.to}`);
  if (!hideAmounts && (filter.min != null || filter.max != null)) bits.push(`${filter.min ?? 0}–${filter.max ?? '∞'}`);
  if (filter.currency) bits.push(filter.currency);
  return bits.join(' · ');
}
