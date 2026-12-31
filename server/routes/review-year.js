import express from 'express';
import { wrap } from '../http.js';
import { primaryCurrency, today } from '../analytics.js';
import { parseCurrency } from '../validate.js';
import { badRequest } from '../errors.js';
import { yearReview } from '../yearreview.js';
import { savingsRateFor } from '../savingsrate.js';

// Phase 5: the year in review and the true savings rate.

const router = express.Router();

// One calendar year: ?year=YYYY (1970 to this year; this year when left out)
// and ?currency=XXX.
router.get('/api/year-review', wrap(async (req, res) => {
  const currency = parseCurrency(req.query.currency, primaryCurrency);
  const year = req.query.year ?? today().slice(0, 4);
  // A repeated parameter arrives as an array, which parseYear would read as text.
  if (typeof year !== 'string') throw badRequest('Send one year.');
  res.json(yearReview({ year, currency }));
}));

// The savings rate over a named period: ?period=month (with an optional
// month=YYYY-MM), ytd or 12m.
const PERIODS = ['month', 'ytd', '12m'];
router.get('/api/savings-rate', wrap(async (req, res) => {
  const currency = parseCurrency(req.query.currency, primaryCurrency);
  const period = req.query.period ?? 'month';
  if (!PERIODS.includes(period)) throw badRequest('period is month, ytd or 12m.');
  const { month } = req.query;
  if (month != null && (period !== 'month' || typeof month !== 'string')) throw badRequest('month goes with period=month, as YYYY-MM.');
  res.json(savingsRateFor({ currency, period, month: month || null }));
}));

export default router;
