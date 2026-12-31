import express from 'express';
import { wrap } from '../http.js';
import { primaryCurrency, activeCurrencies } from '../analytics.js';
import { isReservedKey } from '../validate.js';
import { generateInsights, dismissInsight, snoozeInsight, undismissAll, undismissInsight } from '../insights.js';
import { monthReview } from '../review.js';

const router = express.Router();

// ---------- insights ----------
router.get('/api/insights', wrap(async (req, res) => {
  res.json({ ...generateInsights({ includeDismissed: 'all' in req.query }) });
}));

const validId = (id) => typeof id === 'string' && id.trim().length > 0 && id.length <= 160 && !isReservedKey(id.trim());

router.post('/api/insights/dismiss', wrap(async (req, res) => {
  if (!validId(req.body?.id)) return res.status(400).json({ error: 'id must be a non-empty string' });
  dismissInsight(req.body.id.trim());
  res.json(generateInsights({}));
}));

router.post('/api/insights/snooze', wrap(async (req, res) => {
  if (!validId(req.body?.id)) return res.status(400).json({ error: 'id must be a non-empty string' });
  snoozeInsight(req.body.id.trim(), req.body.days ?? 30);
  res.json(generateInsights({}));
}));

// With an id: undo one dismissal or snooze (the toast's "Undo"). Without one
// (no `id` field at all): bring every dismissed and snoozed finding back
// ("Bring them back"). An id that is sent but empty, null or not text is a
// broken Undo, not a request to restore everything.
router.post('/api/insights/restore', wrap(async (req, res) => {
  const id = req.body?.id;
  if (id !== undefined && (typeof id !== 'string' || !id.trim())) {
    return res.status(400).json({ error: 'id must be a non-empty string' });
  }
  if (id !== undefined) undismissInsight(id);
  else undismissAll();
  res.json(generateInsights({}));
}));

router.get('/api/review', wrap(async (req, res) => {
  const currency = req.query.currency || primaryCurrency();
  // Told, not guessed: the page needs to know which currencies it could ask for.
  const list = activeCurrencies();
  res.json({ ...monthReview({ currency, month: req.query.month || undefined }), currencies: list });
}));

export default router;
