import express from 'express';
import { wrap } from '../http.js';
import { equityView, listGrants, createGrant, updateGrant, deleteGrant, importVestCsv } from '../equity.js';
import { IMPORT_MEDIA_TYPE } from './import.js';

// A broker's vest export can outgrow the app-wide 100 KB JSON limit once it is
// JSON-encoded, so the import takes its body under the import media type with
// its own ceiling, as the bank CSV import does. equity.js caps the CSV itself.
const importJson = express.json({ limit: '1mb', type: IMPORT_MEDIA_TYPE });

// Equity compensation (server/equity.js).
//
//   GET    /api/equity                     the whole view: vested and unvested
//                                          per stock, the share of net worth,
//                                          grants, upcoming vests
//   GET    /api/equity/grants              the grants as entered
//   POST   /api/equity/grants              { label?, security?, grantDate,
//                                          totalShares, schedule } → the grant.
//                                          Undo of a delete sends the deleted
//                                          grant back, `id` included.
//   PUT    /api/equity/grants/:id          any of those fields → the grant
//   DELETE /api/equity/grants/:id          → { deleted }: the grant, whole
//   POST   /api/equity/grants/import       { csv, dryRun?, security? } vest
//                                          events, one grant per grant name

const router = express.Router();

router.get('/api/equity', wrap(async (req, res) => {
  res.json(equityView());
}));

router.get('/api/equity/grants', wrap(async (req, res) => {
  res.json({ grants: listGrants() });
}));

router.post('/api/equity/grants/import', importJson, wrap(async (req, res) => {
  res.json(importVestCsv(req.body));
}));

router.post('/api/equity/grants', wrap(async (req, res) => {
  res.json(createGrant(req.body));
}));

router.put('/api/equity/grants/:id', wrap(async (req, res) => {
  res.json(updateGrant(req.params.id, req.body));
}));

router.delete('/api/equity/grants/:id', wrap(async (req, res) => {
  res.json({ deleted: deleteGrant(req.params.id) });
}));

export default router;
