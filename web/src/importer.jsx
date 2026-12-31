import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api, fmtMoney, catLabel, localToday, API_HEADERS } from './api.js';
import { Field, Chip, Stat, MoneyInput, ErrorState, fmtDate, parseUtc } from './ui.jsx';
import Select from './select.jsx';
import { IconClose } from './icons.jsx';
import './importer.css';

// Bringing in a statement from a bank Plaid can't reach.
//
// The server does the reading (server/importcsv.js); this file's job is to show
// what it made of the file plainly enough that a wrong guess is obvious at a
// glance — the bank it thinks this is, the columns it picked, which way it
// thinks money moves, with a real row from the file as the example — and to ask
// the one question a file sometimes can't answer: is 03/04 March or April.
//
// The columns confirmed at an import are saved for that account, so once an
// account is chosen the file is read again with them (server/importmap.js) —
// the next statement from the same place needs no mapping at all. An
// investment account takes its activity (buys, sells, dividends) or a list of
// what it holds today.
//
// The file is read in the browser and sent only to FinStore's own local API.

// The app-wide JSON parser on the server stops at 100 KB; a two-year statement
// is a few MB. The import routes accept this media type with a larger limit.
export const IMPORT_TYPE = 'application/vnd.finstore.import+json';
const MAX_BYTES = 20 * 1024 * 1024;

async function send(path, body) {
  const res = await fetch(`/api${path}`, {
    method: 'POST',
    headers: { 'Content-Type': IMPORT_TYPE, ...API_HEADERS },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw Object.assign(new Error(err.error || `${res.status}`), { status: res.status });
  }
  return res.json();
}

// Canadian bank exports are often Windows-1252, not UTF-8: read as UTF-8, an
// "é" in "Dépôt" arrives as a replacement character. A second read in the
// older encoding fixes that without asking anyone what an encoding is.
function readText(file, encoding = 'utf-8') {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result || ''));
    fr.onerror = () => reject(fr.error || new Error('The file could not be read.'));
    fr.readAsText(file, encoding);
  });
}
async function readCsvFile(file) {
  const text = await readText(file);
  return text.includes('�') ? readText(file, 'windows-1252') : text;
}

const TYPES = [
  { value: 'depository', label: 'Bank account' },
  { value: 'credit', label: 'Credit card' },
  { value: 'investment', label: 'Investment account' },
];
const SUBTYPES = {
  depository: [['checking', 'Chequing'], ['savings', 'Savings'], ['other', 'Other']],
  credit: [['credit card', 'Credit card']],
  investment: [['brokerage', 'Brokerage'], ['tfsa', 'TFSA'], ['rrsp', 'RRSP'], ['fhsa', 'FHSA'], ['resp', 'RESP'],
    ['roth', 'Roth IRA'], ['ira', 'Traditional IRA'], ['401k', '401(k)'], ['hsa', 'HSA'], ['crypto', 'Crypto'], ['other', 'Other']],
};

const truncate = (s, n = 28) => (s && s.length > n ? `${s.slice(0, n - 1)}…` : s || '');
const range = (from, to) => (from && to ? (from === to ? fmtDate(from) : `${fmtDate(from)} – ${fmtDate(to)}`) : '');
const plural = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
// SQLite's datetime('now') is UTC; shown raw, an evening import is dated tomorrow.
const importedOn = (ts) => fmtDate(localToday(parseUtc(ts)));
const dayMonth = (iso) => (iso ? new Date(`${iso}T12:00:00`).toLocaleDateString('en-US', { month: 'long', day: 'numeric' }) : '');

// ---------------------------------------------------------------- pieces --

function DropZone({ onFile, busy }) {
  const input = useRef(null);
  const [over, setOver] = useState(false);
  const pick = (files) => { if (files?.[0]) onFile(files[0]); };
  return (
    <div
      className={`imp-drop${over ? ' over' : ''}`}
      role="button" tabIndex={0}
      onClick={() => input.current?.click()}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.current?.click(); } }}
      onDragOver={(e) => { e.preventDefault(); setOver(true); }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => { e.preventDefault(); setOver(false); pick(e.dataTransfer.files); }}
    >
      <input ref={input} type="file" accept=".csv,.tsv,.txt,text/csv" hidden
        onChange={(e) => { pick(e.target.files); e.target.value = ''; }} />
      <b>{busy ? 'Reading…' : 'Drop a CSV here, or click to choose one'}</b>
      <span className="hint">
        From your bank’s website: look for “Download transactions” or “Export”, and pick CSV.
        The file stays on this computer.
      </span>
    </div>
  );
}

// One mapping dropdown. Each option shows the column's first value beside its
// name, so a file with no header row ("Column 3") is still choosable.
function ColumnSelect({ value, onChange, headers, firstRow, optional = true, none = 'None' }) {
  const options = [
    ...(optional ? [{ value: null, label: none }] : []),
    ...headers.map((h, i) => ({ value: i, label: firstRow?.[i] && firstRow[i] !== h ? `${truncate(h, 22)} — ${truncate(firstRow[i], 18)}` : truncate(h, 40) })),
  ];
  return <Select value={value ?? null} onChange={onChange} options={options} minWidth={190} />;
}

// "Loblaws 54.20 → money out ✓": the sign convention shown on a real row, so
// a backwards file is caught by reading one line rather than by noticing a
// month later that groceries became income.
function SignExample({ ex, currency }) {
  if (!ex) return null;
  const out = ex.amount > 0;
  const right = ex.expect ? (ex.expect === 'out') === out : null;
  return (
    <div className="imp-example">
      <span className="imp-ex-name">{truncate(ex.name, 34)}</span>
      <span className="imp-ex-amt">{fmtMoney(Math.abs(ex.amount), currency)}</span>
      <span className="imp-ex-arrow">→</span>
      <span>{out ? 'money out' : 'money in'}</span>
      {right === true && <span className="imp-ok" aria-label="looks right">✓</span>}
      {right === false && <span className="imp-bad">✗ that looks backwards</span>}
    </div>
  );
}

// Undo with its confirmation inline: removing hundreds of rows deserves a
// second click, but not a browser dialog.
function UndoButton({ count, onUndo, label = 'Undo this import', question = null }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  if (!asking) return <button className="btn" onClick={() => setAsking(true)}>{label}</button>;
  return (
    <span className="imp-confirm">
      <span>{question || `Remove the ${plural(count, 'transaction')} this import added?`}</span>
      <button className="btn danger" disabled={busy} onClick={async () => {
        setBusy(true); setErr(null);
        try { await onUndo(); } catch (e) { setErr(e.message); setBusy(false); }
      }}>{busy ? 'Removing…' : 'Remove them'}</button>
      <button className="link-btn" disabled={busy} onClick={() => setAsking(false)}>keep</button>
      {err && <span className="imp-err">{err}</span>}
    </span>
  );
}

function PastImports({ imports, onUndo }) {
  if (!imports.length) return null;
  return (
    <div className="imp-past">
      <div className="kind-head">Past imports</div>
      {imports.map((m) => (
        <div className="acct-row imp-past-row" key={m.id}>
          <span className="imp-past-what">
            <span className="name">{m.filename || 'Imported file'}</span>
            <span className="sub">
              into {m.account_name} · {range(m.date_from, m.date_to)} · {plural(m.present, m.format === 'holdings' ? 'holding' : 'transaction')}
              {m.skipped ? ` · ${m.skipped} skipped` : ''} · imported {importedOn(m.created_at)}
            </span>
          </span>
          <UndoButton count={m.present} label="Undo" onUndo={() => onUndo(m.id)}
            question={m.format === 'holdings' ? `Put back what ${m.account_name} held before this list?` : null} />
        </div>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------ main --

export default function CsvImport({ onDataChanged, onDone, defaultAccountId = null }) {
  const [history, setHistory] = useState(null);
  const [stale, setStale] = useState(false);
  const [file, setFile] = useState(null);           // { name, text }
  const [preview, setPreview] = useState(null);
  const [overrides, setOverrides] = useState({});
  const [reading, setReading] = useState(false);
  const [err, setErr] = useState(null);
  const [target, setTarget] = useState(defaultAccountId != null ? 'existing' : null);
  // From the address bar it arrives as text; account ids are numbers.
  const [accountId, setAccountId] = useState(defaultAccountId != null && defaultAccountId !== '' ? Number(defaultAccountId) : null);
  const [fresh, setFresh] = useState({ name: '', type: 'depository', subtype: 'checking', currency: 'CAD', balance: null });
  const [dry, setDry] = useState(null);
  const [importing, setImporting] = useState(false);
  const [result, setResult] = useState(null);
  const [showRaw, setShowRaw] = useState(false);
  const [mode, setMode] = useState('activity');      // investment accounts: 'activity' | 'holdings'
  const previewSeq = useRef(0);
  const drySeq = useRef(0);

  const loadHistory = () => api('/imports').then(setHistory).catch((e) => {
    if (e.status === 404) setStale(true);
    setHistory({ imports: [], accounts: [] });
  });
  useEffect(() => { loadHistory(); }, []);

  const accounts = history?.accounts || [];
  const account = accounts.find((a) => a.id === accountId) || null;
  const isInvestment = target === 'existing' ? account?.type === 'investment' : target === 'new' && fresh.type === 'investment';
  const holdingsMode = isInvestment && mode === 'holdings';
  // Where the file is going decides how it is read: the account's saved
  // columns, investment columns for an investment account, holdings or
  // activity.
  const ctx = {
    accountId: target === 'existing' ? accountId : null,
    accountType: target === 'new' ? fresh.type : undefined,
    mode: holdingsMode ? 'holdings' : null,
  };
  const currencies = useMemo(() => [...new Set([...accounts.map((a) => a.currency), 'CAD', 'USD'])], [accounts]);

  // Where it goes, once the history (and with it the account list) is known: an
  // account that was passed in, else a new one if there's nothing to pick from.
  useEffect(() => {
    if (!history) return;
    if (!target) setTarget(accounts.length ? 'existing' : 'new');
    // Undoing the import that created an account removes the account with it.
    if (accountId != null && !accounts.some((a) => a.id === accountId)) setAccountId(null);
  }, [history]);

  const runPreview = async (text, ov) => {
    const my = ++previewSeq.current;
    setReading(true);
    setErr(null);
    try {
      const p = await send('/import/preview', { text, ...ov });
      if (my !== previewSeq.current) return null;   // a later reading has been asked for
      setPreview(p);
      return p;
    } catch (e) {
      if (my !== previewSeq.current) return null;
      if (e.status === 404) setStale(true);
      setErr(e.message);
      return null;
    } finally {
      if (my === previewSeq.current) setReading(false);
    }
  };

  const onFile = async (f) => {
    setErr(null);
    setResult(null);
    if (f.size > MAX_BYTES) { setErr('That file is over 20 MB — larger than any statement. Try a shorter date range.'); return; }
    setReading(true);
    let text;
    try { text = await readCsvFile(f); } catch (e) { setErr(e.message); setReading(false); return; }
    setFile({ name: f.name, text });
    setOverrides({});
    setShowRaw(false);
    const p = await runPreview(text, ctx);
    if (p?.suggestedAccount) {
      const s = p.suggestedAccount;
      setFresh((cur) => ({
        ...cur,
        name: s.name || f.name.replace(/\.(csv|tsv|txt)$/i, ''),
        type: s.type,
        subtype: s.subtype,
        currency: s.currency || currencies[0] || 'CAD',
      }));
    }
  };

  const reread = (patch) => {
    const next = { ...overrides, ...patch };
    setOverrides(next);
    runPreview(file.text, { ...next, ...ctx });
  };

  // A new destination is a new reading: its saved columns, or its kind's. A
  // switch between activity and holdings starts the columns over.
  const ctxKey = JSON.stringify(ctx);
  const lastCtx = useRef(ctxKey);
  useEffect(() => {
    if (lastCtx.current === ctxKey) return;
    const modeChanged = JSON.parse(lastCtx.current).mode !== ctx.mode;
    lastCtx.current = ctxKey;
    if (!file) return;
    const next = modeChanged ? {} : overrides;
    if (modeChanged) setOverrides({});
    runPreview(file.text, { ...next, ...ctx });
  }, [ctxKey]);
  const setMapping = (field, value) => reread({ mapping: { ...preview.mapping, [field]: value } });

  const reset = () => {
    previewSeq.current++;
    setFile(null); setPreview(null); setOverrides({}); setResult(null); setDry(null); setErr(null);
  };

  // What the server should do with the file — the reading in effect, plus the target.
  const body = useMemo(() => {
    if (!file || !preview) return null;
    return {
      text: file.text,
      filename: file.name,
      mapping: preview.mapping,
      dateOrder: preview.dates?.order,
      flipSign: preview.sign?.flipSign,
      hasHeader: preview.hasHeader,
      delimiter: preview.delimiter,
      accountValue: preview.accountValue,
      mode: preview.kind === 'holdings' ? 'holdings' : null,
      ...(target === 'existing'
        ? { accountId }
        : { newAccount: { ...fresh, balance: fresh.balance === '' ? null : fresh.balance } }),
    };
  }, [file, preview, target, accountId, fresh]);

  const blockers = [];
  if (preview) {
    blockers.push(...preview.problems);
    if (preview.dates?.needsAnswer) blockers.push('Say which way round the dates are.');
    if (preview.accounts?.length > 1 && preview.accountValue == null) blockers.push('Choose which account in the file to import.');
    if (!preview.counts.readable) blockers.push('No rows can be read with these columns.');
    if (preview.kind === 'holdings' && account && !account.is_manual) {
      blockers.push(`${account.institution_name} reports this account’s holdings itself — import its activity instead.`);
    }
  }
  if (target === 'existing' && accountId == null) blockers.push('Choose the account to import into.');
  if (target === 'new' && !fresh.name.trim()) blockers.push('Give the new account a name.');
  const ready = preview && !blockers.length && !reading;

  // Into an existing account: say up front how many rows are new and how many
  // it already has, so "212 rows" doesn't become "why only 40?" afterwards.
  useEffect(() => {
    setDry(null);
    if (!ready || target !== 'existing' || !body || body.mode === 'holdings') return;
    const my = ++drySeq.current;
    send('/import', { ...body, dryRun: true })
      .then((d) => { if (my === drySeq.current) setDry(d); })
      .catch(() => {});
  }, [ready, body, history]);

  const doImport = async () => {
    setImporting(true);
    setErr(null);
    try {
      const r = await send('/import', body);
      setResult(r);
      loadHistory();
      onDataChanged?.();
    } catch (e) {
      setErr(e.message);
    } finally {
      setImporting(false);
    }
  };

  const undo = async (id) => {
    const out = await api(`/imports/${id}`, { method: 'DELETE' });
    // Whether the account went is the server's answer: an account the import
    // made is kept when something else (a goal, a rule…) refers to it.
    if (result?.importId === id) {
      setResult((r) => ({ ...r, undone: true, accountRemoved: !!out?.accountRemoved, keptBecause: out?.keptBecause || null }));
    }
    loadHistory();
    onDataChanged?.();
  };

  // The import routes answered 404: the server is older than this page.
  if (stale) return <div className="card"><h3>Import a CSV</h3><ErrorState what="Importing a CSV" /></div>;

  const cur = (target === 'existing' ? account?.currency : fresh.currency) || preview?.suggestedAccount?.currency || 'USD';
  const m = preview?.mapping;
  const twoColumns = m && m.amount == null && (m.debit != null || m.credit != null || overrides.columns);

  return (
    <div className="card imp">
      <div className="row spread">
        <h3>Import a CSV</h3>
        {onDone && <button className="icon-btn" onClick={onDone} aria-label="Close"><IconClose size={15} /></button>}
      </div>
      <p className="card-lede">
        For a bank FinStore can’t link — or history from before you linked one. Download the
        transactions from your bank’s website as CSV and drop the file here. Importing the same
        file twice adds nothing twice, and anything your linked bank already sent is skipped.
      </p>

      {result ? (
        <ImportResult result={result} currency={cur} onUndo={() => undo(result.importId)}
          onAnother={reset} onDone={onDone} />
      ) : !preview ? (
        <DropZone onFile={onFile} busy={reading} />
      ) : (
        <>
          <div className="imp-file">
            <div>
              <b>{preview.format.description}</b>
              <div className="hint">
                {file.name} · {plural(preview.counts.readable, preview.kind === 'holdings' ? 'holding' : 'transaction')}
                {preview.dateRange ? ` · ${range(preview.dateRange.from, preview.dateRange.to)}` : ''}
              </div>
            </div>
            <button className="link-btn" onClick={reset}>choose a different file</button>
          </div>

          {preview.saved && !preview.saved.applied && (
            <p className="hint">{preview.saved.reason}</p>
          )}

          {isInvestment && (
            <div className="row" style={{ gap: 10, margin: '6px 0 4px' }}>
              <b style={{ fontSize: 13.5 }}>This file lists</b>
              <div className="seg">
                <button className={mode === 'activity' ? 'active' : ''} onClick={() => setMode('activity')}>Activity</button>
                <button className={mode === 'holdings' ? 'active' : ''} onClick={() => setMode('holdings')}>What it holds today</button>
              </div>
            </div>
          )}

          {preview.kind === 'holdings' ? (
            <HoldingsReading preview={preview} cur={cur} setMapping={setMapping} />
          ) : (
          <>
          {preview.dates.ambiguous && (
            <div className={`imp-q${preview.dates.needsAnswer ? ' open' : ''}`}>
              <b>Which way round are the dates?</b>
              <p className="hint">
                Nothing in this file has a day above 12, so
                {preview.dates.example ? <> a date like <b>{preview.dates.example.raw}</b></> : ' its dates'} could be read either way.
              </p>
              <div className="seg">
                {['mdy', 'dmy'].map((o) => (
                  <button key={o} className={preview.dates.order === o ? 'active' : ''} onClick={() => reread({ dateOrder: o })}>
                    {o === 'mdy' ? 'Month first' : 'Day first'}
                    {preview.dates.example ? ` — ${dayMonth(preview.dates.example[o])}` : ''}
                    {preview.dates.suggested === o && preview.dates.needsAnswer ? ' (more likely)' : ''}
                  </button>
                ))}
              </div>
            </div>
          )}

          {preview.accounts.length > 1 && (
            <div className={`imp-q${preview.accountValue == null ? ' open' : ''}`}>
              <b>This file holds more than one account.</b>
              <p className="hint">Import one at a time — each goes into its own account in FinStore.</p>
              <Select value={preview.accountValue} minWidth={220} onChange={(v) => reread({ accountValue: v })}
                options={[{ value: null, label: 'Choose an account…' },
                  ...preview.accounts.map((a) => ({ value: a.value, label: `${a.value} (${plural(a.rows, 'row')})` }))]} />
            </div>
          )}

          <div className="kind-head">Columns</div>
          <div className="imp-map">
            <Field label="Date">
              <ColumnSelect value={m.date} optional={false} headers={preview.headers} firstRow={preview.rows[0]}
                onChange={(v) => setMapping('date', v)} />
            </Field>
            <Field label="Description">
              <ColumnSelect value={m.description[0] ?? null} optional={false} headers={preview.headers} firstRow={preview.rows[0]}
                onChange={(v) => setMapping('description', [v, ...m.description.slice(1)].filter((x) => x != null))} />
            </Field>
            <Field label="More description" hint="Optional — joined onto the first.">
              <ColumnSelect value={m.description[1] ?? null} headers={preview.headers} firstRow={preview.rows[0]}
                onChange={(v) => setMapping('description', [m.description[0], v].filter((x) => x != null))} />
            </Field>
            <Field label="Amounts are in">
              <div className="seg">
                <button className={!twoColumns ? 'active' : ''}
                  onClick={() => reread({ columns: false, mapping: { ...m, debit: null, credit: null, amount: m.amount ?? m.debit } })}>
                  One column
                </button>
                <button className={twoColumns ? 'active' : ''}
                  onClick={() => reread({ columns: true, mapping: { ...m, amount: null, debit: m.debit ?? m.amount, direction: null } })}>
                  Out and in columns
                </button>
              </div>
            </Field>
            {twoColumns ? (
              <>
                <Field label="Money out">
                  <ColumnSelect value={m.debit} headers={preview.headers} firstRow={preview.rows[0]} onChange={(v) => setMapping('debit', v)} />
                </Field>
                <Field label="Money in">
                  <ColumnSelect value={m.credit} headers={preview.headers} firstRow={preview.rows[0]} onChange={(v) => setMapping('credit', v)} />
                </Field>
              </>
            ) : (
              <Field label="Amount">
                <ColumnSelect value={m.amount} optional={false} headers={preview.headers} firstRow={preview.rows[0]}
                  onChange={(v) => setMapping('amount', v)} />
              </Field>
            )}
            <Field label="Balance" hint="Optional — fills in the account’s history.">
              <ColumnSelect value={m.balance} headers={preview.headers} firstRow={preview.rows[0]} onChange={(v) => setMapping('balance', v)} />
            </Field>
            <Field label="Category" hint="Optional — used when it matches FinStore’s.">
              <ColumnSelect value={m.category} headers={preview.headers} firstRow={preview.rows[0]} onChange={(v) => setMapping('category', v)} />
            </Field>
            {preview.kind === 'investment' && (
              <>
                <Field label="What it was" hint="A buy, a sale, a dividend…">
                  <ColumnSelect value={m.activity?.[0] ?? null} headers={preview.headers} firstRow={preview.rows[0]}
                    onChange={(v) => setMapping('activity', v == null ? [] : [v])} />
                </Field>
                <Field label="Symbol">
                  <ColumnSelect value={m.symbol} headers={preview.headers} firstRow={preview.rows[0]} onChange={(v) => setMapping('symbol', v)} />
                </Field>
                <Field label="Units">
                  <ColumnSelect value={m.quantity} headers={preview.headers} firstRow={preview.rows[0]} onChange={(v) => setMapping('quantity', v)} />
                </Field>
                <Field label="Price">
                  <ColumnSelect value={m.price} headers={preview.headers} firstRow={preview.rows[0]} onChange={(v) => setMapping('price', v)} />
                </Field>
              </>
            )}
            <Field label="First row is">
              <div className="seg">
                <button className={preview.hasHeader ? 'active' : ''} onClick={() => reread({ hasHeader: true, mapping: undefined, columns: undefined })}>Column names</button>
                <button className={!preview.hasHeader ? 'active' : ''} onClick={() => reread({ hasHeader: false, mapping: undefined, columns: undefined })}>A transaction</button>
              </div>
            </Field>
          </div>

          {!!preview.problems.length && (
            <ul className="imp-problems">{preview.problems.map((p) => <li key={p}>{p}</li>)}</ul>
          )}

          {preview.sign.mode === 'amount' ? (
            <div className="imp-sign">
              <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
                <b style={{ fontSize: 13.5 }}>In this file, spending is written as</b>
                <div className="seg">
                  <button className={preview.sign.flipSign ? 'active' : ''} onClick={() => reread({ flipSign: true })}>negative numbers</button>
                  <button className={!preview.sign.flipSign ? 'active' : ''} onClick={() => reread({ flipSign: false })}>positive numbers</button>
                </div>
                {preview.sign.confidence === 'low' && overrides.flipSign == null && <Chip tone="down">worth a check</Chip>}
              </div>
              <p className="hint">{overrides.flipSign == null ? preview.sign.reason : 'Your choice.'}</p>
              <SignExample ex={preview.examples.out} currency={cur} />
              <SignExample ex={preview.examples.in} currency={cur} />
              {!preview.examples.out && !preview.examples.in && preview.sample[0] && (
                <SignExample ex={{ ...preview.sample[0], expect: null }} currency={cur} />
              )}
            </div>
          ) : (
            <p className="hint imp-sign-note">{preview.sign.reason}</p>
          )}

          <div className="row spread" style={{ marginTop: 16 }}>
            <div className="kind-head" style={{ margin: 0 }}>How FinStore reads it</div>
            <button className="link-btn" onClick={() => setShowRaw(!showRaw)}>{showRaw ? 'hide the file' : 'show the file as it is'}</button>
          </div>
          {showRaw ? (
            <div className="imp-scroll">
              <table className="tx imp-raw">
                <thead><tr>{preview.headers.map((h, i) => <th key={i}>{h}</th>)}</tr></thead>
                <tbody>
                  {preview.rows.map((r, i) => (
                    <tr key={i}>{r.map((c, j) => <td key={j}>{truncate(c, 40)}</td>)}</tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="imp-scroll">
              <table className="tx">
                <thead>
                  <tr><th>Date</th><th>Description</th><th>Category</th><th style={{ textAlign: 'right' }}>Amount</th></tr>
                </thead>
                <tbody>
                  {preview.sample.map((r) => (
                    <tr key={r.line}>
                      <td style={{ whiteSpace: 'nowrap' }}>{fmtDate(r.date)}</td>
                      <td>{truncate(r.name, 48)}</td>
                      <td><span className="chip">{catLabel(r.category)}</span></td>
                      <td className={`num${r.amount < 0 ? ' pos' : ''}`}>
                        {r.amount < 0 ? '+' : ''}{fmtMoney(Math.abs(r.amount), r.currency || cur)}
                      </td>
                    </tr>
                  ))}
                  {!preview.sample.length && <tr><td colSpan={4} className="empty">No rows can be read with these columns.</td></tr>}
                </tbody>
              </table>
            </div>
          )}
          <SkippedNote counts={preview.counts} />
          </>
          )}

          <div className="kind-head">Into</div>
          <div className="seg" style={{ marginBottom: 12 }}>
            <button className={target === 'existing' ? 'active' : ''} disabled={!accounts.length} onClick={() => setTarget('existing')}>An account in FinStore</button>
            <button className={target === 'new' ? 'active' : ''} onClick={() => setTarget('new')}>A new account</button>
          </div>
          {target === 'existing' ? (
            <div className="imp-target">
              <Select value={accountId} minWidth={280} onChange={setAccountId}
                options={[{ value: null, label: 'Choose an account…' }, ...accounts.map((a) => ({
                  value: a.id,
                  label: `${a.name}${a.mask ? ` ••${a.mask}` : ''} · ${a.institution_name} · ${a.currency}`,
                }))]} />
              {dry && !dry.mode && (
                <p className="hint">
                  {plural(dry.inserted, 'new transaction')}
                  {dry.skipped.alreadyImported ? ` · ${dry.skipped.alreadyImported} already imported` : ''}
                  {dry.skipped.inFeed ? ` · ${dry.skipped.inFeed} already here from your bank` : ''}
                </p>
              )}
              {account && !account.is_manual && (
                <p className="hint">
                  This account syncs from {account.institution_name}. Rows the bank already sent are
                  skipped; its balance stays as the bank reports it.
                </p>
              )}
            </div>
          ) : (
            <div className="form-row imp-target">
              <Field label="Name">
                <input type="text" value={fresh.name} placeholder="e.g. Tangerine chequing"
                  onChange={(e) => setFresh({ ...fresh, name: e.target.value })} />
              </Field>
              <Field label="Kind">
                <Select value={fresh.type} minWidth={160}
                  onChange={(v) => setFresh({ ...fresh, type: v, subtype: SUBTYPES[v][0][0] })} options={TYPES} />
              </Field>
              {SUBTYPES[fresh.type].length > 1 && (
                <Field label="Type">
                  <Select value={fresh.subtype} minWidth={130} onChange={(v) => setFresh({ ...fresh, subtype: v })}
                    options={SUBTYPES[fresh.type].map(([value, label]) => ({ value, label }))} />
                </Field>
              )}
              <Field label="Currency">
                <Select value={fresh.currency} minWidth={92} onChange={(v) => setFresh({ ...fresh, currency: v })}
                  options={currencies.map((c) => ({ value: c, label: c }))} />
              </Field>
              {m.balance == null && preview.kind !== 'holdings' && (
                <Field label={fresh.type === 'credit' ? 'Owed today' : 'Balance today'}
                  hint="Optional. Without it the account counts as zero in your net worth until you add one.">
                  <MoneyInput value={fresh.balance} currency={fresh.currency} width={130}
                    onCommit={(n) => setFresh({ ...fresh, balance: n })} />
                </Field>
              )}
            </div>
          )}

          <div className="row imp-go">
            <button className="btn primary" disabled={!ready || importing} onClick={doImport}>
              {importing ? 'Importing…' : preview.kind === 'holdings'
                ? `Import ${plural(preview.counts.readable, 'holding')}`
                : `Import ${dry ? plural(dry.inserted, 'transaction') : plural(preview.counts.readable, 'transaction')}`}
            </button>
            {preview && !!blockers.length && <span className="hint">{blockers[0]}</span>}
          </div>
        </>
      )}

      {err && <p className="imp-err">{err}</p>}

      <PastImports imports={history?.imports || []} onUndo={undo} />
    </div>
  );
}

function SkippedNote({ counts }) {
  const bits = [];
  if (counts.unreadable) {
    const first = counts.unreadableSample[0];
    bits.push(`${plural(counts.unreadable, 'row')} can’t be read and will be left out${first ? ` (line ${first.line}: ${first.reason})` : ''}`);
  }
  if (counts.pending) bits.push(`${plural(counts.pending, 'row')} still pending at the bank — import again once they post`);
  if (counts.noAmount) bits.push(`${plural(counts.noAmount, 'row')} with no amount (opening balances and the like)`);
  if (counts.otherAccount) bits.push(`${plural(counts.otherAccount, 'row')} from the file’s other accounts`);
  if (!bits.length) return null;
  return <p className="hint imp-skipped">Not imported: {bits.join('; ')}.</p>;
}

// A holdings list: what was read, for the reading to be checked at a glance.
function HoldingsReading({ preview, cur, setMapping }) {
  const m = preview.mapping;
  const col = (field, label, hint, optional = true) => (
    <Field label={label} hint={hint}>
      <ColumnSelect value={field === 'description' ? (m.description[0] ?? null) : m[field]} optional={optional}
        headers={preview.headers} firstRow={preview.rows[0]}
        onChange={(v) => setMapping(field, field === 'description' ? (v == null ? [] : [v]) : v)} />
    </Field>
  );
  return (
    <>
      <div className="kind-head">Columns</div>
      <div className="imp-map">
        {col('symbol', 'Symbol')}
        {col('description', 'Name')}
        {col('quantity', 'Units')}
        {col('price', 'Price')}
        {col('value', 'Market value', 'Or units × price.')}
        {col('cost', 'Cost basis', 'Optional.')}
      </div>
      {!!preview.problems.length && (
        <ul className="imp-problems">{preview.problems.map((p) => <li key={p}>{p}</li>)}</ul>
      )}
      <p className="hint">
        The list replaces what this account holds, and its total — {fmtMoney(preview.total, cur)} — becomes the
        account’s value today.
      </p>
      <div className="imp-scroll">
        <table className="tx">
          <thead>
            <tr><th>Symbol</th><th>Name</th><th style={{ textAlign: 'right' }}>Units</th><th style={{ textAlign: 'right' }}>Value</th></tr>
          </thead>
          <tbody>
            {preview.holdings.map((h) => (
              <tr key={h.line}>
                <td>{h.cash ? 'Cash' : h.symbol || '—'}</td>
                <td>{truncate(h.name, 40)}</td>
                <td className="num">{h.quantity ?? ''}</td>
                <td className="num">{fmtMoney(h.value, h.currency || cur)}</td>
              </tr>
            ))}
            {!preview.holdings.length && <tr><td colSpan={4} className="empty">No holdings can be read with these columns.</td></tr>}
          </tbody>
        </table>
      </div>
      {preview.counts.unreadable > 0 && (
        <p className="hint imp-skipped">
          Not imported: {plural(preview.counts.unreadable, 'line')} with no value
          {preview.counts.unreadableSample[0] ? ` (line ${preview.counts.unreadableSample[0].line})` : ''}.
        </p>
      )}
    </>
  );
}

function ImportResult({ result, currency, onUndo, onAnother, onDone }) {
  if (result.mode === 'holdings' && result.undone) {
    return (
      <div className="imp-result">
        <p><b>Undone.</b> {result.accountRemoved ? `The list is gone, and so is ${result.accountName}, which it made.` : `${result.accountName} holds what it did before that list.`}</p>
        {result.keptBecause && <p className="hint">{result.keptBecause}</p>}
        <div className="row" style={{ marginTop: 12 }}>
          <button className="btn primary" onClick={onAnother}>Import a file</button>
          {onDone && <button className="btn" onClick={onDone}>Done</button>}
        </div>
      </div>
    );
  }
  if (result.mode === 'holdings') {
    return (
      <div className="imp-result">
        <p><b>{plural(result.holdings, 'holding')} imported into {result.accountName}.</b></p>
        <div className="review-grid imp-stats">
          <Stat label="Holdings" value={result.holdings.toLocaleString()} sub={`as of ${fmtDate(result.asOf)}`} />
          <Stat label="Value" value={fmtMoney(result.total, currency)} />
        </div>
        {result.rateNote && <p className="hint">{result.rateNote}</p>}
        <p className="hint">A newer list replaces this one; the columns are saved for {result.accountName}.</p>
        <div className="row" style={{ marginTop: 14, flexWrap: 'wrap' }}>
          {result.importId && <UndoButton count={result.holdings} onUndo={onUndo} question={`Put back what ${result.accountName} held before this list?`} />}
          <button className="btn" onClick={onAnother}>Import another file</button>
          {onDone && <button className="btn primary" onClick={onDone}>Done</button>}
        </div>
      </div>
    );
  }
  const s = result.skipped;
  const already = s.alreadyImported + s.inFeed;
  if (result.undone) {
    return (
      <div className="imp-result">
        <p><b>Undone.</b> The {plural(result.inserted, 'transaction')} from that import are gone{result.accountRemoved ? ', and so is the account it made' : ''}.</p>
        {result.keptBecause && <p className="hint">{result.keptBecause}</p>}
        <div className="row" style={{ marginTop: 12 }}>
          <button className="btn primary" onClick={onAnother}>Import a file</button>
          {onDone && <button className="btn" onClick={onDone}>Done</button>}
        </div>
      </div>
    );
  }
  return (
    <div className="imp-result">
      <p>
        <b>{result.inserted ? `Imported into ${result.accountName}.` : 'Nothing new in this file.'}</b>
        {!result.inserted && already ? ' Every row in it is already in FinStore.' : ''}
      </p>
      <div className="review-grid imp-stats">
        <Stat label="Added" value={result.inserted.toLocaleString()} sub={range(result.dateFrom, result.dateTo)} />
        <Stat label="Already here" value={already.toLocaleString()}
          sub={[s.alreadyImported ? `${s.alreadyImported} imported before` : null, s.inFeed ? `${s.inFeed} from your bank feed` : null].filter(Boolean).join(' · ') || null} />
        {!!s.unreadable && <Stat label="Couldn’t read" value={s.unreadable.toLocaleString()}
          sub={result.unreadableSample?.[0] ? `line ${result.unreadableSample[0].line}: ${result.unreadableSample[0].reason}` : null} />}
        {result.balances?.written > 0 && result.balances.balance != null && (
          <Stat label="Balance" value={fmtMoney(result.balances.balance, currency)} sub="from the file’s last row" />
        )}
      </div>
      {result.balances?.note && <p className="hint">{result.balances.note}</p>}
      {result.accountCreated && !result.balances?.written && !result.balances?.balance && (
        <p className="hint">
          The file had no balances, so {result.accountName} counts as zero in your net worth for now —
          add its current balance under “Added by you” on Accounts &amp; data.
        </p>
      )}
      {result.recategorised > 0 && <p className="hint">Your category rules were applied to the new rows.</p>}
      <div className="row" style={{ marginTop: 14, flexWrap: 'wrap' }}>
        {result.importId && <UndoButton count={result.inserted} onUndo={onUndo} />}
        <button className="btn" onClick={onAnother}>Import another file</button>
        {onDone && <button className="btn primary" onClick={onDone}>Done</button>}
      </div>
    </div>
  );
}
