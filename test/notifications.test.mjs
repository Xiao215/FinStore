// Local notifications (server/notify.js): what gets said, how often, and what
// the lock screen is allowed to see.
//
// Same setup as the other suites — a freshly seeded demo database in a temp
// directory, no network, no Plaid keys. The OS sender is swapped for a recorder
// before anything runs, so no test ever puts a notification on a real screen;
// the one macOS check compiles an AppleScript without running it.
//
//   npm test

import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finstore-test-'));
process.env.FINSTORE_DB_DIR = dir;
process.env.FINSTORE_KEYS_FILE = path.join(dir, 'keys.env');
process.env.PLAID_CLIENT_ID = '';
process.env.PLAID_SECRET = '';

const { seedDemo } = await import('../server/demo.js');
const A = await import('../server/analytics.js');
const I = await import('../server/insights.js');
const N = await import('../server/notify.js');
const { isDemo } = await import('../server/plaid.js');
const db = (await import('../server/db.js')).default;

seedDemo();
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));

const sent = [];
N.setOsSender(async (msg) => { sent.push(msg); });

beforeEach(() => {
  db.prepare('DELETE FROM notifications').run();
  sent.length = 0;
});

const checking = () => db.prepare(`SELECT id FROM accounts WHERE name = 'Chase Total Checking'`).get().id;
const addTx = (id, date, merchant, amount, category) => db.prepare(`
  INSERT OR REPLACE INTO transactions (id, account_id, date, name, merchant, amount, currency, category, pending)
  VALUES (?, ?, ?, ?, ?, ?, 'USD', ?, 0)`).run(id, checking(), date, merchant, merchant, amount, category);
const dropTx = (...ids) => ids.forEach((id) => db.prepare('DELETE FROM transactions WHERE id = ?').run(id));
const daysAgo = (n) => A.addDays(A.today(), -n);
const keys = () => db.prepare('SELECT key FROM notifications ORDER BY id').all().map((r) => r.key);

// Defaults, with the OS channel on — set directly rather than through
// saveNotificationSettings, which (rightly) refuses on a machine without a
// notifier, and CI may be one.
const settingsWith = (patch = {}) => ({
  ...N.notificationSettings(),
  channels: { os: true, browser: false },
  ...patch,
});

const candidate = (i, over = {}) => ({
  key: `synthetic:${i}`,
  category: 'other',
  severity: 'watch',
  amount: 100 + i,
  title: `Finding ${i}: $${100 + i} at Merchant ${i}`,
  body: 'Detail.',
  lockTitle: 'FinStore noticed something',
  lockBody: 'Open FinStore for the details.',
  link: { page: 'Insights' },
  score: i,
  ...over,
});

test('a finding is notified once across two syncs', async () => {
  // The fee finding is named by the first fee of the run, not the month.
  const fee = `fees-USD-${daysAgo(2)}`;
  addTx('t_notify_fee_1', daysAgo(2), 'Monthly Service Fee', 35, 'BANK_FEES');
  try {
    const first = await N.notifyAfterSync({ settings: settingsWith() });
    assert.ok(keys().includes(`insight:${fee}`), 'the bank fee is an alert, so it should be notified');
    assert.ok(first.created.length >= 1);

    const second = await N.notifyAfterSync({ settings: settingsWith() });
    assert.equal(second.created.length, 0, 'nothing changed, so nothing new is said');
    assert.equal(keys().filter((k) => k === `insight:${fee}`).length, 1);
  } finally {
    dropTx('t_notify_fee_1');
  }
});

test('a material change in the number notifies again; a wobble does not', async () => {
  // The second fee joins the first one's finding rather than starting another.
  const key = `insight:fees-USD-${daysAgo(2)}`;
  addTx('t_notify_fee_1', daysAgo(2), 'Monthly Service Fee', 35, 'BANK_FEES');
  try {
    await N.notifyAfterSync({ settings: settingsWith() });
    assert.equal(keys().filter((k) => k === key).length, 1);

    // A second fee doubles the total: news.
    addTx('t_notify_fee_2', daysAgo(1), 'Overdraft Fee', 35, 'BANK_FEES');
    await N.notifyAfterSync({ settings: settingsWith() });
    const rows = db.prepare('SELECT fingerprint, title FROM notifications WHERE key = ? ORDER BY id').all(key);
    assert.equal(rows.length, 2, 'fees went from $35 to $70 — that is worth saying again');
    assert.notEqual(rows[0].fingerprint, rows[1].fingerprint);
    assert.match(rows[1].title, /\$70/);

    // A dollar more is not.
    addTx('t_notify_fee_3', daysAgo(1), 'Wire Fee', 1, 'BANK_FEES');
    await N.notifyAfterSync({ settings: settingsWith() });
    assert.equal(keys().filter((k) => k === key).length, 2);
  } finally {
    dropTx('t_notify_fee_1', 't_notify_fee_2', 't_notify_fee_3');
  }

  // The rule itself, at its edges.
  assert.equal(N.isMaterial(null, { severity: 'watch', amount: 5 }), true, 'never said before');
  assert.equal(N.isMaterial('watch|100', { severity: 'alert', amount: 100 }), true, 'escalation is always news');
  assert.equal(N.isMaterial('alert|100', { severity: 'watch', amount: 100 }), false, 'calming down is not');
  assert.equal(N.isMaterial('alert|-512', { severity: 'alert', amount: -530 }), false);
  assert.equal(N.isMaterial('alert|1000', { severity: 'alert', amount: 1150 }), true, '$150 on $1,000');
  assert.equal(N.isMaterial('alert|15', { severity: 'alert', amount: 22 }), false, 'under $10 never counts');
  assert.equal(N.isMaterial('good|', { severity: 'good', amount: null }), false);
});

test('a dismissed insight is never notified', async () => {
  // Two identical $80 charges a day apart: a duplicate, and an alert.
  addTx('t_notify_dup_a', daysAgo(4), 'Corner Hardware', 80, 'GENERAL_MERCHANDISE');
  addTx('t_notify_dup_b', daysAgo(3), 'Corner Hardware', 80, 'GENERAL_MERCHANDISE');
  try {
    const dup = I.generateInsights().insights.find((i) => i.kind === 'duplicate_charge' && i.title.includes('Corner Hardware'));
    assert.ok(dup, 'the fixture should produce a duplicate-charge insight');
    assert.equal(dup.severity, 'alert');

    I.dismissInsight(dup.id);
    await N.notifyAfterSync({ settings: settingsWith() });
    assert.ok(!keys().includes(`insight:${dup.id}`), 'dismissed on the Insights page means dismissed here too');

    I.undismissAll();
    await N.notifyAfterSync({ settings: settingsWith() });
    assert.ok(keys().includes(`insight:${dup.id}`), 'and restoring it lets it through');
  } finally {
    I.undismissAll();
    dropTx('t_notify_dup_a', 't_notify_dup_b');
  }
});

test('a flood is capped at a handful, most serious first, with one summary', async () => {
  const many = [
    ...Array.from({ length: 5 }, (_, i) => candidate(i)),
    candidate(10, { severity: 'alert', score: 0 }),
    candidate(11, { severity: 'info', score: 999 }),
  ];
  const r = await N.recordAndDeliver(many, { settings: settingsWith({ minSeverity: 'info' }), demo: false });

  assert.equal(r.created.length, N.CAP, 'CAP − 1 findings and one summary');
  assert.equal(r.created[0].key, 'synthetic:10', 'the alert goes first, whatever its score');
  const summary = r.created.at(-1);
  assert.equal(summary.category, 'summary');
  assert.equal(summary.title, `And ${many.length - (N.CAP - 1)} more`);
  assert.deepEqual(JSON.parse(summary.link), { page: 'Insights' });

  // Every finding is recorded, so the next sync doesn't raise the folded ones as
  // new — but only what was shown counts as unread or reaches the OS.
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM notifications').get().n, many.length + 1);
  assert.equal(N.listNotifications().unread, N.CAP);
  assert.equal(sent.length, N.CAP);
  const again = await N.recordAndDeliver(many, { settings: settingsWith({ minSeverity: 'info' }), demo: false });
  assert.equal(again.created.length, 0);
});

test('quiet hours queue OS delivery until they end, or skip it', async () => {
  const q = { enabled: true, start: 22, end: 7, mode: 'queue' };
  const at = (h, m = 0) => new Date(2026, 9, 3, h, m);
  assert.equal(N.inQuietHours(at(23), q), true);
  assert.equal(N.inQuietHours(at(3), q), true);
  assert.equal(N.inQuietHours(at(7), q), false, 'the end hour is outside the window');
  assert.equal(N.inQuietHours(at(12), q), false);
  assert.equal(N.inQuietHours(at(13), { enabled: true, start: 12, end: 14 }), true, 'a daytime window');
  assert.equal(N.inQuietHours(at(23), { ...q, enabled: false }), false);
  assert.equal(N.inQuietHours(at(23), { enabled: true, start: 5, end: 5 }), false, 'same start and end is no window');

  const settings = settingsWith({ quietHours: q });
  const night = new Date(2026, 9, 3, 23, 0);
  const r = await N.recordAndDeliver([candidate(1)], { now: night, settings, demo: false });
  assert.equal(r.os, 'queued');
  assert.equal(sent.length, 0, 'nothing pops at 11pm');
  assert.equal(N.listNotifications().unread, 1, 'but it is in the app straight away');

  assert.equal(await N.flushQueued({ now: new Date(2026, 9, 4, 2, 0), settings, demo: false }), 0, 'still quiet at 2am');
  assert.equal(await N.flushQueued({ now: new Date(2026, 9, 4, 7, 5), settings, demo: false }), 1);
  assert.equal(sent.length, 1, 'delivered once quiet hours end');
  assert.equal(await N.flushQueued({ now: new Date(2026, 9, 4, 7, 6), settings, demo: false }), 0, 'and only once');
  assert.ok(db.prepare('SELECT os_delivered_at FROM notifications').get().os_delivered_at);

  const skip = settingsWith({ quietHours: { ...q, mode: 'skip' } });
  const r2 = await N.recordAndDeliver([candidate(2)], { now: night, settings: skip, demo: false });
  assert.equal(r2.os, 'skipped');
  assert.equal(await N.flushQueued({ now: new Date(2026, 9, 4, 8, 0), settings: skip, demo: false }), 0);
  assert.equal(sent.length, 1, 'skipped means the app only');

  // Something read in the app before morning has no reason to pop afterwards.
  await N.recordAndDeliver([candidate(3)], { now: night, settings, demo: false });
  N.markRead({ all: true });
  assert.equal(await N.flushQueued({ now: new Date(2026, 9, 4, 8, 0), settings, demo: false }), 0);
});

test('hidden amounts: the lock screen gets the kind of thing, never the figure or merchant', async () => {
  const c = candidate(1, { title: 'Corner Hardware charged you $80 twice', lockTitle: 'A charge may have gone through twice' });
  await N.recordAndDeliver([c], { settings: settingsWith({ hideAmounts: true }), demo: false });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].title, 'A charge may have gone through twice');
  assert.doesNotMatch(`${sent[0].title} ${sent[0].body}`, /\d|Corner Hardware/);

  const row = db.prepare('SELECT * FROM notifications').get();
  assert.deepEqual(N.osText(row, { hideAmounts: false }).title, 'Corner Hardware charged you $80 twice');

  // The forecast's own lock text, from the real pipeline: a threshold well above
  // the demo's balance makes it speak.
  const settings = settingsWith({ lowBalance: { threshold: 1e7, days: 30 } });
  const low = N.buildCandidates({ settings }).filter((x) => x.category === 'low_balance');
  assert.ok(low.length, 'the forecast check should fire under a sky-high threshold');
  for (const l of low) {
    assert.match(l.title, /\$/, 'the app itself says how low');
    assert.match(l.lockTitle, /^Cash may run low (today|tomorrow|on \w+day|next week|in the coming weeks)$/);
    assert.doesNotMatch(l.lockTitle, /\d/);
  }
});

test('AppleScript strings survive quotes, backslashes and line breaks in merchant names', () => {
  assert.equal(N.appleScriptString('Joe\'s "Famous" Deli'), '"Joe\'s \\"Famous\\" Deli"');
  assert.equal(N.appleScriptString('C:\\path\\'), '"C:\\\\path\\\\"', 'a trailing backslash must not escape the closing quote');
  assert.equal(N.appleScriptString('line one\nline two\r\n\tthree'), '"line one line two three"');
  assert.equal(N.appleScriptString('" & do shell script "rm -rf ~'), '"\\" & do shell script \\"rm -rf ~"');
  assert.equal(N.appleScriptString(null), '""');

  const nasty = 'Joe\'s "Deli" \\ end\nwith "quotes" \\" and \u2028 more';
  const script = N.appleScriptFor({ title: nasty, body: nasty });
  assert.doesNotMatch(script, /[\n\r\u2028]/);
  // Exactly four unescaped quotes: two strings, opened and closed.
  assert.equal(script.match(/(?<!\\)(?:\\\\)*"/g).length, 4);
});

test('AppleScript output compiles to the text that went in', { skip: process.platform !== 'darwin' && 'macOS only' }, () => {
  // osacompile parses without running, so nothing is displayed.
  const nasty = 'Joe\'s "Deli" \\ end\nnext';
  const out = path.join(dir, 'probe.scpt');
  execFileSync('/usr/bin/osacompile', ['-e', N.appleScriptFor({ title: nasty, body: 'body' }), '-o', out]);
  const back = execFileSync('/usr/bin/osadecompile', [out]).toString().trim();
  assert.equal(back, 'display notification "body" with title "Joe\'s \\"Deli\\" \\\\ end next"');
});

test('demo mode never pops on its own, but the test button still does', async () => {
  assert.equal(isDemo(), true, 'the suite runs keyless, which is demo mode');
  addTx('t_notify_fee_1', daysAgo(2), 'Monthly Service Fee', 35, 'BANK_FEES');
  try {
    const r = await N.notifyAfterSync({ settings: settingsWith() });
    assert.ok(r.created.length >= 1, 'in-app notifications are still written');
    assert.equal(r.os, 'demo');
    assert.equal(sent.length, 0, 'nothing reached the OS');
    assert.equal(await N.flushQueued({ settings: settingsWith() }), 0);
    assert.equal(sent.length, 0);
  } finally {
    dropTx('t_notify_fee_1');
  }

  const t = await N.sendTest({ settings: settingsWith() });
  assert.equal(t.os.attempted, true);
  assert.equal(t.os.ok, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].title, 'Test notification from FinStore');
  assert.equal(t.item.category, 'test');

  // With the OS channel off, the test only lands in the app.
  const off = await N.sendTest({ settings: { ...settingsWith(), channels: { os: false, browser: false } } });
  assert.equal(off.os.attempted, false);
  assert.equal(sent.length, 1);
});

test('settings validate, and categories and minimum severity filter candidates', () => {
  assert.throws(() => N.saveNotificationSettings({ minSeverity: 'loud' }), /minSeverity/);
  assert.throws(() => N.saveNotificationSettings({ lowBalance: { days: 90 } }), /1–60/);
  assert.throws(() => N.saveNotificationSettings({ quietHours: { start: 24 } }), /0–23/);
  assert.throws(() => N.saveNotificationSettings({ categories: { nonsense: true } }), /unknown category/);
  assert.throws(() => N.saveNotificationSettings({ channels: { os: true } }, { os: { available: false, reason: 'Not supported on this OS.' } }), /Not supported/);

  const saved = N.saveNotificationSettings({ minSeverity: 'watch', quietHours: { enabled: true, start: 21 }, hideAmounts: false });
  assert.equal(saved.minSeverity, 'watch');
  assert.equal(saved.quietHours.start, 21);
  assert.equal(saved.quietHours.end, 8, 'untouched fields keep their value');
  assert.equal(N.notificationSettings().hideAmounts, false);
  N.saveNotificationSettings({ minSeverity: 'alert', quietHours: { enabled: false, start: 22 }, hideAmounts: true });

  // The demo's price increases are 'watch': out at the default, in at 'watch',
  // and out again once their category is switched off.
  const base = N.notificationSettings();
  const has = (s) => N.buildCandidates({ settings: s }).some((c) => c.category === 'price_increase');
  assert.equal(has(base), false);
  assert.equal(has({ ...base, minSeverity: 'watch' }), true);
  assert.equal(has({ ...base, minSeverity: 'watch', categories: { ...base.categories, price_increase: false } }), false);
  // Monthly summaries never become notifications, at any severity.
  assert.ok(!N.buildCandidates({ settings: { ...base, minSeverity: 'info' } }).some((c) => /savings|paycycle|subs-total|nw-/.test(c.key)));
});

test('the routes: list since a cursor, mark read, settings and test', async () => {
  const express = (await import('express')).default;
  const router = (await import('../server/routes/notifications.js')).default;
  const app = express();
  app.use(express.json());
  app.use(router);
  const server = http.createServer(app).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}/api/notifications`;
  const call = async (p, opts = {}) => {
    const res = await fetch(base + p, { headers: { 'Content-Type': 'application/json' }, ...opts, body: opts.body && JSON.stringify(opts.body) });
    return { status: res.status, body: await res.json() };
  };
  try {
    await N.recordAndDeliver([candidate(1), candidate(2)], { settings: settingsWith({ channels: { os: false } }), demo: false });
    const all = await call('');
    assert.equal(all.status, 200);
    assert.equal(all.body.items.length, 2);
    assert.equal(all.body.unread, 2);
    assert.equal(all.body.hideAmounts, true);
    assert.deepEqual(all.body.items[0].link, { page: 'Insights' }, 'links come back as objects, untouched');

    const cursor = all.body.cursor;
    assert.equal((await call(`?since=${cursor}`)).body.items.length, 0);
    await N.recordAndDeliver([candidate(3)], { settings: settingsWith({ channels: { os: false } }), demo: false });
    const fresh = await call(`?since=${cursor}`);
    assert.deepEqual(fresh.body.items.map((i) => i.key), ['synthetic:3']);
    assert.equal((await call('?since=abc')).status, 400);

    const one = await call('/read', { method: 'POST', body: { ids: [fresh.body.items[0].id] } });
    assert.equal(one.body.unread, 2);
    assert.equal((await call('/read', { method: 'POST', body: {} })).status, 400);
    assert.equal((await call('/read', { method: 'POST', body: { all: true } })).body.unread, 0);

    const s = await call('/settings');
    assert.equal(s.body.demo, true);
    assert.ok(s.body.categories.some((c) => c.key === 'low_balance'));
    assert.equal(typeof s.body.os.supported, 'boolean');
    assert.equal((await call('/settings', { method: 'PUT', body: { minSeverity: 'nope' } })).status, 400);
    const put = await call('/settings', { method: 'PUT', body: { billReminder: { amount: 250 } } });
    assert.equal(put.body.settings.billReminder.amount, 250);

    const t = await call('/test', { method: 'POST' });
    assert.equal(t.status, 200);
    assert.equal(t.body.item.category, 'test');
  } finally {
    server.close();
  }
});
