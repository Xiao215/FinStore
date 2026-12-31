import React from 'react';

const I = ({ children, size = 16, sw = 1.8, ...rest }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth={sw} strokeLinecap="round" strokeLinejoin="round" {...rest}>{children}</svg>
);

/* ---- nav ---- */
export const IconReceipt = (p) => <I {...p}><path d="M5 3h14v18l-2.5-1.5L14 21l-2-1.5L10 21l-2.5-1.5L5 21z"/><path d="M9 8h6M9 12h6"/></I>;
export const IconTrend = (p) => <I {...p}><path d="M3 17l6-6 4 4 8-8"/><path d="M15 7h6v6"/></I>;
export const IconPie = (p) => <I {...p}><path d="M21 12A9 9 0 1 1 12 3"/><path d="M12 3a9 9 0 0 1 9 9h-9z"/></I>;
export const IconList = (p) => <I {...p}><path d="M8 6h13M8 12h13M8 18h13"/><circle cx="4" cy="6" r="0.8" fill="currentColor"/><circle cx="4" cy="12" r="0.8" fill="currentColor"/><circle cx="4" cy="18" r="0.8" fill="currentColor"/></I>;
export const IconUser = (p) => <I {...p}><circle cx="12" cy="8" r="3.5"/><path d="M5 20a7 7 0 0 1 14 0"/></I>;

export const IconSpark = (p) => <I {...p}><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/><path d="M18.5 16.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z"/></I>;
export const IconTarget = (p) => <I {...p}><circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="4.5"/><circle cx="12" cy="12" r="1" fill="currentColor" stroke="none"/></I>;

/* ---- insight severities & controls ---- */
export const IconAlert = (p) => <I {...p}><path d="M12 4.5l8.5 15h-17z"/><path d="M12 10v4"/><circle cx="12" cy="16.8" r="0.9" fill="currentColor" stroke="none"/></I>;
export const IconEye = (p) => <I {...p}><path d="M2.5 12S6 6 12 6s9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6z"/><circle cx="12" cy="12" r="2.8"/></I>;
export const IconInfo = (p) => <I {...p}><circle cx="12" cy="12" r="9"/><path d="M12 11v5.5"/><circle cx="12" cy="7.8" r="0.9" fill="currentColor" stroke="none"/></I>;
export const IconClose = (p) => <I {...p}><path d="M6 6l12 12M18 6L6 18"/></I>;
export const IconArrow = (p) => <I {...p}><path d="M5 12h13"/><path d="M13 6l6 6-6 6"/></I>;
export const IconRepeat = (p) => <I {...p}><path d="M4 9V7a3 3 0 0 1 3-3h10"/><path d="M14 1.5L17.5 4 14 6.5"/><path d="M20 15v2a3 3 0 0 1-3 3H7"/><path d="M10 22.5L6.5 20 10 17.5"/></I>;
export const IconPlus = (p) => <I {...p}><path d="M12 5v14M5 12h14"/></I>;
export const IconTrash = (p) => <I {...p}><path d="M4 7h16"/><path d="M9 7V5h6v2"/><path d="M6 7l1 13h10l1-13"/></I>;

/* ---- account types ---- */
export const IconBank = (p) => <I {...p}><path d="M3 9l9-6 9 6"/><path d="M4 9v9M9 9v9M15 9v9M20 9v9"/><path d="M2 21h20"/></I>;
export const IconPiggy = (p) => <I {...p}><path d="M5 11a7 6.2 0 0 1 13.6-2H21v4h-1.6a7 7 0 0 1-1.9 2.6V18h-2.8v-1.3a8.6 8.6 0 0 1-3.4 0V18H8.5v-2.4A6.4 6.4 0 0 1 5 11z"/><circle cx="15.5" cy="10" r="0.8" fill="currentColor" stroke="none"/></I>;
export const IconCard = (p) => <I {...p}><rect x="2" y="5" width="20" height="14" rx="2.5"/><path d="M2 10h20"/><path d="M6 15h4"/></I>;
export const IconLoan = (p) => <I {...p}><circle cx="12" cy="12" r="9"/><path d="M9 15l6-6"/><circle cx="9.2" cy="9.2" r="1" fill="currentColor" stroke="none"/><circle cx="14.8" cy="14.8" r="1" fill="currentColor" stroke="none"/></I>;
export const IconInvest = (p) => <I {...p}><path d="M4 19V5"/><path d="M4 19h16"/><path d="M7 15l3.5-4 3 2.5L18 8"/><path d="M15 8h3v3"/></I>;
export const IconHealth = (p) => <I {...p}><circle cx="12" cy="12" r="9"/><path d="M12 8v8M8 12h8"/></I>;

/* ---- things you add by hand ---- */
export const IconHome = (p) => <I {...p}><path d="M3.5 11L12 4l8.5 7"/><path d="M5.5 9.8V20h13V9.8"/><path d="M10 20v-5.5h4V20"/></I>;
export const IconCar = (p) => <I {...p}><path d="M4.5 16.5v2.2h-2v-2.2"/><path d="M21.5 16.5v2.2h-2v-2.2"/><path d="M3 16.5h18v-4l-1.6-.6-2-4.2a1.6 1.6 0 0 0-1.4-.9H8a1.6 1.6 0 0 0-1.4.9l-2 4.2L3 12.5z"/><circle cx="7.2" cy="14.4" r="0.9" fill="currentColor" stroke="none"/><circle cx="16.8" cy="14.4" r="0.9" fill="currentColor" stroke="none"/></I>;
export const IconCoin = (p) => <I {...p}><circle cx="12" cy="12" r="9"/><path d="M12 6.5v11"/><path d="M9 9.5h4a1.9 1.9 0 0 1 0 3.8H9h4.4a1.9 1.9 0 0 1 0 3.7H9"/></I>;
export const IconGem = (p) => <I {...p}><path d="M7 3h10l4 6-9 12L3 9z"/><path d="M3 9h18"/><path d="M12 21L8 9l3-6M12 21l4-12-3-6"/></I>;
export const IconChevron = (p) => <I {...p}><path d="M9 6l6 6-6 6"/></I>;
export const IconFilter = (p) => <I {...p}><path d="M4 6h16M7 12h10M10 18h4"/></I>;
export const IconSearch = (p) => <I {...p}><circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/></I>;
export const IconCheck = (p) => <I {...p}><path d="M5 12.5l4.5 4.5L19 7.5"/></I>;
export const IconCalendar = (p) => <I {...p}><rect x="3.5" y="5" width="17" height="15.5" rx="2.5"/><path d="M3.5 10h17M8 3v4M16 3v4"/></I>;
export const IconSync = (p) => <I {...p}><path d="M20 11a8 8 0 0 0-14.3-4.9L4 8"/><path d="M4 4v4h4"/><path d="M4 13a8 8 0 0 0 14.3 4.9L20 16"/><path d="M20 20v-4h-4"/></I>;
export const IconEyeOff = (p) => <I {...p}><path d="M3 3l18 18"/><path d="M10.6 6.1A9.6 9.6 0 0 1 12 6c6 0 9.5 6 9.5 6a17 17 0 0 1-3 3.6M6.6 7.6A16.6 16.6 0 0 0 2.5 12S6 18 12 18c1.6 0 3-.4 4.3-1"/><path d="M9.9 10a2.8 2.8 0 0 0 4 4"/></I>;
export const IconCorner = (p) => <I {...p}><path d="M9 10L5 14l4 4"/><path d="M5 14h9a5 5 0 0 0 5-5V4"/></I>;

const MANUAL_ICONS = {
  property: IconHome, vehicle: IconCar, crypto: IconCoin, cash: IconBank,
  investment: IconInvest, valuable: IconGem, other_asset: IconPiggy,
  mortgage: IconHome, student_loan: IconLoan, loan: IconLoan, credit: IconCard, other_debt: IconLoan,
};
export const manualIcon = (kind) => MANUAL_ICONS[kind] || IconPiggy;

export function typeIcon(type, subtype, manualKind) {
  if (manualKind) return manualIcon(manualKind);
  const s = (subtype || '').toLowerCase();
  if (s.includes('hsa')) return IconHealth;
  if (type === 'credit') return IconCard;
  if (type === 'loan') return IconLoan;
  if (type === 'investment') return IconInvest;
  if (s.includes('saving') || s.includes('cd') || s.includes('money market')) return IconPiggy;
  return IconBank;
}

/* FinStore mark: precision geometric F monogram on a deep slate tile with a
   crisp cobalt mid-beam. Solid vector shapes only so it stays razor-sharp down
   to a 16px favicon (index.html mirrors the same geometry). */
export function LogoMark({ size = 26 }) {
  return (
    <svg className="vault-mark" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="8" fill="#0f172a" />
      <rect x="0.5" y="0.5" width="31" height="31" rx="7.5" fill="none" stroke="rgba(255,255,255,0.14)" />
      <rect x="9.5" y="8.5" width="4" height="15" rx="1" fill="#ffffff" />
      <path d="M10.5 8.5H23.5L21 12.5H10.5V8.5Z" fill="#ffffff" />
      <path d="M10.5 14.75H19.5L17.5 18.25H10.5V14.75Z" fill="#60a5fa" />
    </svg>
  );
}

/* Institution logo (Plaid base64 png) with letter-circle fallback in a refined neutral/cool palette */
const FALLBACK_COLORS = ['#1e3a8a', '#334155', '#4338ca', '#0f766e', '#6d28d9', '#0369a1'];
const hashColor = (name) => FALLBACK_COLORS[[...(name || '?')].reduce((s, c) => s + c.charCodeAt(0), 0) % FALLBACK_COLORS.length];

export function InstLogo({ name, logo, color, size = 26 }) {
  if (logo) {
    return <img className="inst-logo" src={`data:image/png;base64,${logo}`} alt="" width={size} height={size} />;
  }
  return (
    <span className="inst-logo fallback" style={{ width: size, height: size, background: color || hashColor(name), fontSize: size * 0.5 }}>
      {(name || '?')[0].toUpperCase()}
    </span>
  );
}

/* ---- the assistant's composer ---- */
export const IconSend = (p) => <I {...p}><path d="M12 19V5"/><path d="M6 11l6-6 6 6"/></I>;
export const IconStop = (p) => <I {...p}><rect x="7" y="7" width="10" height="10" rx="1.5" fill="currentColor" stroke="none"/></I>;
export const IconCopy = (p) => <I {...p}><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></I>;
export const IconDownload = (p) => <I {...p}><path d="M12 4v11"/><path d="M7 10.5l5 5 5-5"/><path d="M5 20h14"/></I>;
export const IconSettings = (p) => <I {...p}><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.2a1.7 1.7 0 0 0-1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.2a1.7 1.7 0 0 0 1.5-1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3h.1a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.2a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8v.1a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.2a1.7 1.7 0 0 0-1.4 1z"/></I>;
export const IconGlobe = (p) => <I {...p}><circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><path d="M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18z"/></I>;
