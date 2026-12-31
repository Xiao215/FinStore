import express from 'express';
import { wrap } from '../http.js';
import { badRequest } from '../errors.js';
import { isDemo } from '../plaid.js';
import {
  CATEGORIES, listNotifications, markRead, notificationSettings, saveNotificationSettings,
  osStatus, sendTest,
} from '../notify.js';

// The bell and its settings card. Generating notifications happens at the end
// of a sync (notify.js); these routes only read them, mark them read, and hold
// the dials.

const router = express.Router();

// Everything the settings card needs in one answer: the dials, what this
// machine's OS can do, and whether this is the demo (which never pops on its own).
const settingsPayload = (settings = notificationSettings()) => ({
  settings, os: osStatus(), demo: isDemo(), categories: CATEGORIES,
});

router.get('/api/notifications', wrap(async (req, res) => {
  let since = null;
  if (req.query.since != null && req.query.since !== '') {
    since = Number(req.query.since);
    if (!Number.isInteger(since) || since < 0) throw badRequest('since must be a notification id');
  }
  const s = notificationSettings();
  // The browser channel and the hide-amounts rule travel with the list, so the
  // tab raising a browser notification applies the same rule the OS would.
  res.json({
    ...listNotifications({ since }),
    browser: s.channels.browser,
    hideAmounts: s.hideAmounts,
    demo: isDemo(),
  });
}));

router.post('/api/notifications/read', wrap(async (req, res) => {
  const { ids, all } = req.body || {};
  res.json(markRead({ ids: Array.isArray(ids) ? ids : null, all: all === true }));
}));

router.get('/api/notifications/settings', wrap(async (req, res) => res.json(settingsPayload())));

router.put('/api/notifications/settings', wrap(async (req, res) => {
  res.json(settingsPayload(saveNotificationSettings(req.body || {})));
}));

router.post('/api/notifications/test', wrap(async (req, res) => res.json(await sendTest())));

export default router;
