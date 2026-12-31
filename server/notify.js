import { execFile } from 'child_process';
import { isHosted } from './config.js';
import fs from 'fs';
import path from 'path';
import db, { getSetting, setSetting } from './db.js';
import { isDemo } from './plaid.js';
import { generateInsights, money } from './insights.js';
import { cashForecast } from './forecast.js';
import { upcoming } from './recurring.js';
import { freshness, staleIn } from './freshness.js';
import { intOf, flagOf } from './autosync.js';
import { today, addDays, daysBetween, activeCurrencies, round2 } from './analytics.js';
import { badRequest } from './errors.js';

// Local notifications: the few things worth interrupting someone for, said once.
//
// Everything FinStore knows is already on the Insights page; this module decides
// which of those findings deserve to come and find the person instead of waiting
// to be read. Three rules, each of which exists because the opposite is how
// notification systems get switched off:
//
//   * Once. A finding is told once per (key, fingerprint), and the fingerprint
//     only moves when the number behind it moves enough to be news. A daily sync
//     that re-announced "you're over budget on food" every morning would teach
//     anyone to ignore all of it.
//   * A handful. However much a sync turns up, at most CAP things are said, the
//     most serious first, and the rest are folded into one "and 3 more".
//   * Nothing leaves the machine. In-app always; the OS's own notification
//     centre if asked, through the binary the OS ships with; the browser only
//     while a FinStore tab is open. No push service, no email, no third party.
//
// The OS is told less than the app. A lock screen is the most public surface a
// computer has, so by default it gets "Cash may run low on Friday" and never the
// figure or the merchant.

// ---------- vocabulary ----------

// What a person can switch on and off. Every insight kind lands in one of these,
// so a new kind someone adds to insights.js is still governed by a toggle.
export const CATEGORIES = [
  { key: 'low_balance', label: 'Low balance', hint: 'Cash projected to fall under your threshold' },
  { key: 'bill_due', label: 'Bills due tomorrow', hint: 'A scheduled payment over the amount you set' },
  { key: 'duplicate_charge', label: 'Duplicate charges', hint: 'The same amount from the same place twice in a few days' },
  { key: 'bank_fees', label: 'Bank fees', hint: 'Fees charged in the last 30 days' },
  { key: 'over_budget', label: 'Over budget', hint: 'A budget that is over, or on track to be' },
  { key: 'price_increase', label: 'Price increases', hint: 'A repeating charge that went up' },
  { key: 'deadlines', label: 'Contribution deadlines', hint: 'Room that runs out, and over-contributions' },
  { key: 'goals', label: 'Goals', hint: 'Reached, or falling behind' },
  { key: 'spending', label: 'Spending pace', hint: 'Running ahead of a usual month' },
  { key: 'subscriptions', label: 'Subscriptions', hint: 'New repeating charges, and ones that stopped' },
  { key: 'debt', label: 'Debt and credit', hint: 'What a balance costs, and card utilisation' },
  { key: 'other', label: 'Anything else', hint: 'Findings that fit none of the above' },
];
const CATEGORY_KEYS = new Set(CATEGORIES.map((c) => c.key));
// Switches for findings that no longer exist (Phase 2.6 cut the "biggest
// charge" finding). A saved setting or an older tab may still send one; it is
// accepted and forgotten rather than refused.
const RETIRED_CATEGORIES = new Set(['large_charge']);

// Insight kind → category. Kinds mapped to null stay on the page and never
// notify: low_balance because the forecast check below speaks for it with the
// person's own threshold and look-ahead (saying it twice would be the first
// rule broken by design), and the rest because they are background a person
// reads when they look, not events worth a badge. (The month summaries that
// used to be listed here — savings rate, net worth, pay cycle, subscription
// total and the rest — are no longer findings at all.)
const KIND_CATEGORY = {
  low_balance: null,
  duplicate_charge: 'duplicate_charge',
  fees: 'bank_fees',
  budget: 'over_budget',
  price_increase: 'price_increase',
  contribution_room: 'deadlines',
  registered_room: 'deadlines',
  goal: 'goals',
  spend_pace: 'spending',
  category_shift: 'spending',
  new_subscription: 'subscriptions',
  ended_subscription: 'subscriptions',
  debt_cost: 'debt',
  debt_overdue: 'debt',
  credit_utilization: 'debt',
  debt_no_rate: null,
  stale_valuation: null,
};
export const categoryFor = (kind) => (kind in KIND_CATEGORY ? KIND_CATEGORY[kind] : 'other');

// Notification severity. Good news and plain information share the bottom rung:
// "goal reached" is welcome, but never more urgent than a budget overrun.
const RANK = { alert: 3, watch: 2, good: 1, info: 1 };
const SEVERITIES = ['alert', 'watch', 'info'];

// "A handful": a sync that finds more says CAP − 1 of them and one summary.
export const CAP = 4;

// ---------- settings ----------

const DEFAULTS = {
  channels: { os: false, browser: false },  // in-app is always on
  categories: Object.fromEntries(CATEGORIES.map((c) => [c.key, true])),
  minSeverity: 'alert',                     // alert | watch | info
  lowBalance: { threshold: 0, days: 14 },
  billReminder: { amount: 100 },
  quietHours: { enabled: false, start: 22, end: 8, mode: 'queue' }, // mode: queue | skip
  hideAmounts: true,
};

export function notificationSettings() {
  let saved = {};
  try { saved = JSON.parse(getSetting('notifications') || '{}') || {}; } catch { /* corrupt: defaults */ }
  return {
    ...DEFAULTS,
    ...saved,
    channels: { ...DEFAULTS.channels, ...saved.channels },
    categories: Object.fromEntries(Object.entries({ ...DEFAULTS.categories, ...saved.categories })
      .filter(([k]) => !RETIRED_CATEGORIES.has(k))),
    lowBalance: { ...DEFAULTS.lowBalance, ...saved.lowBalance },
    billReminder: { ...DEFAULTS.billReminder, ...saved.billReminder },
    quietHours: { ...DEFAULTS.quietHours, ...saved.quietHours },
  };
}

const hourOk = (h) => Number.isInteger(h) && h >= 0 && h <= 23;

export function saveNotificationSettings(patch = {}, { os = osStatus() } = {}) {
  const cur = notificationSettings();
  const next = structuredClone(cur);

  if (patch.channels) {
    for (const ch of ['os', 'browser']) {
      if (patch.channels[ch] == null) continue;
      next.channels[ch] = !!patch.channels[ch];
    }
    // Refusing beats storing a switch that silently does nothing.
    if (next.channels.os && !cur.channels.os && !os.available) throw badRequest(os.reason || 'Not supported on this OS');
  }
  if (patch.categories) {
    for (const [k, v] of Object.entries(patch.categories)) {
      if (RETIRED_CATEGORIES.has(k)) continue;
      if (!CATEGORY_KEYS.has(k)) throw badRequest(`unknown category: ${k}`);
      next.categories[k] = !!v;
    }
  }
  if (patch.minSeverity != null) {
    if (!SEVERITIES.includes(patch.minSeverity)) throw badRequest('minSeverity must be alert, watch or info');
    next.minSeverity = patch.minSeverity;
  }
  if (patch.lowBalance) {
    const { threshold, days } = patch.lowBalance;
    if (threshold != null) {
      const t = Number(threshold);
      if (!Number.isFinite(t) || t < 0) throw badRequest('the low-balance threshold must be zero or more');
      next.lowBalance.threshold = round2(t);
    }
    if (days != null) {
      const d = Number(days);
      // The forecast is only drawn sixty days out, and past that it is a guess.
      if (!Number.isInteger(d) || d < 1 || d > 60) throw badRequest('look-ahead must be 1–60 days');
      next.lowBalance.days = d;
    }
  }
  if (patch.billReminder && patch.billReminder.amount !== undefined) {
    const a = patch.billReminder.amount === null ? null : Number(patch.billReminder.amount);
    if (a !== null && (!Number.isFinite(a) || a < 0)) throw badRequest('the bill amount must be zero or more');
    next.billReminder.amount = a === null ? null : round2(a);
  }
  if (patch.quietHours) {
    const q = patch.quietHours;
    if (q.enabled != null) next.quietHours.enabled = flagOf(q.enabled, 'quiet hours');
    for (const k of ['start', 'end']) {
      if (q[k] == null) continue;
      if (!hourOk(intOf(q[k]))) throw badRequest(`quiet hours ${k} must be 0–23`);
      next.quietHours[k] = intOf(q[k]);
    }
    if (q.mode != null) {
      if (!['queue', 'skip'].includes(q.mode)) throw badRequest('quiet hours mode must be queue or skip');
      next.quietHours.mode = q.mode;
    }
  }
  if (patch.hideAmounts != null) next.hideAmounts = !!patch.hideAmounts;

  setSetting('notifications', JSON.stringify(next));
  return next;
}

// Local wall-clock hours, so "10pm to 8am" means the person's 10pm. A window
// that starts later than it ends wraps past midnight; one that starts and ends
// on the same hour is no window at all.
export function inQuietHours(now, q) {
  if (!q?.enabled || q.start === q.end) return false;
  const h = now.getHours();
  return q.start < q.end ? h >= q.start && h < q.end : h >= q.start || h < q.end;
}

// ---------- lock-screen text ----------

// "on Friday" survives a notification held until quiet hours end; "in 3 days"
// would be wrong by morning.
function whenLabel(date, asOf) {
  const d = daysBetween(asOf, date);
  if (d <= 0) return 'today';
  if (d === 1) return 'tomorrow';
  if (d < 7) return `on ${new Date(`${date}T12:00:00`).toLocaleDateString('en-US', { weekday: 'long' })}`;
  if (d < 14) return 'next week';
  return 'in the coming weeks';
}

// What a lock screen may say: the kind of thing, never the figure or the
// merchant. Merchant names come straight from bank data, and "Payment to
// Dr. Patel's clinic" is exactly as private as the amount.
const LOCK_TITLES = {
  duplicate_charge: 'A charge may have gone through twice',
  bank_fees: 'New bank fees on your accounts',
  over_budget: 'A budget needs a look',
  price_increase: 'A repeating charge went up',
  deadlines: 'A contribution deadline is coming up',
  spending: 'Spending is moving away from usual',
  subscriptions: 'A repeating charge started or stopped',
  debt: 'Something on your debts needs a look',
  bill_due: 'A bill is due tomorrow',
  other: 'FinStore noticed something',
  test: 'Test notification from FinStore',
};
const LOCK_BODY = 'Open FinStore for the details.';

function lockTitleFor(category, severity) {
  if (category === 'goals') return severity === 'good' ? 'You reached a goal' : 'A goal is falling behind';
  return LOCK_TITLES[category] || LOCK_TITLES.other;
}

// ---------- candidates ----------

const dfmt = (d) => new Date(`${d}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

// The forecast's own low point is over 30 days; the person picks the window
// here, and the threshold, so this reads the projection directly rather than
// re-deriving it. Dismissing the matching insight on the Insights page silences
// this too — it is the same finding, and the person has already said so.
//
// Told once per episode. An episode starts the first check that finds cash
// under the threshold and ends the first check that doesn't; the key names the
// day it started. It used to name the low point's date, which moves whenever
// the forecast is re-run — a day of drift, a bill dated a day later — so the
// same shortfall was a new notification every morning. Within an episode the
// only escalation is news: a dip that becomes an overdraft is said again; the
// figure moving by a day's spending is not.
const EPISODES = 'notify_lowcash_episodes';
const readEpisodes = () => {
  try { return JSON.parse(getSetting(EPISODES) || '{}') || {}; } catch { return {}; }
};

function lowCashCandidates(settings, asOf, silenced) {
  const { threshold, days } = settings.lowBalance;
  const episodes = readEpisodes();
  const before = JSON.stringify(episodes);
  const out = [];
  const fresh = freshness({ asOf });
  for (const currency of activeCurrencies()) {
    // Feeds days behind miss the paycheque that landed since: the Insights
    // page holds this finding back then (insights.js NEEDS_CURRENT_DATA), and
    // the loudest channel must not sound a false overdraft alarm it won't.
    if (staleIn(fresh, currency)) continue;
    const f = cashForecast({ currency, days, asOf });
    // No forecast is no verdict: an open episode stays open rather than ending
    // and starting again (and notifying again) around one bad sync.
    if (!f.available || f.confidence === 'none') continue;
    const horizon = addDays(asOf, days);
    const ahead = f.series.filter((p) => p.projected != null && p.date >= asOf && p.date <= horizon);
    if (!ahead.length) continue;
    const low = ahead.reduce((m, p) => (p.projected < m.projected ? p : m), ahead[0]);
    if (low.projected >= threshold) {
      delete episodes[currency];
      continue;
    }
    // An episode can't start in the future of the one already open (a check
    // re-run for an earlier date keeps the earlier start).
    if (!episodes[currency] || episodes[currency] > asOf) episodes[currency] = asOf;
    if (silenced.some((id) => id.startsWith(`overdraft-${currency}-`) || id.startsWith(`dip-${currency}-`))) continue;
    const below = low.projected < 0;
    out.push({
      key: `lowcash:${currency}:${episodes[currency]}`,
      category: 'low_balance',
      severity: below ? 'alert' : 'watch',
      // No figure in the fingerprint: the projected low wobbles by a day's
      // spending every time it is re-run, and within an episode only getting
      // worse in kind (a dip becoming an overdraft) is news.
      amount: null,
      title: below
        ? `Cash may run out around ${dfmt(low.date)}`
        : `Cash may dip to ${money(low.projected, currency)} around ${dfmt(low.date)}`,
      body: `The forecast takes your ${currency} chequing to ${money(low.projected, currency)} on ${dfmt(low.date)}${
        below ? '' : `, under the ${money(threshold, currency)} you asked to hear about`
      }. It's a projection from scheduled bills and your usual spending, not a certainty — but worth moving something across before then.`,
      lockTitle: `Cash may run low ${whenLabel(low.date, asOf)}`,
      lockBody: LOCK_BODY,
      link: { page: 'Insights' },
      score: (below ? 1000 : 500) + Math.min(400, Math.abs(low.projected) / 25),
    });
  }
  if (JSON.stringify(episodes) !== before) setSetting(EPISODES, JSON.stringify(episodes));
  return out;
}

// Payments leaving the chequing account tomorrow — the same scheduled events the
// forecast is built from, card autopays included, because tomorrow is the last
// day moving money across still helps.
function billCandidates(settings, asOf) {
  const min = settings.billReminder.amount;
  if (min == null) return [];
  const tomorrow = addDays(asOf, 1);
  const fresh = freshness({ asOf });
  return upcoming({ within: 1, asOf, scope: 'cash' })
    .filter((e) => e.direction === 'out' && e.date === tomorrow && e.amount >= min && !staleIn(fresh, e.currency))
    .map((e) => ({
      // The stream's own key: two bills to one payee on one day (rent and
      // parking to the landlord) shared a merchant-and-date key, and each
      // check compared against the other's amount and sent it again.
      key: `bill:${e.currency}:${e.key || e.merchant}:${e.date}`,
      category: 'bill_due',
      severity: 'watch',
      amount: round2(e.amount),
      title: `${e.merchant} is due tomorrow: ${e.variable ? 'about ' : ''}${money(e.amount, e.currency)}`,
      body: `Charged ${e.cadenceLabel}${e.variable ? ', and the amount varies, so this is the typical one' : ''}. FinStore dates it from the last few times it landed.`,
      lockTitle: LOCK_TITLES.bill_due,
      lockBody: LOCK_BODY,
      link: { page: 'Insights' },
      score: 500 + Math.min(400, e.amount / 25),
    }));
}

function insightCandidates(insights) {
  const out = [];
  for (const i of insights) {
    const category = categoryFor(i.kind);
    if (!category) continue;
    out.push({
      key: `insight:${i.id}`,
      category,
      severity: i.severity,
      amount: i.amount == null ? null : round2(i.amount),
      title: i.title,
      body: i.detail || '',
      lockTitle: lockTitleFor(category, i.severity),
      lockBody: LOCK_BODY,
      // Passed through as the insight has it — legacy page names and all; the
      // app shell maps them.
      link: i.link || null,
      score: i.score ?? 0,
    });
  }
  return out;
}

// Everything that could be said right now, before dedupe. Dismissed and
// snoozed insights never get here: generateInsights leaves them out, and lists
// them in `silenced` for the low-cash check, which words its own warning.
export function buildCandidates({ asOf = today(), settings = notificationSettings() } = {}) {
  const { insights, silenced = [] } = generateInsights({ asOf });
  const all = [
    ...lowCashCandidates(settings, asOf, silenced),
    ...billCandidates(settings, asOf),
    ...insightCandidates(insights),
  ];
  return all.filter((c) => settings.categories[c.category] !== false && passesSeverity(c, settings));
}

// Minimum severity is about findings. The low-cash warning and bill reminders
// already sit behind a threshold the person typed in themselves, so asking them
// to clear a second bar would only hide what they asked for.
function passesSeverity(c, settings) {
  if (c.category === 'low_balance' || c.category === 'bill_due') return true;
  return RANK[c.severity] >= RANK[settings.minSeverity];
}

// ---------- dedupe ----------

const fingerprintOf = (c) => `${c.severity}|${c.amount == null ? '' : c.amount}`;
const parseFingerprint = (fp) => {
  const [severity, amount] = String(fp || '').split('|');
  return { severity, amount: amount === '' || amount == null ? null : Number(amount) };
};

// Is this news, compared with the last time this key was told? Escalation is,
// always. A number is when it has moved by a fifth, or by $100 — but never for
// less than $10, so a fee total of $15 becoming $30 is news and an overdraft
// projection wobbling from −$512 to −$530 between two syncs is not. Compared with
// what was last *said*, not last seen, so a slow creep still surfaces once it
// adds up.
export function isMaterial(prevFp, c) {
  if (prevFp == null) return true;
  const prev = parseFingerprint(prevFp);
  if ((RANK[c.severity] || 0) > (RANK[prev.severity] || 0)) return true;
  if (prev.amount == null || c.amount == null) return false;
  const delta = Math.abs(c.amount - prev.amount);
  if (delta < 10) return false;
  return delta >= Math.abs(prev.amount) * 0.2 || delta >= 100;
}

const lastFingerprint = (key) =>
  db.prepare('SELECT fingerprint FROM notifications WHERE key = ? ORDER BY id DESC LIMIT 1').get(key)?.fingerprint ?? null;

// ---------- OS delivery ----------

// AppleScript string literal. Backslash and double quote are the only two
// characters with meaning inside one; anything else — line breaks, tabs, other
// control characters — is folded to a space, since a notification banner is one
// line anyway and a raw line break is the one thing most likely to break the
// script's structure. Titles carry merchant names straight from bank data, so
// this is the boundary between "Joe's \"Famous\" Deli" and a script someone else
// wrote.
export function appleScriptString(s) {
  const flat = String(s ?? '')
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"');
  return `"${flat}"`;
}

export const appleScriptFor = ({ title, body }) =>
  `display notification ${appleScriptString(body)} with title ${appleScriptString(title)}`;

// notify-send's body is Pango markup on most desktops: "AT&T" is a parse error.
const pangoEscape = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Windows: a toast through the WinRT API that ships with Windows PowerShell 5.1,
// attributed to PowerShell's own app id since FinStore has no installer to
// register one. The text travels in environment variables and is XML-escaped by
// PowerShell itself, so nothing from bank data is ever part of the script.
const PS_TOAST = [
  "$ErrorActionPreference = 'Stop'",
  '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
  '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
  '$t = [Security.SecurityElement]::Escape($env:FINSTORE_NOTIFY_TITLE)',
  '$b = [Security.SecurityElement]::Escape($env:FINSTORE_NOTIFY_BODY)',
  '$x = New-Object Windows.Data.Xml.Dom.XmlDocument',
  '$x.LoadXml("<toast><visual><binding template=`"ToastGeneric`"><text>$t</text><text>$b</text></binding></visual></toast>")',
  "$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
  '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($x))',
].join('\n');

const executable = (p) => { try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; } };
const onPath = (bin) => (process.env.PATH || '').split(path.delimiter).filter(Boolean)
  .map((d) => path.join(d, bin)).find(executable) || null;

// What this machine can do, worked out without running anything.
export function osStatus(platform = process.platform, { hosted = isHosted() } = {}) {
  // On a server nobody is looking at its screen. Notifications still land in
  // the app and, while a tab is open, in the browser.
  if (hosted) {
    return { platform, hosted: true, supported: false, available: false, method: null, reason: 'FinStore runs on a server, so alerts appear in the app and in your browser instead.' };
  }
  if (platform === 'darwin') {
    const bin = '/usr/bin/osascript';
    return executable(bin)
      ? {
        platform, supported: true, available: true, method: 'osascript', bin,
        note: 'macOS shows these as coming from Script Editor, and the first one may need allowing in System Settings → Notifications → Script Editor.',
      }
      : { platform, supported: true, available: false, method: 'osascript', reason: 'osascript was not found at /usr/bin/osascript.' };
  }
  if (platform === 'linux') {
    const bin = onPath('notify-send');
    return bin
      ? { platform, supported: true, available: true, method: 'notify-send', bin }
      : { platform, supported: true, available: false, method: 'notify-send', reason: 'notify-send is not installed (it usually comes in libnotify-bin or libnotify).' };
  }
  if (platform === 'win32') {
    const bin = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return fs.existsSync(bin)
      ? { platform, supported: true, available: true, method: 'powershell', bin, note: 'Toasts appear as coming from Windows PowerShell.' }
      : { platform, supported: true, available: false, method: 'powershell', reason: 'Windows PowerShell was not found.' };
  }
  return { platform, supported: false, available: false, method: null, reason: 'Not supported on this OS.' };
}

const run = (bin, args, opts = {}) => new Promise((resolve, reject) => {
  // execFile with an argument array: no shell ever sees the text.
  execFile(bin, args, { timeout: 15_000, windowsHide: true, ...opts }, (err) => (err ? reject(err) : resolve()));
});

function systemSender({ title, body }) {
  const s = osStatus();
  if (!s.available) return Promise.reject(new Error(s.reason || 'Not supported on this OS.'));
  if (s.method === 'osascript') return run(s.bin, ['-e', appleScriptFor({ title, body })]);
  if (s.method === 'notify-send') return run(s.bin, ['--app-name=FinStore', '--', String(title), pangoEscape(body)]);
  return run(s.bin, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_TOAST], {
    env: { ...process.env, FINSTORE_NOTIFY_TITLE: String(title), FINSTORE_NOTIFY_BODY: String(body) },
  });
}

// Swappable so the tests never put anything on a real screen.
let osSender = systemSender;
export function setOsSender(fn) {
  const prev = osSender;
  osSender = fn || systemSender;
  return prev;
}

const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

// The text that goes to the OS (and the browser): the lock-screen version when
// amounts are hidden, the full one otherwise, clipped to what a banner shows.
export function osText(row, { hideAmounts }) {
  const title = hideAmounts && row.lock_title ? row.lock_title : row.title;
  const body = hideAmounts && row.lock_title ? (row.lock_body || LOCK_BODY) : row.body;
  return { title: clip(String(title || 'FinStore'), 120), body: clip(String(body || ''), 240) };
}

async function sendToOs(rows, settings, now, sender = osSender) {
  const stamp = db.prepare('UPDATE notifications SET os_delivered_at = ?, os_queued = 0 WHERE id = ?');
  let delivered = 0;
  for (const row of rows) {
    try {
      await sender(osText(row, settings));
      stamp.run(now.toISOString(), row.id);
      delivered++;
    } catch (e) {
      // A notification that failed to pop is still in the app; one failure is
      // not worth retrying into a loop of them.
      db.prepare('UPDATE notifications SET os_queued = 0 WHERE id = ?').run(row.id);
      console.error(`[FinStore] OS notification failed: ${e.message}`);
    }
  }
  return delivered;
}

// ---------- record + deliver ----------

const insertRow = (r) => db.prepare(`
  INSERT INTO notifications (key, fingerprint, category, severity, title, body, lock_title, lock_body, link, created_at, read_at, os_queued)
  VALUES (@key, @fingerprint, @category, @severity, @title, @body, @lock_title, @lock_body, @link, @created_at, @read_at, @os_queued)`).run(r).lastInsertRowid;

const sortCandidates = (cs) => [...cs].sort((a, b) => ((RANK[b.severity] || 0) - (RANK[a.severity] || 0)) || ((b.score || 0) - (a.score || 0)));

/**
 * Dedupe, cap, store, and hand to the OS.
 *
 * `auto` is false only for the test button: a test always pops (if the OS
 * channel is on), demo mode or not, quiet hours or not, because the person is
 * sitting there waiting to see it.
 */
export async function recordAndDeliver(candidates, {
  now = new Date(), settings = notificationSettings(), demo = isDemo(), auto = true, hosted = isHosted(), sender = osSender,
} = {}) {
  const fresh = sortCandidates(candidates).filter((c) => isMaterial(lastFingerprint(c.key), c));
  if (!fresh.length) return { created: [], os: 'none' };

  const created = now.toISOString();
  const folded = fresh.length > CAP ? fresh.slice(CAP - 1) : [];
  const shown = folded.length ? fresh.slice(0, CAP - 1) : fresh;

  // Whether the OS hears about this batch, and when. Demo data is fake, and a
  // demo that filled the real notification centre with fake overdrafts would be
  // a bad first impression of a finance app.
  // Hosted, nobody is looking at the server's screen: no osascript or
  // notify-send at all, whatever the setting says (it may have been switched
  // on while FinStore still ran on the Mac). The app and the browser carry them.
  let os = 'off';
  if (settings.channels.os && hosted) os = 'hosted';
  else if (settings.channels.os) {
    if (auto && demo) os = 'demo';
    else if (auto && inQuietHours(now, settings.quietHours)) os = settings.quietHours.mode === 'queue' ? 'queued' : 'skipped';
    else os = 'now';
  }
  // Only rows held back by quiet hours enter the queue; rows delivered now are
  // sent directly so a concurrent flushQueued tick cannot double-deliver them.
  const queueFlag = os === 'queued' ? 1 : 0;

  const rows = db.transaction(() => {
    const out = [];
    for (const c of shown) {
      const row = {
        key: c.key, fingerprint: fingerprintOf(c), category: c.category, severity: c.severity,
        title: c.title, body: c.body || '', lock_title: c.lockTitle || null, lock_body: c.lockBody || null,
        link: c.link ? JSON.stringify(c.link) : null, created_at: created, read_at: null, os_queued: queueFlag,
      };
      out.push({ ...row, id: Number(insertRow(row)) });
    }
    if (folded.length) {
      // The folded ones are recorded — so the next sync doesn't raise them as
      // new — but already read, so they never ring anything. The summary is
      // what rings, and the list still shows them for anyone who opens it.
      for (const c of folded) {
        insertRow({
          key: c.key, fingerprint: fingerprintOf(c), category: c.category, severity: c.severity,
          title: c.title, body: c.body || '', lock_title: c.lockTitle || null, lock_body: c.lockBody || null,
          link: c.link ? JSON.stringify(c.link) : null, created_at: created, read_at: created, os_queued: 0,
        });
      }
      const n = folded.length;
      const summary = {
        key: `summary:${created}`, fingerprint: '', category: 'summary',
        severity: folded.reduce((s, c) => (RANK[c.severity] > RANK[s] ? c.severity : s), folded[0].severity),
        title: `And ${n} more`,
        body: `Also: ${folded.slice(0, 4).map((c) => c.title).join('; ')}${n > 4 ? `; and ${n - 4} others` : ''}.`,
        lock_title: `And ${n} more from FinStore`, lock_body: LOCK_BODY,
        link: JSON.stringify({ page: 'Insights' }), created_at: created, read_at: null, os_queued: queueFlag,
      };
      out.push({ ...summary, id: Number(insertRow(summary)) });
    }
    return out;
  })();

  if (os === 'now') await sendToOs(rows, settings, now, sender);
  return { created: rows, folded: folded.length, os };
}

// Called once at the end of every sync — manual or scheduled — and at boot.
// Never throws: a notification problem must not turn a good sync into a failed
// one.
let lastRunDate = null;
export async function notifyAfterSync({ now = new Date(), ...opts } = {}) {
  try {
    const settings = opts.settings || notificationSettings();
    lastRunDate = today();
    const candidates = buildCandidates({ asOf: lastRunDate, settings });
    return await recordAndDeliver(candidates, { now, settings, ...opts });
  } catch (e) {
    console.error(`[FinStore] notifications: ${e.message}`);
    return { created: [], error: e.message };
  }
}

// What quiet hours held back, said once they end. Anything older than a day is
// dropped rather than delivered: yesterday's news arriving at 8am is noise, and
// it is still in the app. More than a handful at once becomes one line.
let flushing = false;
export async function flushQueued({ now = new Date(), settings = notificationSettings(), demo = isDemo(), hosted = isHosted() } = {}) {
  if (flushing) return 0;
  flushing = true;
  try {
    if (hosted) {
      // Anything queued before the move to a server stays in the app only.
      db.prepare('UPDATE notifications SET os_queued = 0 WHERE os_queued = 1').run();
      return 0;
    }
    if (!settings.channels.os || demo || inQuietHours(now, settings.quietHours)) return 0;
    const cutoff = new Date(now.getTime() - 86_400_000).toISOString();
    db.prepare('UPDATE notifications SET os_queued = 0 WHERE os_queued = 1 AND created_at < ?').run(cutoff);
    const rows = db.prepare('SELECT * FROM notifications WHERE os_queued = 1 AND read_at IS NULL ORDER BY id').all();
    db.prepare('UPDATE notifications SET os_queued = 0 WHERE os_queued = 1 AND read_at IS NOT NULL').run();
    if (!rows.length) return 0;
    if (rows.length <= CAP) {
      return await sendToOs(rows, settings, now);
    } else {
      const ids = rows.map((r) => r.id);
      let delivered = false;
      try {
        await osSender({ title: 'FinStore', body: `${rows.length} notifications came in overnight. Open FinStore to see them.` });
        delivered = true;
      } catch (e) {
        console.error(`[FinStore] OS notification failed: ${e.message}`);
      }
      if (delivered) {
        db.prepare(`UPDATE notifications SET os_queued = 0, os_delivered_at = ? WHERE id IN (${ids.map(() => '?').join(',')})`).run(now.toISOString(), ...ids);
        return rows.length;
      } else {
        db.prepare(`UPDATE notifications SET os_queued = 0 WHERE id IN (${ids.map(() => '?').join(',')})`).run(...ids);
        return 0;
      }
    }
  } finally {
    flushing = false;
  }
}

// Boot: one catch-up pass (a machine asleep through the morning sync should
// still hear about today), then a minute timer that releases what quiet hours
// held and re-checks once when the date rolls over — "due tomorrow" and the
// forecast's window both move with the calendar, not only with syncs.
export function startNotifications() {
  setTimeout(() => notifyAfterSync().catch(() => {}), 3_000);
  setInterval(() => {
    flushQueued().catch((e) => console.error('[FinStore] notifications flush:', e.message));
    if (lastRunDate && lastRunDate !== today()) notifyAfterSync().catch(() => {});
  }, 60_000);
}

// ---------- reading ----------

const shape = (r) => ({
  id: r.id,
  key: r.key,
  category: r.category,
  severity: r.severity,
  title: r.title,
  body: r.body,
  lockTitle: r.lock_title,
  lockBody: r.lock_body,
  link: r.link ? JSON.parse(r.link) : null,
  createdAt: r.created_at,
  readAt: r.read_at,
  osDeliveredAt: r.os_delivered_at,
});

const unreadCount = () => db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE read_at IS NULL').get().n;
const maxId = () => db.prepare('SELECT MAX(id) AS m FROM notifications').get().m || 0;

// Without `since`: the recent list, for the bell's popover. With it: only what
// arrived after that id and is still unread — what a browser tab should raise.
export function listNotifications({ since = null, limit = 50 } = {}) {
  const rows = since == null
    ? db.prepare('SELECT * FROM notifications ORDER BY id DESC LIMIT ?').all(limit)
    : db.prepare('SELECT * FROM notifications WHERE id > ? AND read_at IS NULL ORDER BY id DESC LIMIT ?').all(since, limit);
  return { items: rows.map(shape), unread: unreadCount(), cursor: maxId() };
}

export function markRead({ ids = null, all = false, now = new Date() } = {}) {
  const at = now.toISOString();
  if (all) {
    db.prepare('UPDATE notifications SET read_at = ? WHERE read_at IS NULL').run(at);
  } else {
    if (!Array.isArray(ids)) throw badRequest('ids (a list) or all: true is required');
    const list = ids.map(Number).filter(Number.isInteger).slice(0, 1000);
    if (!list.length) throw badRequest('ids (a list) or all: true is required');
    db.prepare(`UPDATE notifications SET read_at = ? WHERE read_at IS NULL AND id IN (${list.map(() => '?').join(',')})`).run(at, ...list);
  }
  return { unread: unreadCount() };
}

// The test button: one row in the app, and through the OS if that channel is
// on — ignoring demo mode and quiet hours, since the person is waiting for it.
export async function sendTest({ now = new Date(), settings = notificationSettings() } = {}) {
  const candidate = {
    key: `test:${now.toISOString()}`,
    category: 'test',
    severity: 'info',
    amount: null,
    title: 'Test notification',
    // Hosted, the server is somebody's machine, not "your computer".
    body: `Notifications from FinStore will look like this. Nothing here left ${isHosted() ? 'your FinStore server' : 'your computer'}.`,
    lockTitle: LOCK_TITLES.test,
    lockBody: LOCK_BODY,
    link: null,
  };
  // Wrap the sender per-call (never mutating module-global osSender) so
  // concurrent test/background notifications cannot interfere with each other.
  const baseSender = osSender;
  let osError = null;
  const sender = async (msg) => { try { await baseSender(msg); } catch (e) { osError = e.message; throw e; } };
  const r = await recordAndDeliver([candidate], { now, settings, auto: false, sender });
  const os = r.os === 'now' ? { attempted: true, ok: !osError, error: osError || undefined } : { attempted: false };
  return { item: shape({ ...r.created[0], os_delivered_at: osError ? null : r.os === 'now' ? now.toISOString() : null }), os };
}
