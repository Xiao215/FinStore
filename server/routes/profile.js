import express from 'express';
import { wrap } from '../http.js';
import { badRequest } from '../errors.js';
import { activeCurrencies, primaryCurrency } from '../analytics.js';
import { profileResponse, updateProfile, dismissPrompt, features } from '../profile.js';
import { listCategories, createCategory, renameCategory, deleteCategory } from '../categories.js';
import { applyAllRules } from '../rules.js';
import { refreshRates, ratesTo } from '../fx.js';

// Who you are (the profile and the features it switches on), the categories
// every picker offers, and exchange rates between the currencies held.

const router = express.Router();

// ---------- profile ----------
router.get('/api/profile', wrap(async (req, res) => res.json(profileResponse())));
router.put('/api/profile', wrap(async (req, res) => res.json(updateProfile(req.body))));
// The first-run card: "not now" stops it asking; the profile stays unset.
router.post('/api/profile/dismiss', wrap(async (req, res) => res.json(dismissPrompt(req.body?.dismissed ?? true))));
router.get('/api/features', wrap(async (req, res) => res.json(features())));

// ---------- categories ----------
router.get('/api/categories', wrap(async (req, res) => res.json({ categories: listCategories() })));
router.post('/api/categories', wrap(async (req, res) => {
  const category = createCategory(req.body);
  res.json({ category, categories: listCategories() });
}));
router.patch('/api/categories/:key', wrap(async (req, res) => {
  const category = renameCategory(req.params.key, req.body);
  res.json({ category, categories: listCategories() });
}));
router.delete('/api/categories/:key', wrap(async (req, res) => {
  const result = deleteCategory(req.params.key, { reapply: applyAllRules });
  res.json({ ...result, categories: listCategories() });
}));

// ---------- exchange rates ----------
// What one unit of each held currency is worth in `to` (default: the
// biggest), from the newest rates kept. Empty when one currency is held.
router.get('/api/fx', wrap(async (req, res) => {
  const held = activeCurrencies();
  const to = req.query.to == null ? (held[0] || primaryCurrency()) : String(req.query.to);
  if (!/^[A-Z]{3}$/.test(to)) throw badRequest('to is a three-letter currency code.');
  const others = held.filter((c) => c !== to);
  const source = others.length ? await refreshRates() : 'cached';
  const { rates, date } = ratesTo(to, others);
  res.json({ to, rates, date, stale: source === 'offline', missing: others.filter((c) => !(c in rates)) });
}));

export default router;
