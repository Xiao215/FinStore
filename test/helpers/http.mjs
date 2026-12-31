// Shared Express test server helper bound to an ephemeral loopback port.

import express from 'express';
import { queryGuard } from '../../server/validate.js';

export async function startTestServer(routers, { mountQueryGuard = true } = {}) {
  const app = express();
  app.use(express.json());
  if (mountQueryGuard) app.use('/api', queryGuard);
  const list = Array.isArray(routers) ? routers : [routers];
  for (const r of list) app.use(r);

  const server = app.listen(0, '127.0.0.1');
  server.keepAliveTimeout = 60_000;
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  const call = async (method, urlPath, body, headers = {}) => {
    const res = await fetch(base + urlPath, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* non-JSON response (e.g. CSV) */ }
    return { status: res.status, headers: res.headers, body: json, text };
  };

  return {
    app,
    server,
    base,
    call,
    get: (p, h) => call('GET', p, undefined, h),
    post: (p, b, h) => call('POST', p, b, h),
    put: (p, b, h) => call('PUT', p, b, h),
    patch: (p, b, h) => call('PATCH', p, b, h),
    del: (p, b, h) => call('DELETE', p, b, h),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
