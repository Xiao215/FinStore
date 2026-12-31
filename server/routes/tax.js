import express from 'express';
import { wrap } from '../http.js';
import { today } from '../analytics.js';
import { taxSummary, setTick, saveFigure, taxCsvRows } from '../tax.js';
import { toCsv } from '../export.js';
import { getProfile } from '../profile.js';

// Getting ready to file. One summary per country and tax year; the checklist
// ticks and any yearly figure the person typed in are the only things written,
// and each write answers with the recomputed summary so the page never renders
// from a guess about what changed.

const router = express.Router();

const params = (q) => ({
  country: q.country ? String(q.country).toUpperCase() : undefined,
  year: q.year ? Number(q.year) : undefined,
});

// The page is a checklist and dates (Plan → Tax). Everything else the summary
// carries is shown only when the data has something for it, and `show` says
// which, so the page and its tests read one decision.
const STANDARD_KEY = {
  single: 'single', married_separate: 'single', married_joint: 'joint',
  qualifying_surviving_spouse: 'joint', head_of_household: 'head',
};
export function sectionsToShow(s, profile = getProfile().profile) {
  const std = s.itemised?.standard?.[STANDARD_KEY[profile.filingStatus] || 'single'];
  return {
    income: s.income.groups.length > 0,
    gains: s.gains.securities.length > 0,
    deductions: s.deductions.some((d) => d.status !== 'reminder'),
    // Itemising is worth a look only when what FinStore saw could reach the
    // standard deduction for the filing status, or for the self-employed.
    itemised: !!s.itemised && (profile.employment === 'self_employed' || (std != null && s.itemised.ceiling >= std)),
  };
}
const withShow = (s) => ({ ...s, show: sectionsToShow(s) });

router.get('/api/tax', wrap(async (req, res) => res.json(withShow(taxSummary(params(req.query))))));

// Tick or untick one slip: { country, year, id, done }.
router.post('/api/tax/checklist', wrap(async (req, res) => {
  const { country, year, id, done } = req.body || {};
  const c = String(country || '').toUpperCase();
  setTick({ country: c, year, id, done: !!done });
  res.json(withShow(taxSummary({ country: c, year })));
}));

// One yearly figure of the person's own: { country, year, key, value }. A null
// value goes back to the published figure, or to "not known" if there isn't one.
router.put('/api/tax/figures', wrap(async (req, res) => {
  const { country, year, key, value } = req.body || {};
  const c = String(country || '').toUpperCase();
  saveFigure({ country: c, year, key, value });
  res.json(withShow(taxSummary({ country: c, year })));
}));

router.get('/api/tax/export.csv', wrap(async (req, res) => {
  const s = taxSummary(params(req.query));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="finstore-tax-${s.country}-${s.year}-${today()}.csv"`);
  res.send(toCsv(taxCsvRows(s)));
}));

export default router;
