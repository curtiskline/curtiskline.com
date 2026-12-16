import { defineConfig } from 'vitest/config';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import react from '@vitejs/plugin-react';
import { mkdirSync } from 'node:fs';

const root = `${import.meta.dirname}/`;
mkdirSync(`${root}dist`, { recursive: true }); // wrangler.jsonc declares ./dist as the assets directory; it must exist even before a build

// Two projects: the Worker route tests run inside the Workers runtime (workerd via Miniflare) against a real local D1 and R2
// (migration applied in test/setup.ts); the SPA tests (src/web) run in Node with happy-dom, so they never touch workerd.
export default defineConfig({
  test: {
    projects: [
      {
        plugins: [
          cloudflareTest(async () => ({
            wrangler: { configPath: './wrangler.jsonc' },
            miniflare: { bindings: { TEST_MIGRATIONS: await readD1Migrations(`${root}migrations`) } },
          })),
        ],
        test: {
          name: 'worker',
          include: ['test/**/*.test.ts', 'src/worker/**/*.test.ts', 'src/shared/**/*.test.ts'],
          setupFiles: ['./test/setup.ts'],
          fileParallelism: false,
        },
      },
      {
        plugins: [react()],
        test: { name: 'web', environment: 'happy-dom', include: ['src/web/**/*.test.{ts,tsx}'] },
      },
    ],
  },
});
