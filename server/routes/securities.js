import express from 'express';
import { wrap } from '../http.js';
import { listSecurities, updateSecurity, resetSecurity, seedSecuritiesMaster } from '../securities.js';

// The securities master (server/securities.js): what FinStore takes each
// security to be, and the person's corrections to it.

const router = express.Router();

// Every security held today, with its class, region, fee, look-through market,
// employer-stock flag and where each came from, and how many FinStore can't
// classify. `?all=1` adds securities nothing holds right now.
router.get('/api/securities', wrap(async (req, res) => {
  // Securities a sync or an import added since the last pass get their row.
  seedSecuritiesMaster();
  res.json(listSecurities({ all: req.query.all === '1' || req.query.all === 'true' }));
}));

// Body: any of { assetClass, region, expenseRatio, lookThrough, employerStock, weights }.
// The key is a ticker (VTI) or `id:<security id>` for a security with no ticker.
router.put('/api/securities/:key', wrap(async (req, res) => {
  res.json(updateSecurity(req.params.key, req.body || {}));
}));

// Forget the edit: back to what the seeds or the feed say.
router.delete('/api/securities/:key', wrap(async (req, res) => {
  res.json(resetSecurity(req.params.key));
}));

export default router;
