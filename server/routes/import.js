import express from 'express';
import { wrap } from '../http.js';
import { previewCsv, importCsv, listImports, importTargets, undoImport } from '../importcsv.js';
import { listMappings, putMapping, deleteMapping } from '../importmap.js';

// CSV import: statements from the banks Plaid can't reach, and the record of
// what each import added so it can be taken back out.

const router = express.Router();

// A bank export covering two years runs to a few MB, and the app-wide JSON
// parser stops at 100 KB — deliberately, for every other route. These two
// routes take their bodies under their own media type with a larger limit, so
// the ceiling is raised here and nowhere else. (A small file sent as plain
// application/json still works, through the app-wide parser.) A raw text/csv
// body is accepted for the preview too, which is handy from the command line.
export const IMPORT_MEDIA_TYPE = 'application/vnd.finstore.import+json';
const bigJson = express.json({ limit: '20mb', type: IMPORT_MEDIA_TYPE });
const rawCsv = express.text({ limit: '20mb', type: ['text/csv', 'text/plain'] });

const bodyOf = (req) => (typeof req.body === 'string' ? { text: req.body } : req.body || {});

router.post('/api/import/preview', bigJson, rawCsv, wrap(async (req, res) => {
  const { text, ...overrides } = bodyOf(req);
  res.json(previewCsv(text, overrides));
}));

router.post('/api/import', bigJson, wrap(async (req, res) => {
  res.json(importCsv(bodyOf(req)));
}));

router.get('/api/imports', wrap(async (req, res) => {
  res.json({ imports: listImports(), accounts: importTargets() });
}));

router.delete('/api/imports/:id', wrap(async (req, res) => {
  res.json(undoImport(Number(req.params.id)));
}));

// The column layouts saved per account (importmap.js). Every import saves the
// one it was read with; these let a layout be seen, set by hand, or forgotten.
router.get('/api/import/mappings', wrap(async (req, res) => {
  res.json({ mappings: listMappings() });
}));

// Body: { kind: 'bank' | 'investment' | 'holdings', columns: {field: header name | position}, hasHeader?, dateOrder?, flipSign? }.
router.put('/api/import/mappings/:accountId', wrap(async (req, res) => {
  res.json(putMapping(req.params.accountId, req.body || {}));
}));

router.delete('/api/import/mappings/:accountId', wrap(async (req, res) => {
  res.json(deleteMapping(req.params.accountId, String(req.query.kind || 'bank')));
}));

export default router;
