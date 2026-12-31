import express from 'express';
import { wrap } from '../http.js';
import { primaryCurrency } from '../analytics.js';
import { parseCurrency } from '../validate.js';
import { performance, periodGain, allocation, saveAllocation, rebalance } from '../performance.js';

// Investment performance and target allocation (server/performance.js). One
// currency per request, like every other per-currency endpoint: a return or an
// allocation that added CAD to USD at 1:1 would be a wrong number, not a rough one.

const router = express.Router();
const currencyOf = (req) => String(req.query.currency || req.body?.currency || primaryCurrency()).toUpperCase();

router.get('/api/performance', wrap(async (req, res) => {
  res.json(performance({ currency: currencyOf(req) }));
}));

// The headline: gain = value − net contributions over ?period= (1m, 3m, ytd,
// 1y, all), across every counted investment account in the currency.
// The currency is read strictly here (validate.js parseCurrency), as Home's
// figures read it: a repeated or lowercase one is refused.
router.get('/api/performance/gain', wrap(async (req, res) => {
  res.json(periodGain({ currency: parseCurrency(req.query.currency, primaryCurrency), period: String(req.query.period || '1y'), withSeries: true }));
}));

router.get('/api/allocation', wrap(async (req, res) => {
  res.json(allocation({ currency: currencyOf(req) }));
}));

// Body: { currency, targets?: {class: pct} | null, band?, preset?, overrides?: {ticker: class | null} }.
// Only the fields sent are changed.
router.put('/api/allocation/targets', wrap(async (req, res) => {
  const { targets, band, preset, overrides } = req.body || {};
  res.json(saveAllocation({ currency: currencyOf(req), targets, band, preset, overrides }));
}));

// Body: { currency, amount, mode: 'new-money' | 'full' }.
router.post('/api/allocation/rebalance', wrap(async (req, res) => {
  const { amount, mode } = req.body || {};
  res.json(rebalance({ currency: currencyOf(req), amount, mode }));
}));

export default router;
