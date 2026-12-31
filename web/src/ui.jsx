import React, { useSyncExternalStore } from 'react';
import { fmtMoney, fmtCompact, fmtMonth, currencySymbol } from './api.js';
import { getLang, dateLocale } from './locale.js';
import { useI18n } from './i18n.jsx';
import Select from './select.jsx';

// Small shared pieces for the planning and insight pages. Anything that appears
// on more than one page lives here so the two never drift apart visually.

/**
 * A progress bar that can also show where you SHOULD be.
 * The `mark` is the pace line — without it a budget bar says "you've spent 60%"
 * when the useful sentence is "you've spent 60% and the month is 80% gone".
 */
export function ProgressBar({ pct, mark = null, tone = 'brand', height = 8, muted = false }) {
  const clamped = Math.max(0, Math.min(100, pct));
  const over = pct > 100;
  return (
    <div className={`pbar${muted ? ' muted' : ''}`} style={{ height }}>
      <div className={`pbar-fill tone-${tone}`} style={{ width: `${clamped}%` }} />
      {over && <div className="pbar-over" style={{ width: `${Math.min(100, pct - 100)}%` }} />}
      {mark != null && mark >= 0 && mark <= 100 && (
        <div className="pbar-mark" style={{ left: `${mark}%` }} title={`on pace: ${Math.round(mark)}%`} />
      )}
    </div>
  );
}

/**
 * Tiny inline history. Plain SVG rather than a chart component: at 70×22 pixels
 * a ResponsiveContainer costs more than it gives, and these need to sit inside
 * table rows without measuring anything.
 */
export function Sparkbars({ data, valueKey = 'total', width = 76, height = 22, color = 'var(--brand)', budget = null }) {
  const vals = data.map((d) => d[valueKey] || 0);
  // A reference line drawn across three empty months is a rule, not a
  // comparison — it only earns its place once there are bars to compare to.
  const enough = vals.filter((v) => v > 0).length >= 3;
  const max = Math.max(...vals, budget || 0, 1);
  const gap = 2;
  const bw = Math.max(2, (width - gap * (vals.length - 1)) / Math.max(vals.length, 1));
  return (
    <svg width={width} height={height} className="sparkbars" aria-hidden="true">
      {enough && budget != null && budget > 0 && (
        <line x1={0} x2={width} y1={height - (budget / max) * height} y2={height - (budget / max) * height}
          stroke="var(--baseline)" strokeWidth={1} />
      )}
      {vals.map((v, i) => {
        const h = Math.max(1, (v / max) * (height - 1));
        return <rect key={i} x={i * (bw + gap)} y={height - h} width={bw} height={h} rx={1}
          fill={color} opacity={budget != null && v > budget ? 1 : 0.45} />;
      })}
    </svg>
  );
}

// Tabs come in two kinds. Inside a card (a chart's period, a table's grouping)
// they are the segmented control every other choice of view uses. At the top of
// a page (variant="page") they choose a part of the page, so they look like
// navigation: an underline that slides to the chosen tab.
export function Tabs({ value, onChange, options, variant = 'seg' }) {
  if (variant === 'page') return <PageTabs value={value} onChange={onChange} options={options} />;
  return (
    <div className="seg tabs" role="tablist">
      {options.map((o) => (
        <button key={o.key} role="tab" aria-selected={value === o.key}
          className={value === o.key ? 'active' : ''} onClick={() => onChange(o.key)}>
          {o.label}
          {o.badge ? <span className="tab-badge">{o.badge}</span> : null}
        </button>
      ))}
    </div>
  );
}

function PageTabs({ value, onChange, options }) {
  const wrap = React.useRef(null);
  const [bar, setBar] = React.useState(null);
  // The indicator is measured from the chosen button, so it slides between tabs
  // of any width, and re-measured when the strip resizes (a badge arriving, the
  // window narrowing).
  React.useLayoutEffect(() => {
    const el = wrap.current;
    if (!el) return undefined;
    const measure = () => {
      const on = el.querySelector('[aria-selected="true"]');
      setBar(on ? { left: on.offsetLeft, width: on.offsetWidth } : null);
    };
    measure();
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
    ro?.observe(el);
    return () => ro?.disconnect();
  }, [value, options.length]);
  return (
    <div className="page-tabs" role="tablist" ref={wrap}>
      {options.map((o) => (
        <button key={o.key} role="tab" aria-selected={value === o.key}
          className={value === o.key ? 'active' : ''} onClick={() => onChange(o.key)}>
          {o.label}
          {o.badge ? <span className="tab-badge">{o.badge}</span> : null}
        </button>
      ))}
      {bar && <span className="page-tabs-bar" aria-hidden="true" style={{ transform: `translateX(${bar.left}px)`, width: bar.width }} />}
    </div>
  );
}

/**
 * The top of every page: title and a one-line subtitle on the left, the page's
 * own actions on the right, page tabs (`<Tabs variant="page">`) underneath.
 * The tab row is sticky: once the page scrolls under it, it frosts over and the
 * page's name slides in beside the tabs, so they stay in reach on a long page.
 * It is a sibling of the header, not inside it, because a sticky element only
 * sticks within its parent.
 */
export function PageHeader({ title, sub = null, actions = null, tabs = null }) {
  const sentinel = React.useRef(null);
  const [stuck, setStuck] = React.useState(false);
  React.useEffect(() => {
    if (!tabs || !sentinel.current || typeof IntersectionObserver !== 'function') return undefined;
    const io = new IntersectionObserver(([e]) => setStuck(!e.isIntersecting), { threshold: 0 });
    io.observe(sentinel.current);
    return () => io.disconnect();
  }, [!!tabs]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <>
      <header className={`page-head${tabs ? ' has-tabs' : ''}`}>
        <div className="ph-top">
          <div className="ph-titles">
            <h1 className="page-title">{title}</h1>
            {sub ? <div className="page-sub">{sub}</div> : null}
          </div>
          {actions ? <div className="ph-actions">{actions}</div> : null}
        </div>
      </header>
      {tabs && <div ref={sentinel} className="page-head-sentinel" aria-hidden="true" />}
      {tabs && (
        <div className={`page-tabs-row${stuck ? ' stuck' : ''}`}>
          <span className="ptr-title" aria-hidden="true">{title}</span>
          {tabs}
        </div>
      )}
    </>
  );
}

/**
 * A figure that counts up to its value when it first appears or changes, so the
 * eye lands on it. Starts from 85% of the way, not from zero: it should read as
 * the number settling, not a slot machine. Off under reduced motion.
 */
export function CountUp({ value, format, duration = 700 }) {
  const [shown, setShown] = React.useState(value);
  const from = React.useRef(null);
  React.useEffect(() => {
    if (!Number.isFinite(value)) { setShown(value); return undefined; }
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const start = from.current ?? value * 0.85;
    from.current = value;
    if (reduce || start === value) { setShown(value); return undefined; }
    let raf;
    const t0 = performance.now();
    const step = (t) => {
      const k = Math.min(1, (t - t0) / duration);
      const eased = 1 - (1 - k) ** 3;
      setShown(k >= 1 ? value : start + (value - start) * eased);
      if (k < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [value, duration]);
  return format(shown);
}

export function Chip({ children, tone = 'muted', title }) {
  return <span className={`delta-chip ${tone}`} title={title}>{children}</span>;
}

// Money entry that doesn't fight the person typing: the raw string is kept while
// focused (so "12." and a half-deleted number are allowed) and only parsed on the
// way out.
export function MoneyInput({ value, onCommit, placeholder = '0', width = 96, currency = 'USD' }) {
  const [draft, setDraft] = React.useState(null);
  const shown = draft ?? (value == null ? '' : String(value));
  const commit = () => {
    if (draft == null) return;
    const n = draft.trim() === '' ? null : Number(draft.replace(/[^0-9.-]/g, ''));
    setDraft(null);
    if (n == null || Number.isFinite(n)) onCommit(n);
  };
  return (
    <span className="money-input" style={{ width }}>
      <span className="mi-sym">{currencySymbol(currency)}</span>
      <input
        type="text" inputMode="decimal" value={shown} placeholder={placeholder}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') setDraft(null); }}
      />
    </span>
  );
}

// The three states every card and page shares, so loading, nothing-yet and
// failed look and read the same everywhere (Phase 4 shell).
// Loading holds the card's shape with shimmering lines rather than a sentence,
// so the layout doesn't jump when the figures land. The words stay for screen
// readers.
export function Loading({ what }) {
  const { t } = useI18n();
  return (
    <div className="skeleton" role="status" aria-busy="true">
      <span className="sr-only">{what ? t('shell.loading', { what }) : t('shell.loadingDefault')}</span>
      <i style={{ width: '42%' }} /><i style={{ width: '88%' }} /><i style={{ width: '64%' }} />
    </div>
  );
}

// Nothing to show yet: say so plainly, and offer the one next step if there is one.
export function Empty({ children, action = null }) {
  return (
    <div className="empty">
      {children}
      {action ? <div style={{ marginTop: 10 }}>{action}</div> : null}
    </div>
  );
}

// A part that failed. `onRetry` reloads just that part; without it, the page.
export function ErrorState({ what = 'This', error = null, onRetry = null }) {
  const { t, isZh } = useI18n();
  return (
    <div className="empty" role="alert">
      {isZh
        ? `${what}加载失败${error?.message ? `：${error.message}` : '。'}`
        : `${what} couldn't load${error?.message ? `: ${error.message}` : '.'}`}{' '}
      <button className="link-btn" onClick={onRetry || (() => window.location.reload())}>{t('shell.tryAgain')}</button>
    </div>
  );
}

// How a figure is worked out, on request (Phase 4 copy pass). A card says a
// number, then its date; the method paragraph that used to sit under it lives
// here. Opens on hover, focus or click; Escape or a click elsewhere closes it.
// `label` names it for screen readers ("How safe to spend is worked out").
export function Info({ children, label = 'How this is worked out', align = 'left' }) {
  const [open, setOpen] = React.useState(false);
  const ref = React.useRef(null);
  const id = React.useId();
  const pop = React.useRef(null);
  // Anchored to the icon, the tip can hang off a phone's edge (an icon near
  // the right of a card). Nudge it back on screen.
  React.useLayoutEffect(() => {
    const el = pop.current;
    if (!open || !el) return;
    const gutter = 8;
    const vw = document.documentElement.clientWidth;
    el.style.maxWidth = `${Math.min(300, vw - gutter * 2)}px`;
    const r = el.getBoundingClientRect();
    const dx = r.right > vw - gutter ? vw - gutter - r.right : r.left < gutter ? gutter - r.left : 0;
    if (dx) el.style.transform = `translateX(${dx}px)`;
  }, [open]);
  React.useEffect(() => {
    if (!open) return undefined;
    const away = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false); };
    const esc = (e) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', esc); };
  }, [open]);
  return (
    <span className="info" ref={ref} onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)}>
      <button type="button" className="info-btn" aria-label={label} aria-expanded={open} aria-describedby={open ? id : undefined}
        onClick={(e) => { e.stopPropagation(); setOpen((v) => !v); }} onFocus={() => setOpen(true)}
        onBlur={(e) => { if (!ref.current?.contains(e.relatedTarget)) setOpen(false); }}>
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <circle cx="12" cy="12" r="9.5" /><path d="M12 11v6" strokeLinecap="round" /><circle cx="12" cy="7.6" r="0.6" fill="currentColor" />
        </svg>
      </button>
      {open && <span role="tooltip" id={id} ref={pop} className={`info-pop ${align}`}>{children}</span>}
    </span>
  );
}

// A card's label row: the label, an optional Info, and whatever sits on the
// right (a link, a period switch).
export function CardLabel({ children, info = null, right = null }) {
  return (
    <div className="card-label-row">
      <span className="card-label">{children}{info ? <Info>{info}</Info> : null}</span>
      {right}
    </div>
  );
}

export function Field({ label, hint, children }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {hint ? <span className="field-hint">{hint}</span> : null}
    </label>
  );
}

// A number with its label, used across the review header and goal cards.
export function Stat({ label, value, sub, tone }) {
  return (
    <div className="stat-cell">
      <div className="stat-label">{label}</div>
      <div className={`stat-value${tone ? ` ${tone}` : ''}`}>{value}</div>
      {sub ? <div className="stat-delta">{sub}</div> : null}
    </div>
  );
}

function MonthArrow({ target, flip, label, onChange }) {
  return (
    <button
      type="button" className="month-step" disabled={!target}
      title={target ? `${label}: ${fmtMonth(target)}` : ''} aria-label={label}
      onClick={() => target && onChange(target)}
    >
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"
        style={flip ? { transform: 'scaleX(-1)' } : undefined}><path d="M9 6l6 6-6 6" /></svg>
    </button>
  );
}

/**
 * Month picker with step arrows — the calendar-app pattern. Adjacent months are
 * one click (the most common move by far); the dropdown stays for long jumps.
 * `months` is newest-first, so ‹ walks deeper into the list and › back out.
 */
export function MonthNav({ months, value, onChange, minWidth = 126 }) {
  const i = months.indexOf(value);
  const older = i >= 0 && i < months.length - 1 ? months[i + 1] : null;
  const newer = i > 0 ? months[i - 1] : null;
  return (
    <div className="month-nav">
      <MonthArrow target={older} flip label="Earlier month" onChange={onChange} />
      <Select value={value} onChange={onChange} minWidth={minWidth}
        options={months.map((m) => ({ value: m, label: fmtMonth(m) }))} />
      <MonthArrow target={newer} label="Later month" onChange={onChange} />
    </div>
  );
}

// ---------- privacy mode ----------
// Hiding amounts for screen sharing blurs everything marked .money (and the
// other figure classes in shell.css). A native title= tooltip can't be
// blurred, so one that carries an amount is dropped while privacy is on:
// `const tip = useMoneyTitle();` then `title={tip(\`Spent ${fmtMoney(x)}\`)}`.
const privacySubs = new Set();
const privacyNow = () => typeof document !== 'undefined' && document.body.classList.contains('privacy');
/** Turn privacy mode on or off (App.jsx owns the switch). */
export function setPrivacyMode(on) {
  document.body.classList.toggle('privacy', on);
  for (const f of privacySubs) f();
}
export function usePrivacy() {
  return useSyncExternalStore((f) => { privacySubs.add(f); return () => privacySubs.delete(f); }, privacyNow, () => false);
}
/** A title= that names an amount: none while amounts are hidden. */
export function useMoneyTitle() {
  const hidden = usePrivacy();
  return (text) => (hidden ? undefined : text);
}

/**
 * A sentence from the server with the person's own figures marked: `mine`
 * lists them exactly as written in `text` (server/tax.js, registered.js), and
 * each is set in .money so privacy mode blurs it while the published limits
 * around it stay readable.
 */
export function Mine({ text, mine }) {
  const own = [...new Set((mine || []).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!text || !own.length) return text ?? null;
  const escape = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pieces = String(text).split(new RegExp(`(${own.map(escape).join('|')})`));
  return pieces.map((p, i) => (i % 2 ? <span key={i} className="money">{p}</span> : p));
}

export const money = fmtMoney;
export const compact = fmtCompact;

export const fmtDate = (d) => (d ? new Date(d + 'T12:00:00').toLocaleDateString(dateLocale(), { month: 'short', day: 'numeric', year: 'numeric' }) : '');
export const fmtDateShort = (d) => (d ? new Date(d + 'T12:00:00').toLocaleDateString(dateLocale(), { month: 'short', day: 'numeric' }) : '');
export const fmtMonthLong = (ym) => new Date(`${ym}-15T12:00:00`).toLocaleString(dateLocale(), { month: 'long', year: 'numeric' });

// SQLite's datetime('now') is UTC written without a zone, and new Date() reads
// that as local time — every "last sync" was off by the UTC offset. Read it as
// what it is.
export const parseUtc = (s) => (s ? new Date(/Z|[+-]\d\d:?\d\d$/.test(s) ? s : `${s.replace(' ', 'T')}Z`) : null);

// "3h ago" for recent things, a date for old ones. A sync timestamp is read for
// freshness, and a relative time answers that at a glance.
export function fmtAgo(s, now = Date.now()) {
  const zh = getLang() === 'zh';
  const d = parseUtc(s);
  if (!d || Number.isNaN(d.getTime())) return zh ? '从未' : 'never';
  const mins = Math.round((now - d.getTime()) / 60000);
  if (mins < 1) return zh ? '刚刚' : 'just now';
  if (mins < 60) return zh ? `${mins}分钟前` : `${mins}m ago`;
  if (mins < 60 * 24) return zh ? `${Math.round(mins / 60)}小时前` : `${Math.round(mins / 60)}h ago`;
  if (mins < 60 * 24 * 7) return zh ? `${Math.round(mins / 1440)}天前` : `${Math.round(mins / 1440)}d ago`;
  return d.toLocaleDateString(dateLocale(), { month: 'short', day: 'numeric' });
}
