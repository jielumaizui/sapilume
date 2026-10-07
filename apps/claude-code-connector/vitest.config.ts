import { defineConfig } from 'vitest/config';
import { workspaceTestCache } from '../../vitest.workspace-cache.js';
import { workspaceSourceAliases } from '../../vitest.workspace-source-aliases.js';

export default defineConfig({
  ...workspaceTestCache(import.meta.url),
  resolve: {
    alias: workspaceSourceAliases(new URL('../../', import.meta.url)),
  },
  test: {
    reporters: ['default', '../../scripts/vitest-execution-reporter.mjs'],
    include: ['src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts'],
      reporter: ['text', 'json-summary'],
      reportsDirectory: '../../coverage/claude-code-connector',
      thresholds: { statements: 70, branches: 70.9, functions: 69.7, lines: 70 },
    },
  },
});
