import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Optional local HTTPS: Slack only accepts https redirect addresses, so "Sign in with Slack" needs the app on
// https://localhost:5173. If client/certs/localhost.pfx exists (see README), the dev server uses it.
const pfxPath = path.resolve(__dirname, 'certs/localhost.pfx');
const https = fs.existsSync(pfxPath) ? { pfx: fs.readFileSync(pfxPath), passphrase: 'localhost-dev' } : undefined;

// GitHub Codespaces forwards the port over https on its own address (https://<name>-5173.app.github.dev), so the dev
// server must accept that host name and listen on all interfaces. CODESPACES is set automatically inside a codespace.
const inCodespace = process.env.CODESPACES === 'true';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    https,
    ...(inCodespace ? { host: true, allowedHosts: true, hmr: { clientPort: 443 } } : {}),
    proxy: {
      '/api': {
        target: 'http://localhost:4000',
        changeOrigin: true,
      },
    },
  },
});
