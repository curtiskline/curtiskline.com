import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';

const API = process.env.VITE_API_PROXY ?? 'http://localhost:8830';

// The SPA lives in src/web. `npm run dev` runs the Worker on :8830 and Vite on :5197; Vite proxies /api to the Worker.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  root: fileURLToPath(new URL('.', import.meta.url)),
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: false },
  server: {
    port: 5197,
    strictPort: true,
    proxy: {
      '/api': {
        target: API,
        // The Worker's CSRF check requires Origin to equal its own origin; the browser sends the Vite origin, so rewrite it (dev only).
        configure: (proxy) => proxy.on('proxyReq', (req) => req.setHeader('origin', API)),
      },
    },
  },
});
