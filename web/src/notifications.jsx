import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from './api.js';
import { MoneyInput, Chip, ErrorState, Loading, Info } from './ui.jsx';
import Select from './select.jsx';
import './notifications.css';

// The bell and its settings card (server/notify.js decides what is said).
//
// The server writes notifications at the end of a sync; everything here only
// reads them. The bell polls once a minute, which is plenty for news that
// arrives at most a few times a day, and while a FinStore tab is open it can
// also raise the browser's own notification — the one channel that needs a
// tab, and the reason it is opt-in.

const POLL_MS = 60_000;
// Same-origin event the settings card fires after "send a test", so the bell
// picks it up now rather than up to a minute later.
const REFRESH_EVENT = 'finstore:notifications';
// The highest id any tab has raised a browser notification for. Two open tabs
// would otherwise both announce the same item.
const SEEN_KEY = 'finstore.notifications.raised';

const readSeen = () => { try { return Number(localStorage.getItem(SEEN_KEY)) || 0; } catch { return 0; } };
const writeSeen = (id) => { try { localStorage.setItem(SEEN_KEY, String(id)); } catch { /* private window: fine */ } };

const browserSupported = () => typeof window !== 'undefined' && 'Notification' in window;

// "3 min ago" for today, a date for anything older — nobody wants to work out
// what "2,880 minutes ago" was.
function relTime(iso) {
  const ms = Date.now() - new Date(iso).getTime();
  const min = Math.round(ms / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} h ago`;
  if (h < 48) return 'yesterday';
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

// The lock-screen rule, applied in the browser exactly as the server applies it
// to the OS: with amounts hidden, the kind of thing and nothing more.
function textFor(item, hideAmounts) {
  const hide = hideAmounts && item.lockTitle;
  return {
    title: hide ? item.lockTitle : item.title,
    body: hide ? (item.lockBody || 'Open FinStore for the details.') : item.body,
  };
}

const BellIcon = ({ size = 16 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M6 9.5a6 6 0 0 1 12 0c0 4.5 1.8 6.5 2.5 7.5h-17C4.2 16 6 14 6 9.5z" />
    <path d="M10 20a2 2 0 0 0 4 0" />
  </svg>
);

// Where the popover goes: beside the bell when there is room (it lives in the
// sidebar), otherwise under it. Fixed to the viewport through a portal, because
// the sidebar's backdrop blur would otherwise clip and trap it.
function placement(btn, width = 360) {
  const r = btn.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const gap = 8;
  if (r.right + gap + width <= vw - 12) {
    return { left: r.right + gap, top: Math.max(12, Math.min(r.top, vh - 420)), width };
  }
  const w = Math.min(width, vw - 24);
  return { left: Math.max(12, Math.min(r.right - w, vw - w - 12)), top: r.bottom + gap, width: w };
}

export function NotificationBell({ onNavigate }) {
  const [items, setItems] = useState([]);
  const [unread, setUnread] = useState(0);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState(null);
  const btnRef = useRef(null);
  const popRef = useRef(null);
  const cursorRef = useRef(null);       // highest id this tab has fetched
  const prefsRef = useRef({ browser: false, hideAmounts: true, demo: false });
  const navRef = useRef(onNavigate);
  navRef.current = onNavigate;

  const markRead = useCallback(async (body) => {
    try {
      const r = await api('/notifications/read', { method: 'POST', body });
      setUnread(r.unread);
      const at = new Date().toISOString();
      setItems((xs) => xs.map((x) => (body.all || body.ids.includes(x.id) ? { ...x, readAt: x.readAt || at } : x)));
    } catch { /* the next poll brings the truth */ }
  }, []);

  const go = useCallback((item) => {
    if (!item.readAt) markRead({ ids: [item.id] });
    setOpen(false);
    if (item.link && navRef.current) navRef.current(item.link);
  }, [markRead]);

  const raise = useCallback((fresh) => {
    const p = prefsRef.current;
    if (!p.browser || !browserSupported() || Notification.permission !== 'granted') return;
    const seen = readSeen();
    // Demo data is fake; it raises nothing on its own. The test button is the
    // exception, because someone is sitting there waiting for it.
    const due = fresh.filter((i) => i.id > seen && !i.readAt && (!p.demo || i.category === 'test'));
    if (!due.length) return;
    writeSeen(Math.max(seen, ...fresh.map((i) => i.id)));
    for (const item of due.slice(0, 4).reverse()) {
      const { title, body } = textFor(item, p.hideAmounts);
      try {
        const n = new Notification(title, { body, tag: `finstore-${item.id}` });
        n.onclick = () => { window.focus(); go(item); n.close(); };
      } catch { /* some browsers only allow this from a service worker */ }
    }
  }, [go]);

  const poll = useCallback(async () => {
    try {
      if (cursorRef.current == null) {
        const r = await api('/notifications');
        prefsRef.current = { browser: r.browser, hideAmounts: r.hideAmounts, demo: r.demo };
        setItems(r.items);
        setUnread(r.unread);
        cursorRef.current = r.cursor;
        // What was already there when the tab opened is not news to announce.
        if (r.cursor > readSeen()) writeSeen(r.cursor);
        return;
      }
      const r = await api(`/notifications?since=${cursorRef.current}`);
      prefsRef.current = { browser: r.browser, hideAmounts: r.hideAmounts, demo: r.demo };
      setUnread(r.unread);
      cursorRef.current = Math.max(cursorRef.current, r.cursor);
      if (r.items.length) {
        setItems((xs) => {
          const known = new Set(xs.map((x) => x.id));
          return [...r.items.filter((x) => !known.has(x.id)), ...xs].slice(0, 50);
        });
        raise(r.items);
      }
    } catch { /* an old server without these routes, or a restart: try again next tick */ }
  }, [raise]);

  useEffect(() => {
    poll();
    const t = setInterval(poll, POLL_MS);
    const onVisible = () => { if (document.visibilityState === 'visible') poll(); };
    window.addEventListener(REFRESH_EVENT, poll);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(t);
      window.removeEventListener(REFRESH_EVENT, poll);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [poll]);

  // Opening shows the whole recent list, read ones included, fresh from the server.
  useEffect(() => {
    if (!open) return;
    api('/notifications').then((r) => { setItems(r.items); setUnread(r.unread); }).catch(() => {});
  }, [open]);

  useLayoutEffect(() => {
    if (!open || !btnRef.current) return undefined;
    const place = () => setPos(placement(btnRef.current));
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true); };
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const onDoc = (e) => {
      if (popRef.current?.contains(e.target) || btnRef.current?.contains(e.target)) return;
      setOpen(false);
    };
    const onKey = (e) => { if (e.key === 'Escape') { setOpen(false); btnRef.current?.focus(); } };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey); };
  }, [open]);

  const label = unread ? `Notifications, ${unread} unread` : 'Notifications';
  return (
    <>
      <button ref={btnRef} type="button" className={`nt-bell${open ? ' open' : ''}`}
        aria-label={label} title={label} aria-haspopup="dialog" aria-expanded={open}
        onClick={() => setOpen((o) => !o)}>
        <BellIcon />
        {unread > 0 && <span className="nt-badge" aria-hidden="true">{unread > 99 ? '99+' : unread}</span>}
      </button>
      {open && pos && createPortal(
        <div ref={popRef} className="nt-pop" role="dialog" aria-label="Notifications"
          style={{ left: pos.left, top: pos.top, width: pos.width }}>
          <div className="nt-head">
            <span className="nt-head-title">Notifications</span>
            {unread > 0 && (
              <button type="button" className="link-btn" onClick={() => markRead({ all: true })}>Mark all read</button>
            )}
          </div>
          {items.length === 0 ? (
            <div className="nt-empty">
              Nothing yet. After each sync FinStore checks for the few things worth telling you —
              a projected overdraft, a charge taken twice, a budget gone over — and they land here.
            </div>
          ) : (
            <div className="nt-list">
              {items.map((item) => (
                <button key={item.id} type="button" className={`nt-item${item.readAt ? '' : ' unread'}`} onClick={() => go(item)}>
                  <span className={`nt-dot sev-${item.severity}`} aria-hidden="true" />
                  <span className="nt-main">
                    <span className="nt-title">{item.title}</span>
                    {item.body ? <span className="nt-body">{item.body}</span> : null}
                    <span className="nt-time">{relTime(item.createdAt)}</span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>,
        document.body,
      )}
    </>
  );
}

// ---------- settings ----------

const HOURS = Array.from({ length: 24 }, (_, h) => ({
  value: h,
  label: h === 0 ? '12:00 AM' : h < 12 ? `${h}:00 AM` : h === 12 ? '12:00 PM' : `${h - 12}:00 PM`,
}));
const DAYS = [3, 7, 14, 21, 30, 45, 60].map((d) => ({ value: d, label: `${d} days` }));
const SEVERITY_OPTIONS = [
  { value: 'alert', label: 'Urgent only' },
  { value: 'watch', label: 'Urgent, and worth watching' },
  { value: 'info', label: 'Everything, good news included' },
];
const QUIET_MODES = [
  { value: 'queue', label: 'Hold them until it ends' },
  { value: 'skip', label: "Don't pop them; keep them in the app" },
];

function OnOff({ value, onChange, disabled = false }) {
  return (
    <div className={`seg${disabled ? ' nt-disabled' : ''}`}>
      <button type="button" disabled={disabled} className={value ? 'active' : ''} onClick={() => onChange(true)}>On</button>
      <button type="button" disabled={disabled} className={!value ? 'active' : ''} onClick={() => onChange(false)}>Off</button>
    </div>
  );
}

function SettingRow({ title, children, control }) {
  return (
    <div className="nt-row">
      <div className="nt-row-text">
        <div className="nt-row-title">{title}</div>
        {children ? <div className="nt-row-hint">{children}</div> : null}
      </div>
      <div className="nt-row-control">{control}</div>
    </div>
  );
}

const permissionNow = () => (browserSupported() ? Notification.permission : 'unsupported');

export function NotificationSettings() {
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [error, setError] = useState(null);
  const [perm, setPerm] = useState(permissionNow);
  const [test, setTest] = useState(null);
  const [testing, setTesting] = useState(false);

  const load = () => { setLoadError(null); api('/notifications/settings').then(setData).catch(setLoadError); };
  useEffect(load, []);

  const save = async (patch) => {
    setError(null);
    try { setData(await api('/notifications/settings', { method: 'PUT', body: patch })); }
    catch (e) { setError(e.message); }
  };

  // The browser asks for permission once per site, and only in answer to a
  // click — which is why this happens here and nowhere else.
  const setBrowser = async (on) => {
    if (!on) return save({ channels: { browser: false } });
    if (!browserSupported()) { setError("This browser can't show notifications."); return undefined; }
    let p = Notification.permission;
    if (p === 'default') {
      try { p = await Notification.requestPermission(); } catch { p = Notification.permission; }
    }
    setPerm(p);
    if (p !== 'granted') {
      setError(p === 'denied'
        ? "The browser is blocking notifications for this page. Allow them in the site settings (the icon left of the address), then turn this on again."
        : 'Permission was not granted, so browser notifications stay off.');
      return undefined;
    }
    return save({ channels: { browser: true } });
  };

  const sendTest = async () => {
    setTesting(true);
    setTest(null);
    try {
      const r = await api('/notifications/test', { method: 'POST' });
      setTest(r);
      window.dispatchEvent(new Event(REFRESH_EVENT));
    } catch (e) {
      setTest({ error: e.message });
    } finally {
      setTesting(false);
    }
  };

  if (loadError) return <div className="card"><h3>Notifications</h3><ErrorState what="Notification settings" error={loadError} onRetry={load} /></div>;
  if (!data) return <div className="card"><h3>Notifications</h3><Loading /></div>;
  const { settings: s, os, demo, categories } = data;

  // The computer's own notifications: not on a hosted server, where nobody
  // looks at its screen. Quiet hours hold back only those, so they go too.
  const showOs = os.supported || s.channels.os;
  const osHint = !os.supported
    ? 'Not supported on this OS.'
    : !os.available
      ? os.reason
      : `Uses ${os.method === 'osascript' ? 'macOS notifications' : os.method === 'notify-send' ? 'notify-send' : 'Windows toast notifications'}.${os.note ? ` ${os.note}` : ''}`;

  const browserHint = perm === 'unsupported'
    ? "This browser can't show notifications."
    : perm === 'denied'
      ? 'Blocked in this browser. Allow notifications for this page in its site settings to use this.'
      : 'Only while a FinStore tab is open, even in the background. Turning it on asks the browser for permission.';

  return (
    <div className="card nt-settings">
      <h3>
        Notifications
        <Info>
          After each sync FinStore looks for the few things worth interrupting you for and tells you each
          once, and again only if the number behind it changes enough to matter. Everything is worked out on
          your FinStore server; nothing goes to a push service, an email or anyone else.
        </Info>
      </h3>

      {error && <div className="nt-error" role="alert">{error}</div>}

      <div className="nt-section">Where</div>
      <SettingRow title="In FinStore" control={<Chip>always on</Chip>}>
        The bell in the sidebar, with an unread count.
      </SettingRow>
      {/* A server (hosted) has no screen to notify on: the row goes. */}
      {showOs && (
        <SettingRow title="Your computer's notifications"
          control={<OnOff value={s.channels.os} disabled={!os.available && !s.channels.os} onChange={(v) => save({ channels: { os: v } })} />}>
          {osHint}
          {demo ? ' In demo mode nothing pops on its own, since the data is made up; the test button still works.' : ''}
        </SettingRow>
      )}
      <SettingRow title="Browser notifications"
        control={<OnOff value={s.channels.browser} disabled={perm === 'unsupported'} onChange={setBrowser} />}>
        {browserHint}
      </SettingRow>

      <div className="nt-section">What</div>
      <SettingRow title="Findings to hear about"
        control={<Select value={s.minSeverity} options={SEVERITY_OPTIONS} minWidth={230} onChange={(v) => save({ minSeverity: v })} />}>
        How serious an insight has to be before it notifies. Low balance and bill reminders use their own
        thresholds below instead.
      </SettingRow>
      <div className="nt-cats">
        {categories.map((c) => {
          const on = s.categories[c.key] !== false;
          return (
            <button key={c.key} type="button" className={`nt-cat${on ? ' on' : ''}`} aria-pressed={on}
              onClick={() => save({ categories: { [c.key]: !on } })}>
              <span className="nt-check" aria-hidden="true">
                {on && (
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                    strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6L9 17l-5-5" /></svg>
                )}
              </span>
              <span className="nt-cat-text">
                <span className="nt-cat-label">{c.label}</span>
                <span className="nt-cat-hint">{c.hint}</span>
              </span>
            </button>
          );
        })}
      </div>

      <div className="nt-section">Thresholds</div>
      <SettingRow title="Low balance"
        control={(
          <span className="nt-inline">
            under <MoneyInput value={s.lowBalance.threshold} width={104}
              onCommit={(v) => save({ lowBalance: { threshold: v ?? 0 } })} />
            within <Select value={s.lowBalance.days} options={DAYS} minWidth={100}
              onChange={(v) => save({ lowBalance: { days: v } })} />
          </span>
        )}>
        When the cash forecast takes a chequing balance under this amount. $0 means only an actual
        overdraft. Each currency is checked against the same figure.
      </SettingRow>
      <SettingRow title="Bills due tomorrow"
        control={(
          <span className="nt-inline">
            over <MoneyInput value={s.billReminder.amount} width={104} placeholder="off"
              onCommit={(v) => save({ billReminder: { amount: v } })} />
          </span>
        )}>
        A scheduled payment leaving chequing tomorrow, card autopays included. Leave it empty to turn
        these off.
      </SettingRow>

      {showOs && (
        <>
          <div className="nt-section">When</div>
          <SettingRow title="Quiet hours"
            control={<OnOff value={s.quietHours.enabled} onChange={(v) => save({ quietHours: { enabled: v } })} />}>
            Applies to your computer's notifications only. The bell always updates.
          </SettingRow>
          {s.quietHours.enabled && (
            <div className="nt-quiet">
              <span className="nt-inline">
                from <Select value={s.quietHours.start} options={HOURS} minWidth={110} onChange={(v) => save({ quietHours: { start: v } })} />
                to <Select value={s.quietHours.end} options={HOURS} minWidth={110} onChange={(v) => save({ quietHours: { end: v } })} />
              </span>
              <span className="nt-inline">
                during them <Select value={s.quietHours.mode} options={QUIET_MODES} minWidth={250} onChange={(v) => save({ quietHours: { mode: v } })} />
              </span>
            </div>
          )}
        </>
      )}

      <div className="nt-section">Privacy</div>
      <SettingRow title="Hide amounts on the lock screen"
        control={<OnOff value={s.hideAmounts} onChange={(v) => save({ hideAmounts: v })} />}>
        Notifications outside the app say what kind of thing happened, like "Cash may run low on Friday",
        with no figures or merchant names. The full text is in the bell.
      </SettingRow>

      <div className="nt-test">
        <button type="button" className="btn" disabled={testing} onClick={sendTest}>
          {testing ? 'Sending…' : 'Send a test notification'}
        </button>
        {test && <span className="nt-test-result">{testResult(test, s, perm)}</span>}
      </div>
    </div>
  );
}

// Say what actually happened on each channel, including the parts that didn't
// work, rather than a cheerful "sent!".
function testResult(r, s, perm) {
  if (r.error) return `Couldn't send it: ${r.error}`;
  const parts = ['Added to the bell.'];
  if (r.os?.attempted) {
    parts.push(r.os.ok
      ? "Sent to your computer's notifications. If nothing appeared, check that they're allowed in the system settings."
      : `Your computer's notifications failed: ${r.os.error}`);
  }
  if (s.channels.browser && perm === 'granted') parts.push('The browser will show it in a moment.');
  return parts.join(' ');
}
