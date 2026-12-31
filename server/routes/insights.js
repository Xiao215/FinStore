import express from 'express';
import { wrap } from '../http.js';
import { primaryCurrency, activeCurrencies } from '../analytics.js';
import { generateInsights, dismissInsight, snoozeInsight, undismissAll, undismissInsight } from '../insights.js';
import { monthReview } from '../review.js';

const router = express.Router();

// ---------- insights ----------
router.get('/api/insights', wrap(async (req, res) => {
  res.json({ ...generateInsights({ includeDismissed: 'all' in req.query }) });
}));

router.post('/api/insights/dismiss', wrap(async (req, res) => {
  if (!req.body?.id) return res.status(400).json({ error: 'id is required' });
  dismissInsight(req.body.id);
  res.json(generateInsights({}));
}));

router.post('/api/insights/snooze', wrap(async (req, res) => {
  if (!req.body?.id) return res.status(400).json({ error: 'id is required' });
  snoozeInsight(req.body.id, req.body.days ?? 30);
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
