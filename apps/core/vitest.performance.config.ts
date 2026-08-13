import { defineConfig } from 'vitest/config';
import { workspaceSourceAliases } from '../../vitest.workspace-source-aliases.js';

export default defineConfig({
  resolve: {
    alias: workspaceSourceAliases(new URL('../../', import.meta.url)),
  },
  test: {
    environment: 'node',
    include: ['performance/**/*.test.ts'],
    setupFiles: ['./performance/loopback-localhost-lookup.ts'],
    fileParallelism: false,
    maxWorkers: 1,
  },
});
