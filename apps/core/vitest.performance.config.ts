import { defineConfig } from 'vitest/config';
import { workspaceTestCache } from '../../vitest.workspace-cache.js';

export default defineConfig({
  ...workspaceTestCache(import.meta.url),
  test: {
    environment: 'node',
    // Performance measures built production owners through Node's native loader.
    // Source aliases and Vite's second module graph belong to unit tests.
    server: { deps: { external: [/[/\\](?:apps|packages)[/\\][^/\\]+[/\\]dist[/\\]/] } },
    // Keep successful measurement receipts visible in agent and terminal runs.
    reporters: ['default'],
    include: ['performance/**/*.test.ts'],
    setupFiles: ['./performance/loopback-localhost-lookup.ts'],
    fileParallelism: false,
    maxWorkers: 1,
  },
});
