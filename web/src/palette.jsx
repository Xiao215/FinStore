import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api, fmtMoney, catLabel, localToday } from './api.js';
import { fmtDateShort, parseUtc } from './ui.jsx';
import {
  IconHome, IconCalendar, IconReceipt, IconList, IconTarget, IconTrend, IconPie,
  IconUser, IconSearch, IconCorner, IconChevron, IconRepeat, IconArrow, IconSpark, typeIcon,
} from './icons.jsx';
import { looksLikeQuestion } from './ai.jsx';
import './palette.css';

// The command palette.
//
// Eight destinations, a dozen accounts and a few hundred merchants is the size
// at which an app stops being something you look around and starts being
// something you navigate. ⌘K is the answer to that: it makes a growing app feel
// smaller, because everything is one question away instead of two clicks and a
// filter.
//
// It only ever hands work to pages that already exist — the palette knows how to
// FIND things, never how to display them.

// The nav's icon map lives in App.jsx, and importing it here would have the app
// and the palette import each other. Six entries repeated is cheaper than the
// cycle, and the blurbs are the palette's own anyway: a nav label says where you
// land, a palette row has room to say what you get. Old page names still work
// as words to type — "budgets", "trends", "insights" — because people remember
// where a thing used to be.
const PAGES = [
  { page: 'Home', icon: IconHome, blurb: 'Safe to spend, the month so far, what needs you', also: 'overview insights forecast today' },
  { page: 'Month', label: 'Spending', icon: IconCalendar, blurb: 'Where it went, categories and budgets, subscriptions', also: 'spending budgets subscriptions recurring review flow' },
  { page: 'Transactions', icon: IconList, blurb: 'Every charge, with the filters and the rules behind them', also: 'rules categories refunds activity' },
  { page: 'Wealth', icon: IconTrend, blurb: 'Net worth, accounts, investments and debt', also: 'trends investments portfolio debt payoff tax contribution room tfsa rrsp ira 401k' },
  { page: 'Plan', icon: IconTarget, blurb: 'Goals, contribution room and the tax year', also: 'goals target savings room tax' },
  { page: 'Accounts', icon: IconUser, blurb: 'Banks, CSV import, preferences and your data', also: 'connections settings export import csv logout' },
];

// The same fold server/search.js applies, so the highlight lands where the match
// was found. One character in, one character out — an offset into the folded
// string has to be an offset into the original.
const ACCENTS = 'àáâãäåçèéêëìíîïñòóôõöùúûüý';
const PLAIN = 'aaaaaaceeeeiiiinooooouuuuy';
const SEPARATORS = /[*\-.,/#]/g;
const fold = (s) => String(s ?? '').toLowerCase()
  .replace(/[^\x00-\x7f]/g, (c) => (ACCENTS.includes(c) ? PLAIN[ACCENTS.indexOf(c)] : c))
  .replace(SEPARATORS, ' ');

// Same three tiers the server ranks by, for the rows that never leave the
// browser. -1 means no match at all.
function tier(text, needle) {
  const h = fold(text);
  const n = fold(needle).trim();
  if (!n) return 0;
  if (h.startsWith(n)) return 0;
  if (h.includes(` ${n}`)) return 1;
  return h.includes(n) ? 2 : -1;
}

// Transactions filters with a LIKE, so a long bank descriptor typed in whole
// matches only the one charge it came from. Insights already truncates for the
// same reason: the head of a descriptor is the merchant, the tail is the
// per-charge junk that would exclude every other visit.
const asFilter = (name) => String(name || '').slice(0, 18);

const GROUP_CAP = 5;

const money = (n, currency) => (n < 0 ? `+${fmtMoney(-n, currency)}` : fmtMoney(n, currency));

// Highlighting the matched substring is what tells someone WHY a row is in the
// list — without it, an account matched on its official name looks like a
// mistake.
function Marked({ text, needle }) {
  const s = String(text ?? '');
  const n = fold(needle).trim();
  const h = fold(s);
  const at = n ? h.indexOf(n) : -1;
  // A fold that changed the length would put the marks a character off, which
  // reads as a rendering bug rather than a highlight.
  if (at < 0 || h.length !== s.length) return <>{s}</>;
  return (
    <>
      {s.slice(0, at)}<mark>{s.slice(at, at + n.length)}</mark>{s.slice(at + n.length)}
    </>
  );
}

/**
 * ⌘K / Ctrl-K, wherever focus happens to be.
 *
 * The parent owns `open` — it decides what else has to close when the palette
 * opens — but the key handling belongs next to the thing it opens, so it lives
 * here and the parent just calls this once.
 */
export function usePaletteHotkey(setOpen) {
  useEffect(() => {
    const onKey = (e) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
      if (e.key !== 'k' && e.key !== 'K') return;
      // Browsers bind ⌘K to the address bar; a palette that opens behind a
      // focused URL field is worse than no palette.
      e.preventDefault();
      setOpen((v) => !v);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setOpen]);
}

export default function CommandPalette({ open, onClose, onNavigate, status, onDataChanged, onAsk, thread = null }) {
  const [q, setQ] = useState('');
  const [results, setResults] = useState(null);
  const [active, setActive] = useState(0);
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState(null);
  // An API process older than this bundle has no /api/search at all. Pages still
  // navigate, which is most of what the palette is for, so it quietly offers less
  // rather than showing an error where results should be.
  const [degraded, setDegraded] = useState(false);
  // Search is also where asking starts. The Ask row is
  // always offered — hiding it while AI was off is how nobody found it — and
  // choosing it hands the question to the assistant panel and closes this. With
  // AI off the panel opens on how to turn it on. Nothing is ever sent without
  // that choice: a question is ranked first, but it is still a row to pick.
  const [aiOn, setAiOn] = useState(false);
  const inputRef = useRef(null);
  const rowRefs = useRef([]);
  const restoreFocusRef = useRef(true);

  useEffect(() => {
    if (!open) return undefined;
    restoreFocusRef.current = true;
    setQ('');
    setResults(null);
    setActive(0);
    setSyncError(null);
    api('/ai/config').then((c) => setAiOn(Boolean(c.enabled))).catch(() => setAiOn(false));
    const restore = document.activeElement;
    // The overlay covers the page; letting the page scroll under it means the
    // list and the thing behind it move together on a trackpad.
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    inputRef.current?.focus();
    return () => {
      document.body.style.overflow = previousOverflow;
      if (restoreFocusRef.current && restore instanceof HTMLElement) {
        // Defer past the triggering Enter keyup so restoring focus to the
        // sidebar Search button cannot synthesize a click that reopens this dialog.
        requestAnimationFrame(() => restore.focus());
      }
    };
  }, [open]);

  useEffect(() => {
    const needle = q.trim();
    if (!open || !needle || degraded) { setResults(null); return undefined; }
    let live = true;
    // Long enough that a fast typist makes one request per word rather than one
    // per letter, short enough that a pause feels like an answer.
    const timer = setTimeout(() => {
      api(`/search?q=${encodeURIComponent(needle)}&limit=${GROUP_CAP}`)
        .then((r) => { if (live) setResults(r); })
        .catch((e) => {
          if (!live) return;
          if (e.status === 404) setDegraded(true);
          setResults(null);
        });
    }, 120);
    return () => { live = false; clearTimeout(timer); };
  }, [q, open, degraded]);

  const runSync = () => {
    // Enter repeats while a row is selected, and a second pull mid-sync is a
    // second round of Plaid calls for nothing.
    if (syncing) return;
    setSyncing(true);
    setSyncError(null);
    api('/sync', { method: 'POST' })
      .then((r) => {
        setSyncing(false);
        const failed = r?.results?.filter((x) => !x.ok) || [];
        onDataChanged?.();
        if (failed.length) {
          setSyncError(`${failed.map((f) => f.institution).join(', ')} failed to sync`);
          return;
        }
        onClose();
      })
      .catch((e) => { setSyncing(false); setSyncError(e.message); });
  };

  const syncBlurb = syncError
    || (syncing ? 'Syncing…' : null)
    || (status?.demo ? 'Rolls the demo data forward to today' : null)
    || (status?.lastSync ? `Last synced ${fmtDateShort(localToday(parseUtc(status.lastSync)))}` : 'Pull the latest from every linked bank');

  const groups = useMemo(() => {
    const needle = q.trim();
    const actions = [
      // live: this row's meta is the only progress a sync ever reports, so it is
      // announced rather than just drawn — someone who fired it from the keyboard
      // has no reason to be watching one line of grey text.
      { key: 'act-sync', text: 'Sync now', icon: IconRepeat, label: 'Sync now', meta: syncBlurb, live: true, action: 'sync' },
      { key: 'act-export', text: 'Export your data', icon: IconArrow, label: 'Export your data', meta: 'CSV per table, or one JSON backup', nav: { page: 'Accounts', params: { tab: 'data' } } },
    ];
    const pageItems = PAGES.map((p) => ({
      key: `page-${p.page}`, text: `${p.label || p.page} ${p.page} ${p.blurb} ${p.also}`, icon: p.icon,
      label: p.label || p.page, meta: p.blurb, nav: { page: p.page },
    }));

    // A conversation already under way is one row away, so closing the panel
    // never loses the way back to it.
    const resume = thread ? [{
      key: 'act-resume', icon: IconSpark, action: 'resume',
      label: `Continue: “${thread.length > 60 ? `${thread.slice(0, 57)}…` : thread}”`, meta: 'Back to your conversation with FinStore',
    }] : [];

    if (!needle) {
      return [
        ...(resume.length ? [{ key: 'resume', title: 'Ask', items: resume }] : []),
        { key: 'pages', title: 'Go to', items: pageItems },
        { key: 'actions', title: 'Actions', items: actions },
      ];
    }

    const ranked = (items) => items
      .map((it) => ({ it, t: tier(it.text, needle) }))
      .filter((x) => x.t >= 0)
      .sort((a, b) => a.t - b.t)
      .map((x) => x.it)
      .slice(0, GROUP_CAP);

    const out = [];
    const push = (key, title, items) => { if (items.length) out.push({ key, title, items }); };
    // Never ranked against the query — it IS the query. A question goes first; a
    // word that is probably a merchant name goes last, behind the real matches.
    const askItems = [{
      key: 'act-ask', icon: IconSpark, action: 'ask',
      label: `Ask FinStore: “${needle}”`,
      meta: aiOn ? 'Answered from your own numbers, computed here' : 'AI is off — this shows how to turn it on',
    }];
    const question = looksLikeQuestion(needle);
    if (question) push('ask', 'Ask', askItems);
    push('pages', 'Pages', ranked(pageItems));
    // A sync takes seconds, and typing during those seconds would rank its row out
    // of the list — a pull still running with nothing on screen saying so, which is
    // how someone ends up starting a second one. The row is also where a failure
    // gets reported, so it stays listed until the sync has actually said how it
    // went; reopening the palette clears both.
    const actionItems = ranked(actions);
    const sync = actions.find((a) => a.action === 'sync');
    if ((syncing || syncError) && !actionItems.includes(sync)) actionItems.unshift(sync);
    push('actions', 'Actions', actionItems);
    push('accounts', 'Accounts', (results?.accounts || []).slice(0, GROUP_CAP).map((a) => ({
      key: `acct-${a.id}`,
      icon: typeIcon(a.type, a.subtype, a.manual_kind),
      label: a.name,
      meta: [a.institution, a.mask ? `••${a.mask}` : a.subtype].filter(Boolean).join(' · '),
      amount: money(a.balance, a.currency),
      // An account opens its own transactions — the filter exists now.
      nav: { page: 'Transactions', params: { account_id: a.id } },
    })));
    push('merchants', 'Merchants', (results?.merchants || []).slice(0, GROUP_CAP).map((m) => ({
      key: `merch-${m.merchant}`,
      icon: IconReceipt,
      label: m.merchant,
      meta: `${m.count} charge${m.count === 1 ? '' : 's'} · last ${fmtDateShort(m.last_date)}`,
      amount: m.spent ? money(m.spent, m.currency) : null,
      nav: { page: 'Transactions', params: { q: asFilter(m.merchant) } },
    })));
    push('categories', 'Categories', (results?.categories || []).slice(0, GROUP_CAP).map((c) => ({
      key: `cat-${c.category}`,
      icon: IconPie,
      label: catLabel(c.category),
      meta: `${c.count.toLocaleString()} transaction${c.count === 1 ? '' : 's'}`,
      nav: { page: 'Transactions', params: { category: c.category } },
    })));
    push('transactions', 'Transactions', (results?.transactions || []).slice(0, GROUP_CAP).map((t) => ({
      key: `tx-${t.id}`,
      icon: IconList,
      label: t.merchant || t.name,
      meta: `${fmtDateShort(t.date)} · ${t.account_name}`,
      amount: money(t.amount, t.currency),
      // A single charge isn't a destination anywhere in the app, so this lands on
      // the closest thing: that merchant, in the month it happened.
      nav: { page: 'Transactions', params: { q: asFilter(t.merchant || t.name), month: t.date.slice(0, 7) } },
    })));
    if (!question) push('ask', 'Ask', askItems);
    return out;
  }, [q, results, syncBlurb, syncing, syncError, aiOn, thread]);

  const flat = useMemo(() => groups.flatMap((g) => g.items), [groups]);
  const current = Math.min(active, Math.max(flat.length - 1, 0));

  useEffect(() => { rowRefs.current[current]?.scrollIntoView({ block: 'nearest' }); }, [current, groups]);

  if (!open) return null;

  const choose = (item) => {
    if (!item) return;
    if (item.action === 'sync') { runSync(); return; }
    if (item.action === 'ask') { restoreFocusRef.current = false; onClose(); onAsk?.(q.trim()); return; }
    if (item.action === 'resume') { restoreFocusRef.current = false; onClose(); onAsk?.(); return; }
    onNavigate(item.nav);
    onClose();
  };

  const move = (step) => {
    if (!flat.length) return;
    setActive((i) => (Math.min(i, flat.length - 1) + step + flat.length) % flat.length);
  };

  const onKeyDown = (e) => {
    switch (e.key) {
      case 'Escape': e.preventDefault(); onClose(); break;
      // The dialog has one thing worth focusing. Swallowing Tab keeps focus from
      // walking out into the page underneath, which is still there and still
      // clickable to a keyboard.
      case 'Tab': e.preventDefault(); break;
      case 'ArrowDown': e.preventDefault(); move(1); break;
      case 'ArrowUp': e.preventDefault(); move(-1); break;
      case 'Home': e.preventDefault(); setActive(0); break;
      case 'End': e.preventDefault(); setActive(Math.max(flat.length - 1, 0)); break;
      case 'Enter': e.preventDefault(); choose(flat[current]); break;
      default: break;
    }
  };

  let index = -1;
  const needle = q.trim();

  return (
    <div className="pal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div
        className="pal" role="dialog" aria-modal="true" aria-label="Search FinStore"
        onKeyDown={onKeyDown}
        // Clicking the footer or a gap would otherwise drop focus onto the body,
        // where the arrow keys and escape stop reaching the dialog. Refusing the
        // focus change keeps the trap closed without a list of focusable nodes;
        // the click itself still lands.
        onMouseDown={(e) => { if (e.target !== inputRef.current) { e.preventDefault(); inputRef.current?.focus(); } }}
      >
        <div className="pal-search">
          <IconSearch size={16} aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded={flat.length > 0}
            aria-controls="pal-list"
            aria-autocomplete="list"
            aria-activedescendant={flat.length ? `pal-opt-${current}` : undefined}
            autoComplete="off"
            spellCheck="false"
            placeholder={aiOn ? 'Search, or ask a question about your money…' : 'Search pages, accounts, merchants — or ask a question…'}
            value={q}
            onChange={(e) => { setQ(e.target.value); setActive(0); }}
          />
        </div>

        <div className="pal-list" id="pal-list" role="listbox" aria-label="Results">
          {groups.map((g) => (
            <div className="pal-group" role="group" key={g.key} aria-labelledby={`pal-head-${g.key}`}>
              <div className="pal-head" id={`pal-head-${g.key}`}>{g.title}</div>
              {g.items.map((item) => {
                index += 1;
                const i = index;
                const Icon = item.icon;
                return (
                  <div
                    key={item.key}
                    id={`pal-opt-${i}`}
                    ref={(el) => { rowRefs.current[i] = el; }}
                    role="option"
                    aria-selected={i === current}
                    className={`pal-row${i === current ? ' active' : ''}`}
                    // Hover moves the selection rather than drawing a second one,
                    // so the mouse and the arrow keys can never disagree about
                    // what Enter would open.
                    onMouseMove={() => { if (i !== current) setActive(i); }}
                    onClick={() => choose(item)}
                  >
                    <span className="pal-icon"><Icon size={15} aria-hidden="true" /></span>
                    <span className="pal-text">
                      <span className="pal-label"><Marked text={item.label} needle={needle} /></span>
                      {item.meta ? <span className="pal-meta" aria-live={item.live ? 'polite' : undefined}>{item.meta}</span> : null}
                    </span>
                    {item.amount ? <span className="pal-amt">{item.amount}</span> : null}
                    <span className="pal-go"><IconChevron size={13} aria-hidden="true" /></span>
                  </div>
                );
              })}
            </div>
          ))}
          {!flat.length && (
            <div className="pal-empty">
              {degraded
                ? 'Search covers pages only: the FinStore server running now is older than this page. Searching accounts and transactions works once it is updated.'
                : `Nothing matches “${q.trim()}”.`}
            </div>
          )}
        </div>

        <div className="pal-foot">
          <span><kbd>↑</kbd><kbd>↓</kbd> to move</span>
          <span><kbd><IconCorner size={11} aria-hidden="true" /></kbd> to open</span>
          <span><kbd>esc</kbd> to close</span>
        </div>
      </div>
    </div>
  );
}
