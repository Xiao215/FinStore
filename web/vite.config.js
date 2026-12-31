import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import basicSsl from '@vitejs/plugin-basic-ssl';

// HTTPS is required in Production: Plaid only accepts https redirect URIs for
// OAuth institutions (Chase et al), and http://localhost works in Sandbox only.
// basicSsl mints a self-signed cert — the browser warns once, then remembers.
// FINSTORE_HTTP=1 runs a plain-http instance (tooling/screenshots only — Link
// OAuth won't complete over http in production).
const useHttp = !!process.env.FINSTORE_HTTP;

// Local dev runs against demo or sandbox data; in hosted mode the real
// ledger lives on the server. To reach a dev
// instance from another device anyway, `tailscale serve` this port and tell the
// API its public name — FINSTORE_PUBLIC_URL=https://my-mac.tail1234.ts.net:4701 —
// or its Host/Origin check refuses the requests (server/security.js). Over
// https Vite itself accepts any Host header (TLS defeats the DNS rebinding its
// host check exists for); a plain-http instance (FINSTORE_HTTP=1) also needs
// FINSTORE_ALLOWED_HOSTS=.ts.net or the exact name. Comma-separated.
const allowedHosts = (process.env.FINSTORE_ALLOWED_HOSTS || '').split(',').map((h) => h.trim()).filter(Boolean);

export default defineConfig({
  plugins: [react(), ...(useHttp ? [] : [basicSsl()])],
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return;
          if (id.includes('/recharts/') || id.includes('/victory-vendor/')) return 'recharts';
          if (id.includes('/d3-') || id.includes('/lodash')) return 'charts-deps';
          if (id.includes('/react/') || id.includes('/react-dom/') || id.includes('/scheduler/')) return 'react-vendor';
        },
      },
    },
  },
  server: {
    port: Number(process.env.FINSTORE_WEB_PORT || 4701),
    https: useHttp ? false : true,
    ...(allowedHosts.length ? { allowedHosts } : {}),
    proxy: { '/api': `http://127.0.0.1:${process.env.FINSTORE_API_PORT || 4700}` },
  },
});
