import express from 'express';
import { wrap } from '../http.js';
import { badRequest } from '../errors.js';
import { limitsStatus, saveLimitFigure, knownYears, defaultYear, isLimitKey, COUNTRIES } from '../limits.js';
import { figuresFor, saveFigure } from '../tax.js';
import { workplacePlan, saveWorkplaceSources, importWorkplaceSources } from '../retirement.js';
import { quirksView, saveQuirks } from '../quirks.js';

// Year-keyed reference data and the person's own figures beside it.
//
//   GET  /api/limits?year=2027         one year: published or not, which figures
//                                      are missing, every figure with its basis
//   PUT  /api/limits                   { country, year, key, value } — your own
//                                      figure; null goes back to the published one
//   GET  /api/workplace-plan?year=     workplace plans and their sources, in dollars
//   PUT  /api/workplace-plan           { accountId, year, sources: { pretax, roth, after_tax, match } }
//   POST /api/workplace-plan/import    { rows: [{ accountId, year, source, amount }] }
//   GET  /api/quirks, PUT /api/quirks  institution quirks (quirks.js)

const router = express.Router();

const yearOf = (v) => {
  if (v == null || v === '') return defaultYear();
  const y = Number(v);
  if (!Number.isInteger(y) || y < 2000 || y > 2100) throw badRequest('Year must be a four-digit year.');
  return y;
};

function limitsView(year) {
  const st = limitsStatus(year);
  const tax = {};
  for (const c of COUNTRIES) tax[c] = figuresFor(c, year).list;
  // Tax figures nobody has published for this year, named the same way.
  const taxMissing = COUNTRIES.flatMap((c) => tax[c].filter((f) => f.published == null).map((f) => `${c}.${f.key}`));
  return { ...st, tax, taxMissing, years: knownYears() };
}

router.get('/api/limits', wrap(async (req, res) => res.json(limitsView(yearOf(req.query.year)))));

router.put('/api/limits', wrap(async (req, res) => {
  const { country, year, key, value } = req.body || {};
  const c = String(country || '').toUpperCase();
  const y = yearOf(year);
  // A contribution limit or a tax figure: each kept where its module reads it.
  if (isLimitKey(c, key)) saveLimitFigure({ country: c, year: y, key, value });
  else saveFigure({ country: c, year: y, key, value });
  res.json(limitsView(y));
}));

router.get('/api/workplace-plan', wrap(async (req, res) => res.json(workplacePlan({ year: req.query.year }))));

router.put('/api/workplace-plan', wrap(async (req, res) => {
  const { accountId, year, sources } = req.body || {};
  saveWorkplaceSources({ accountId, year: yearOf(year), sources: sources || {} });
  res.json(workplacePlan({ year: yearOf(year) }));
}));

router.post('/api/workplace-plan/import', wrap(async (req, res) => {
  const { rows } = req.body || {};
  const out = importWorkplaceSources(rows);
  res.json({ ...out, plan: workplacePlan({ year: rows?.[0]?.year }) });
}));

router.get('/api/quirks', wrap(async (req, res) => res.json(quirksView())));

router.put('/api/quirks', wrap(async (req, res) => res.json(saveQuirks(req.body || {}))));

export default router;
