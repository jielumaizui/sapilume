import { defineConfig } from 'vitest/config';
import { workspaceTestCache } from '../../vitest.workspace-cache.js';
import { workspaceSourceAliases } from '../../vitest.workspace-source-aliases.js';

export default defineConfig({
  ...workspaceTestCache(import.meta.url),
  resolve: {
    alias: workspaceSourceAliases(new URL('../../', import.meta.url)),
  },
  test: {
    environment: 'node',
    // Keep successful measurement receipts visible in agent and terminal runs.
    reporters: ['default'],
    include: ['performance/**/*.test.ts'],
    setupFiles: ['./performance/loopback-localhost-lookup.ts'],
    fileParallelism: false,
    maxWorkers: 1,
  },
});
