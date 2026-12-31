import './boot.js';
import { API_PORT, WEB_DIST, deploymentInfo, RELEASE, STARTED_AT, isHosted, socketPath } from './config.js';
import fs from 'fs';
import http from 'http';
import path from 'path';
import express from 'express';
import { isDemo, plaidMode } from './plaid.js';
import { seedDemo } from './demo.js';
import { demoSync } from './sync.js';
import { startAutoSync } from './autosync.js';
import { guard, securityHeaders, exemptPath } from './security.js';
import { applyAllRules } from './rules.js';
import { queryGuard } from './validate.js';
import overview from './routes/overview.js';
import ledger from './routes/ledger.js';
import investments from './routes/investments.js';
import plan from './routes/plan.js';
import insights from './routes/insights.js';
import connections from './routes/connections.js';
import setup from './routes/setup.js';
import notifications from './routes/notifications.js';
import { startNotifications } from './notify.js';
import performanceRoutes from './routes/performance.js'; // not `performance`: that name is a Node global
import tax from './routes/tax.js';
import importer from './routes/import.js';
import profile from './routes/profile.js';
import limits from './routes/limits.js';
import securitiesRoutes from './routes/securities.js';
import filters from './routes/filters.js';
import accountsRoutes from './routes/accounts.js';
import equityRoutes from './routes/equity.js';
import yearReviewRoutes from './routes/review-year.js';
import { seedSecuritiesMaster } from './securities.js';
import { registerAiRoutes } from './ai.js';

// The API, and in production the web app too. Routes are grouped by the pages
// they serve, one module each under routes/; the analysis itself lives in the
// modules beside this file, so a route is a few lines of parameter handling
// around one call.

const app = express();
app.disable('x-powered-by');
app.use(securityHeaders);
app.use(guard());
app.use(express.json());
app.use('/api', queryGuard);

app.get('/api/health', (req, res) => {
  res.json({ ok: true, release: RELEASE, mode: plaidMode(), startedAt: STARTED_AT });
});

if (isDemo() && seedDemo()) console.log('[FinStore] no Plaid keys — seeded demo data');
if (isDemo()) demoSync(); // keep today's snapshot fresh across restarts
// Kinds, pairs and rule effects are derived data: bring them up to date with
// this code before serving (a migration just added them, or the classifier
// changed). Cheap, and every sync and import does it again.
try { applyAllRules(); } catch (e) { console.error('[FinStore] classifying the ledger failed:', e.message); }

for (const routes of [overview, ledger, investments, plan, insights, connections, setup, notifications, performanceRoutes, tax, importer, profile, limits, accountsRoutes]) app.use(routes);
// The securities master: seeded on boot so its editor lists every security
// held, and read by the portfolio and allocation views.
try { seedSecuritiesMaster(); } catch (e) { console.error('[FinStore] seeding the securities master failed:', e.message); }
app.use(securitiesRoutes);
app.use(filters);
app.use(equityRoutes); // equity compensation (Phase 5A)
app.use(yearReviewRoutes); // year in review and the savings rate (Phase 5B)
// AI (off by default; see ai.js for what it may and may not see).
registerAiRoutes(app, { port: API_PORT });

app.use('/api', (req, res) => res.status(404).json({ error: 'not found' }));

// One process serves everything once the web app is built (npm run build):
// the files themselves, and index.html for any other path so a reload on
// /wealth/investments lands on the right page. In development Vite serves the
// web app and proxies /api here instead.
if (fs.existsSync(path.join(WEB_DIST, 'index.html'))) {
  app.use(express.static(WEB_DIST, { index: false, maxAge: '1h' }));
  app.get('*', (req, res) => {
    // A missing file (an old bundle's chunk after a deploy) is a 404, not the
    // app's HTML served as JavaScript.
    if (path.extname(req.path)) return res.status(404).end();
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(WEB_DIST, 'index.html'));
  });
}

// On a laptop: one listener on 127.0.0.1 for everything.
// Hosted: the app on the Unix socket tailscale serve proxies to, and on
// 127.0.0.1 only health and the AI callback (security.js says why). The local
// check reads the raw path, the same string Express routes on.
const started = () => {
  const d = deploymentInfo();
  console.log(`[FinStore] ${d.hosted ? `serving ${socketPath()} (hosted at ${d.publicUrl}); 127.0.0.1:${API_PORT} answers health and AI callbacks only` : `listening on http://127.0.0.1:${API_PORT}`} — ${plaidMode()} mode`);
  startAutoSync();
  startNotifications();
};

if (isHosted()) {
  const sock = socketPath();
  try { fs.unlinkSync(sock); } catch (e) { if (e.code !== 'ENOENT') throw e; } // left by a crash
  const local = http.createServer((req, res) => {
    if (!exemptPath(String(req.url || '').split('?')[0])) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end('{"error":"not found"}');
    }
    req.finstoreLocal = true;
    app(req, res);
  });
  let up = 0;
  const ready = () => { if (++up === 2) started(); };
  http.createServer(app).listen(sock, () => { fs.chmodSync(sock, 0o600); ready(); });
  local.listen(API_PORT, '127.0.0.1', ready);
} else {
  app.listen(API_PORT, '127.0.0.1', started);
}
