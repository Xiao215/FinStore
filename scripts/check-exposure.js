#!/usr/bin/env node
// Is FinStore reachable the way it should be, and only that way? Run on the Pi
// by pi-setup.sh and deploy-pi.sh (as root, which `tailscale serve status`
// needs):
//
//   node scripts/check-exposure.js <public-url> <socket-path> [api-port]
//
// Fails (exit 1, one line per problem) when:
//   - any Funnel (public internet) route forwards to FinStore, on any port;
//   - any route forwards to FinStore's loopback TCP port, which since the
//     socket change answers health checks only;
//   - the public address isn't served from the socket;
//   - `tailscale serve status` can't be read at all (unknown is not safe).
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const LOOPBACK = /^(https?:\/\/)?(127\.0\.0\.1|localhost|\[::1\])(:(\d+))?(\/|$)/i;

export function exposureProblems(status, { publicUrl, socket, apiPort = 4700 }) {
  const problems = [];
  const u = new URL(publicUrl);
  const want = `${u.hostname}:${u.port || 443}`.toLowerCase();
  const web = status?.Web || {};
  const funnel = Object.fromEntries(Object.entries(status?.AllowFunnel || {}).map(([k, v]) => [k.toLowerCase(), v]));
  const pointsAtUs = (proxy) => {
    const p = String(proxy || '');
    if (p === `unix:${socket}`) return 'socket';
    const m = LOOPBACK.exec(p);
    return m && Number(m[4] || 80) === Number(apiPort) ? 'tcp' : null;
  };
  for (const [hostport, conf] of Object.entries(web)) {
    for (const [mount, h] of Object.entries(conf?.Handlers || {})) {
      const to = pointsAtUs(h?.Proxy);
      if (!to) continue;
      if (funnel[hostport.toLowerCase()]) problems.push(`${hostport}${mount} is on Funnel (the public internet) and forwards to FinStore — run: sudo tailscale funnel --https=${hostport.split(':').pop()} off`);
      if (to === 'tcp') problems.push(`${hostport}${mount} forwards to 127.0.0.1:${apiPort}, which only answers health checks now — run scripts/pi-setup.sh`);
    }
  }
  for (const [port, conf] of Object.entries(status?.TCP || {})) {
    const to = pointsAtUs(conf?.TCPForward);
    if (to === 'tcp') problems.push(`TCP port ${port} forwards to 127.0.0.1:${apiPort}, which only answers health checks now — run scripts/pi-setup.sh`);
  }
  const ours = web[Object.keys(web).find((k) => k.toLowerCase() === want)]?.Handlers?.['/']?.Proxy;
  if (ours !== `unix:${socket}`) problems.push(`${want} is not served from ${socket} (found ${ours || 'nothing'}) — run scripts/pi-setup.sh`);
  return problems;
}

const isMain = () => {
  if (!process.argv[1]) return false;
  try { return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href; }
  catch { return import.meta.url === pathToFileURL(process.argv[1]).href; }
};

if (isMain()) {
  const [publicUrl, socket, apiPort = '4700'] = process.argv.slice(2);
  if (!publicUrl || !socket) {
    console.error('Usage: node scripts/check-exposure.js <public-url> <socket-path> [api-port]');
    process.exit(2);
  }
  let status;
  try {
    status = JSON.parse(execFileSync('tailscale', ['serve', 'status', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) || '{}');
  } catch (e) {
    console.error(`Can't read tailscale serve status: ${e.message.split('\n')[0]}`);
    process.exit(1);
  }
  const problems = exposureProblems(status, { publicUrl, socket, apiPort });
  for (const p of problems) console.error(`  ${p}`);
  process.exit(problems.length ? 1 : 0);
}
