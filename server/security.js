import { isHosted, appUrls, allowedLogins, API_PORT } from './config.js';

// Who may talk to the API. The server only ever listens on 127.0.0.1, which
// keeps other machines out but not other web pages: any site open in the same
// browser can send a request to localhost, and a DNS-rebinding site can even
// read the answers. Three checks, each answering a different attack:
//
// 1. Host. A rebinding page reaches us under its own hostname, so the Host
//    header names it (hosted: X-Forwarded-Host, see guard). Only the app's
//    own addresses (public and FINSTORE_EXTRA_URLS) and loopback names pass.
// 2. Origin + a custom header on anything that changes state. A cross-site
//    form or fetch carries the attacker's Origin; a request with the
//    X-FinStore header cannot be sent cross-site at all without a CORS
//    preflight, which this server never approves.
// 3. Tailscale identity, when hosted. `tailscale serve` adds
//    Tailscale-User-Login to requests from the tailnet and strips any copy the
//    client sent; Funnel (public) traffic carries none. Only the logins in
//    FINSTORE_ALLOWED_LOGINS get in.
//
// Two paths are exempt from 2 and 3, both called by local processes rather
// than a browser: /api/health (the deploy script) and /api/ai/mcp/<token>
// (the AI proxy calling back with a per-run secret; see ai.js).
//
// Hosted, loopback is not trusted: any process on the Pi can open
// 127.0.0.1:4700 and write whatever Tailscale-User-Login header it likes, and
// the Pi runs other services that relay outside traffic. So the app itself is
// served on a Unix socket only root (tailscaled) and the finstore user can
// open (FINSTORE_SOCKET), and the TCP port answers the two exempt paths and
// nothing else (index.js marks those requests `finstoreLocal`).

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
export const CSRF_HEADER = 'x-finstore';

const hostnameOf = (hostHeader) => {
  if (/[\s/@?#\\]/.test(hostHeader)) return null;
  try {
    const u = new URL(`http://${hostHeader}`);
    if (u.username || u.password || u.pathname !== '/' || u.search || u.hash) return null;
    return u.hostname.toLowerCase();
  } catch {
    return null;
  }
};

// Hosted, a browser request must name one of the app's addresses exactly
// (the public one or FINSTORE_EXTRA_URLS), port included; loopback names only
// pass on the local listener. On a laptop any loopback name and port passes
// (Vite's proxy, the API itself). `pub` is one address or a list.
export function allowedHost(hostHeader, pub = appUrls(), { hosted = false, local = false } = {}) {
  if (!hostHeader) return false;
  const name = hostnameOf(hostHeader);
  if (!name) return false;
  if (LOOPBACK.has(name)) return !hosted || local;
  const urls = [].concat(pub).map((p) => new URL(p));
  if (!hosted) return urls.some((u) => name === u.hostname.toLowerCase());
  return urls.some((u) => {
    // Read the header with the address's own scheme, so a default port
    // (443 for https, 80 for http) compares the same written or not.
    try { return new URL(`${u.protocol}//${hostHeader}`).host.toLowerCase() === u.host.toLowerCase(); } catch { return false; }
  });
}

export function allowedOrigin(origin, pub = appUrls(), hosted = isHosted()) {
  if (!origin) return true; // same-origin GETs and non-browser clients send none
  let u;
  try { u = new URL(origin); } catch { return false; }
  if ([].concat(pub).some((p) => new URL(p).origin === u.origin)) return true;
  // The dev server (Vite on another port) and the API itself, on loopback only.
  return LOOPBACK.has(u.hostname.toLowerCase()) && !hosted;
}

const DENIED_PAGE = (status, error) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>FinStore</title><body style="font:15px/1.6 system-ui,sans-serif;max-width:460px;margin:18vh auto;padding:0 16px;color:#333">
<h2 style="font-weight:600">${status === 403 ? 'This device isn\u2019t allowed' : 'Wrong address'}</h2>
<p>${status === 403
    ? 'FinStore only answers the tailnet accounts listed in its settings (FINSTORE_ALLOWED_LOGINS on the server).'
    : 'FinStore only answers at its own address.'}</p><p style="color:#888">${error}</p></body>`;

// Exact shapes only, so no path trick (`/api/ai/mcp/../agent`) rides along.
const MCP_PATH = /^\/api\/ai\/mcp\/[A-Za-z0-9]+$/;
export const exemptPath = (path) => path === '/api/health' || MCP_PATH.test(path);

export function guard({ hosted = isHosted, logins = allowedLogins, pub = appUrls } = {}) {
  return (req, res, next) => {
    // The app's own pages get a page back; API calls get JSON.
    const deny = (status, error) => (req.path.startsWith('/api/')
      ? res.status(status).json({ error })
      : res.status(status).type('html').send(DENIED_PAGE(status, error)));
    const isHostedNow = hosted();
    const local = req.finstoreLocal === true;
    // Through the socket, tailscale serve sends Host: localhost and the
    // browser's own Host as X-Forwarded-Host (set by tailscaled, replacing
    // any the client sent; only root and finstore can open the socket).
    const host = isHostedNow && !local ? req.headers['x-forwarded-host'] : req.headers.host;
    if (!allowedHost(host, pub(), { hosted: isHostedNow, local })) return deny(421, 'Unknown host.');
    // Hosted, the exemption holds only on the local listener: through
    // tailscale serve these paths need a login like everything else.
    if (exemptPath(req.path) && (local || !isHostedNow)) return next();
    // index.js already answers nothing else on the local listener; this is
    // the second lock on that door.
    if (local && isHostedNow) return deny(404, 'not found');
    if (isHostedNow) {
      const login = String(req.headers['tailscale-user-login'] || '').toLowerCase();
      const allowed = logins();
      if (!login || !allowed.length || !allowed.includes(login)) return deny(403, 'Not allowed.');
    }
    if (!allowedOrigin(req.headers.origin, pub(), isHostedNow)) return deny(403, 'Cross-site request refused.');
    if (!SAFE_METHODS.has(req.method) && req.headers[CSRF_HEADER] !== '1') {
      return deny(403, 'Missing X-FinStore header.');
    }
    next();
  };
}

// Defence in depth for a page that only ever loads its own code.
export function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
}

export const loopbackApi = () => `http://127.0.0.1:${API_PORT}`;
