import { defineConfig } from 'vitest/config';
import { workspaceTestCache } from '../../vitest.workspace-cache.js';

export default defineConfig({
  ...workspaceTestCache(import.meta.url),
  test: {
    reporters: ['default', '../../scripts/vitest-execution-reporter.mjs'],
    include: ['src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts'],
      reporter: ['text', 'json-summary'],
      reportsDirectory: '../../coverage/contracts',
      thresholds: { lines: 100, functions: 100, branches: 95, statements: 100 },
    },
  },
});
