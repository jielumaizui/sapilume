import { defineConfig } from 'vitest/config';
import { workspaceSourceAliases } from '../../vitest.workspace-source-aliases.js';

export default defineConfig({
  resolve: {
    alias: workspaceSourceAliases(new URL('../../', import.meta.url)),
  },
  test: {
    environment: 'node',
    // Keep the local Core scheduler aligned with the formal Windows gate. This
    // bounds shared child-process and native-addon contention without changing
    // the test denominator, per-test deadlines, retries, or assertions.
    maxWorkers: 2,
    reporters: process.platform === 'win32' ? ['dot'] : ['default'],
    include: ['src/**/*.test.ts'],
    setupFiles: ['src/test-support/isolated-agent-config.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts', 'dist/**/*.js'],
      exclude: ['src/**/*.test.ts', 'src/test-support/**', 'src/test-fixtures/**', 'dist/development-executable/**'],
      excludeAfterRemap: true,
      reporter: ['text', 'json-summary'],
      reportsDirectory: '../../coverage/core',
      thresholds: { statements: 70, branches: 66.6, functions: 70, lines: 70 },
    },
  },
});
