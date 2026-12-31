import React, { useEffect, useState } from 'react';
import { api, setCategories, catLabel } from './api.js';
import Select from './select.jsx';
import { useToast } from './toast.jsx';
import { useI18n } from './i18n.jsx';

// Categories, from the one endpoint that has them all (GET /api/categories):
// the built-in set, the bank's detailed sub-categories in use, and the
// person's own. One copy per tab, shared by every picker; any change made here
// reloads it everywhere.

let tree = [];
let loading = null;
const listeners = new Set();
const publish = (list) => {
  tree = list || [];
  setCategories(tree);
  for (const fn of listeners) fn(tree);
};

export function loadCategories() {
  loading = api('/categories')
    .then((r) => { publish(r.categories); return tree; })
    .catch(() => tree)
    .finally(() => { loading = null; });
  return loading;
}

export function useCategories() {
  const [list, setList] = useState(tree);
  useEffect(() => {
    listeners.add(setList);
    if (!tree.length && !loading) loadCategories();
    return () => { listeners.delete(setList); };
  }, []);
  return list;
}

// What a picker offers: each top-level category, then its sub-categories as
// "Parent › Sub". `current` is kept even if the list doesn't (yet) have it.
export function pickerOptions(list, { current = null, subs = true } = {}) {
  const out = [];
  for (const c of list) {
    out.push({ value: c.key, label: c.label });
    if (subs) for (const s of c.subcategories || []) out.push({ value: s.key, label: `${c.label} › ${s.label}` });
  }
  if (current && !out.some((o) => o.value === current)) out.push({ value: current, label: catLabel(current) });
  return out;
}

export function useCategoryOptions(opts) {
  return pickerOptions(useCategories(), opts);
}

// ---------- Settings: the person's own categories ----------
function CategoryRow({ c, parentLabel, onChanged }) {
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [label, setLabel] = useState(c.label);
  const [err, setErr] = useState(null);
  const rename = async () => {
    setErr(null);
    try {
      const r = await api(`/categories/${encodeURIComponent(c.key)}`, { method: 'PATCH', body: { label } });
      publish(r.categories);
      setEditing(false);
      onChanged?.();
    } catch (e) { setErr(e.message); }
  };
  const remove = async () => {
    setErr(null);
    try {
      const r = await api(`/categories/${encodeURIComponent(c.key)}`, { method: 'DELETE' });
      publish(r.categories);
      toast(`${c.label} deleted. What was filed under it moved ${parentLabel ? `to ${parentLabel}` : 'back to what the bank said'}.`);
      onChanged?.();
    } catch (e) { setErr(e.message); }
  };
  return (
    <div className="acct-row">
      {editing ? (
        <span className="row" style={{ gap: 8 }}>
          <input type="text" value={label} maxLength={40} onChange={(e) => setLabel(e.target.value)} aria-label="Category name"
            onKeyDown={(e) => { if (e.key === 'Enter') rename(); if (e.key === 'Escape') { setEditing(false); setLabel(c.label); } }} />
          <button className="btn small primary" onClick={rename}>Save</button>
          <button className="link-btn" onClick={() => { setEditing(false); setLabel(c.label); }}>cancel</button>
        </span>
      ) : (
        <span className="name">{parentLabel ? <><span className="sub" style={{ marginLeft: 0 }}>{parentLabel} ›</span> {c.label}</> : c.label}</span>
      )}
      {!editing && (
        <span className="row" style={{ gap: 10 }}>
          <button className="link-btn" onClick={() => setEditing(true)}>rename</button>
          <button className="link-btn" onClick={remove}>delete</button>
        </span>
      )}
      {err && <span className="hint bad">{err}</span>}
    </div>
  );
}

export function CategoriesCard({ onDataChanged }) {
  const { t } = useI18n();
  const list = useCategories();
  const [label, setLabel] = useState('');
  const [parent, setParent] = useState('');
  const [err, setErr] = useState(null);
  const mine = [];
  for (const c of list) {
    if (c.source === 'user') mine.push({ c, parentLabel: null });
    for (const s of c.subcategories || []) if (s.source === 'user') mine.push({ c: s, parentLabel: c.label });
  }
  const parents = list.filter((c) => c.source !== 'data');
  const add = async () => {
    setErr(null);
    try {
      const r = await api('/categories', { method: 'POST', body: { label, parent: parent || null } });
      publish(r.categories);
      setLabel('');
    } catch (e) { setErr(e.message); }
  };
  return (
    <div className="card">
      <h3>{t('categories.title')}</h3>
      <p className="hint" style={{ marginBottom: 10 }}>
        The bank's categories are built in. Add your own, or a sub-category under one (Food &amp; drink › Coffee):
        a sub-category still counts toward its parent in totals and budgets.
      </p>
      {mine.length === 0 && <div className="hint" style={{ marginBottom: 8 }}>None of your own yet.</div>}
      {mine.map(({ c, parentLabel }) => <CategoryRow key={c.key} c={c} parentLabel={parentLabel} onChanged={onDataChanged} />)}
      <div className="row" style={{ gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
        <input type="text" value={label} maxLength={40} placeholder={t('categories.newPlaceholder')} aria-label="New category name"
          onChange={(e) => setLabel(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && label.trim()) add(); }} />
        <Select value={parent} onChange={setParent} minWidth={180}
          options={[{ value: '', label: 'On its own' }, ...parents.map((c) => ({ value: c.key, label: `Under ${c.label}` }))]} />
        <button className="btn primary" disabled={!label.trim()} onClick={add}>{t('shell.add')}</button>
      </div>
      {err && <p className="hint bad" style={{ marginTop: 6 }}>{err}</p>}
    </div>
  );
}
