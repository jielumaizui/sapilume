import { defineConfig } from 'vitest/config';
import { workspaceTestCache } from '../../vitest.workspace-cache.js';
import { workspaceSourceAliases } from '../../vitest.workspace-source-aliases.js';

export default defineConfig({
  ...workspaceTestCache(import.meta.url),
  resolve: { alias: workspaceSourceAliases(new URL('../../', import.meta.url)) },
  test: {
    reporters: ['default', '../../scripts/vitest-execution-reporter.mjs'],
    include: ['src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts', 'src/core-service.ts'],
      reporter: ['text', 'json-summary'],
      reportsDirectory: '../../coverage/agent-connector-bridge',
      thresholds: { lines: 85, functions: 85, branches: 80, statements: 85 },
    },
  },
});
