import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import { api, makeTxLoader, TX_PAGE, fmtMoney, fmtMoneyExact, catLabel, catPath, today } from './api.js';
import { useCategoryOptions } from './categories.jsx';
import { fmtDate, fmtDateShort, Loading, Empty, ErrorState } from './ui.jsx';
import Select from './select.jsx';
import { IconClose, IconArrow } from './icons.jsx';
import { KindChip, TxEditor, txLabel } from './ledger.jsx';

// The transaction drawer.
//
// Every figure in FinStore is a sum of charges, and the charges behind it used
// to be a page away: click "Food $640" on Spending, land on Transactions with a
// filter, lose the page you were reading. The drawer brings the evidence to the
// figure instead — it slides over whatever you were looking at, shows exactly the
// rows that make the number, lets you fix a category where you found it wrong,
// and closes back to the same scroll position.
//
// Any page opens it through useTxDrawer(): openTx({ month, category, q,
// currency, account_id }, 'Food & drink in September').

const TxDrawerContext = createContext({ openTx: () => {} });
export const useTxDrawer = () => useContext(TxDrawerContext);

export function Drawer({ open, title, sub, onClose, children, footer }) {
  const panel = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const onKey = (e) => { if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); onClose(); } };
    window.addEventListener('keydown', onKey);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    panel.current?.focus();
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = previousOverflow;
      prevFocus?.focus?.();
    };
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="drawer-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <aside className="drawer" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} ref={panel}>
        <header className="drawer-head">
          <div style={{ minWidth: 0 }}>
            <div className="drawer-title">{title}</div>
            {sub ? <div className="hint">{sub}</div> : null}
          </div>
          <button className="icon-btn" aria-label="Close" title="Close (Esc)" onClick={onClose}><IconClose size={15} /></button>
        </header>
        <div className="drawer-body">{children}</div>
        {footer ? <footer className="drawer-foot">{footer}</footer> : null}
      </aside>
    </div>
  );
}

// Recategorising asks one question the app can't answer for you: is this
// merchant always this category, or was this one charge unusual? Both answers
// are one click, and both are reversible from the rules list on Transactions.
export function Recategorise({ tx, onDone, onCancel }) {
  const [cat, setCat] = useState(tx.subcategory || tx.category || 'OTHER');
  const options = useCategoryOptions({ current: cat });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const save = async (scope) => {
    setBusy(true);
    setErr(null);
    try {
      await api(`/transactions/${encodeURIComponent(tx.id)}/category`, { method: 'POST', body: { category: cat, scope } });
      onDone(cat, scope);
    } catch (e) {
      setErr(e.message);
      setBusy(false);
    }
  };
  return (
    <div className="recat">
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <span className="hint">File <b>{txLabel(tx)}</b> under</span>
        <Select value={cat} onChange={setCat} minWidth={180} options={options} />
      </div>
      <div className="row" style={{ gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
        <button className="btn primary" disabled={busy} onClick={() => save('merchant')}>
          Always — every charge from this merchant
        </button>
        <button className="btn" disabled={busy} onClick={() => save('transaction')}>Just this one</button>
        <button className="link-btn" onClick={onCancel}>cancel</button>
      </div>
      {err && <p className="hint" style={{ color: 'var(--bad-text)', marginTop: 6 }}>{err}</p>}
    </div>
  );
}

// Signed the way people read a statement: money in carries a plus, money out
// doesn't need a minus (it's what most rows are).
export const txAmount = (t) => (t.amount < 0 ? `+${fmtMoneyExact(-t.amount, t.currency)}` : fmtMoneyExact(t.amount, t.currency));

const categoryTitle = (t) => (t.category_source === 'rule'
  ? `You filed this under ${catLabel(t.category)} — the bank said ${catLabel(t.category_original)}. Click to change.`
  : t.category_source === 'reversal'
    ? `Matched to the original charge: this refund cancels a ${catLabel(t.category)} charge of the same amount. The bank filed it as ${catLabel(t.category_original)}. Click to change.`
    : 'Click to recategorise');

/**
 * Rows grouped under a day heading — a statement's shape, which is how people
 * find "that coffee on Tuesday". The category chip recategorises; the name
 * opens everything else about the row (kind, name, note, leave out, split).
 */
export function TxList({ rows, onChanged, showAccount = true, onOpen = null }) {
  const [editing, setEditing] = useState(null);
  const [open, setOpen] = useState(null);
  const days = [];
  for (const t of rows) {
    if (!days.length || days[days.length - 1].date !== t.date) days.push({ date: t.date, rows: [] });
    days[days.length - 1].rows.push(t);
  }
  const thisYear = today().slice(0, 4);
  return (
    <div className="txlist">
      {days.map((d) => (
        <section key={d.date}>
          <div className="tx-day">{d.date.startsWith(thisYear) ? fmtDateShort(d.date) : fmtDate(d.date)}</div>
          {d.rows.map((t) => (
            <div key={t.id} className={`tx-item${t.excluded ? ' excluded' : ''}`}>
              <div className="tx-line">
                <span className="tx-main">
                  <button className="name ellipsis tx-name" title={`${t.name}${t.note ? `\n${t.note}` : ''}\nClick for more`}
                    aria-expanded={onOpen ? undefined : open === t.id}
                    onClick={() => { setEditing(null); if (onOpen) onOpen(t); else setOpen(open === t.id ? null : t.id); }}>
                    {txLabel(t)}{t.note ? <span className="tx-note-mark" aria-label="has a note"> ✎</span> : null}
                  </button>
                  {(showAccount || t.pending) && (
                    <span className="sub tx-sub">
                      {t.pending ? <span className="chip tx-pending">pending</span> : null}
                      {showAccount && <span className="ellipsis">{t.institution_name} · {t.account_name}{t.split_of ? ' · part of a split' : ''}</span>}
                    </span>
                  )}
                </span>
                {/* One box for the chips, so a phone can stack them under the amount.
                    Skip the category chip when its label duplicates the kind chip
                    (e.g. an Income row whose category is also INCOME). */}
                <span className="tx-tags">
                  <KindChip t={t} />
                  {!(t.kind === 'income' && t.category === 'INCOME' && !t.subcategory) && (
                    <button className={`chip cat-chip${t.category_source === 'rule' ? ' corrected' : ''}`}
                      title={categoryTitle(t)} onClick={() => { setOpen(null); setEditing(editing === t.id ? null : t.id); }}>
                      {t.subcategory ? catPath(t.subcategory) : catLabel(t.category)}
                    </button>
                  )}
                </span>
                <span className={`num tx-amt${t.amount < 0 ? ' pos' : ''}`}>{txAmount(t)}</span>
              </div>
              {editing === t.id && (
                <Recategorise tx={t}
                  onCancel={() => setEditing(null)}
                  onDone={() => { setEditing(null); onChanged?.(); }} />
              )}
              {open === t.id && (
                <TxEditor tx={t} onClose={() => setOpen(null)}
                  onDone={() => { setOpen(null); onChanged?.(); }} />
              )}
            </div>
          ))}
        </section>
      ))}
    </div>
  );
}

/**
 * One row in the drawer, opened from any list of rows: what the bank said,
 * where it sits now, and every edit (category, kind, name, note, leave out,
 * split). Edits close it; the list behind reloads.
 */
export function TxDetailDrawer({ tx, onClose, onChanged }) {
  const [recat, setRecat] = useState(false);
  useEffect(() => { setRecat(false); }, [tx?.id]);
  const done = () => { onClose(); onChanged?.(); };
  return (
    <Drawer open={!!tx} title={tx ? txLabel(tx) : ''} onClose={onClose}
      sub={tx ? <>{fmtDate(tx.date)} · <span className="money">{txAmount(tx)}</span></> : ''}>
      {tx && (
        <>
          <dl className="tx-facts">
            <dt>Account</dt><dd>{[tx.institution_name, tx.account_name || tx.account_label].filter(Boolean).join(' · ')}</dd>
            <dt>Bank's description</dt><dd>{tx.name}</dd>
            <dt>Category</dt>
            <dd>
              {tx.subcategory ? catPath(tx.subcategory) : catLabel(tx.category)}{' '}
              <button className="link-btn" onClick={() => setRecat((v) => !v)}>{recat ? 'cancel' : 'change'}</button>
              {tx.category_source === 'rule' && <span className="hint"> · the bank said {catLabel(tx.category_original)}</span>}
            </dd>
            <dt>Counts as</dt><dd><KindChip t={tx} />{(!tx.kind || tx.kind === 'spend') && !tx.excluded ? 'Spending' : null}</dd>
            {tx.pending ? <><dt>Status</dt><dd>Pending</dd></> : null}
          </dl>
          {recat && <Recategorise tx={tx} onCancel={() => setRecat(false)} onDone={done} />}
          {!recat && <TxEditor tx={tx} onClose={onClose} onDone={done} />}
        </>
      )}
    </Drawer>
  );
}

function sumLine(sums, total) {
  if (!sums?.length) return `${total} transaction${total === 1 ? '' : 's'}`;
  return sums.map((s) => {
    const money = s.net >= 0 ? fmtMoney(s.net, s.currency) : `+${fmtMoney(-s.net, s.currency)} in`;
    return `${s.n} transaction${s.n === 1 ? '' : 's'} · ${money}`;
  }).join('  ·  ');
}

function TxDrawerBody({ filter, onChanged, refreshKey }) {
  const [data, setData] = useState(null);
  const [err, setErr] = useState(null);
  const [limit, setLimit] = useState(TX_PAGE);
  const [reload, setReload] = useState(0);
  const load = useRef(makeTxLoader());
  const filterKey = JSON.stringify(filter);
  useEffect(() => { setLimit(TX_PAGE); setData(null); setErr(null); }, [filterKey]);
  useEffect(() => {
    let live = true;
    setErr(null);
    load.current(filter, limit, `${refreshKey}:${reload}`)
      .then((d) => { if (live) setData(d); })
      .catch((e) => { if (live) setErr(e); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterKey, limit, reload, refreshKey]);
  if (err) return <ErrorState what="Transactions" error={err} onRetry={() => setReload((n) => n + 1)} />;
  if (!data) return <Loading />;
  return (
    <>
      <p className="hint money" style={{ marginBottom: 10 }}>{sumLine(data.sums, data.total)}</p>
      {data.rows.length
        ? <TxList rows={data.rows}
            onChanged={() => { setReload((n) => n + 1); onChanged?.(); }} />
        : <Empty>Nothing matches.</Empty>}
      {data.rows.length < data.total && (
        <div style={{ textAlign: 'center', paddingTop: 10 }}>
          <button className="btn" onClick={() => setLimit(data.rows.length + 200)}>Show more</button>
        </div>
      )}
    </>
  );
}

export function TxDrawerProvider({ children, onNavigate, onDataChanged, refreshKey }) {
  const [state, setState] = useState(null);
  const openTx = React.useCallback((filter, title) => setState({ filter: { ...filter }, title }), []);
  const close = React.useCallback(() => setState(null), []);
  return (
    <TxDrawerContext.Provider value={{ openTx }}>
      {children}
      <Drawer open={!!state} title={state?.title || 'Transactions'} onClose={close}
        footer={state && (
          <button className="link-btn" onClick={() => { const f = state.filter; close(); onNavigate({ page: 'Transactions', params: f }); }}>
            Open in Transactions <IconArrow size={11} />
          </button>
        )}>
        {state && <TxDrawerBody filter={state.filter} onChanged={onDataChanged} refreshKey={refreshKey} />}
      </Drawer>
    </TxDrawerContext.Provider>
  );
}
