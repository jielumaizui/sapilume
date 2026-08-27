import { defineConfig } from 'vitest/config';
import { workspaceSourceAliases } from '../../vitest.workspace-source-aliases.js';

export default defineConfig({
  resolve: {
    alias: workspaceSourceAliases(new URL('../../', import.meta.url)),
  },
  test: {
    environment: 'node',
    // The default per-test reporter can backpressure Windows pipes while
    // hundreds of files run in parallel. Dot keeps the same tests, workers,
    // failure details and summary without turning console I/O into workload.
    reporters: process.platform === 'win32' ? ['dot'] : ['default'],
    include: ['src/**/*.test.ts'],
    setupFiles: ['src/test-support/isolated-agent-config.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: ['src/**/*.test.ts', 'src/test-support/**', 'src/test-fixtures/**'],
      reporter: ['text', 'json-summary'],
      reportsDirectory: '../../coverage/core',
      thresholds: { statements: 70, branches: 70, functions: 70, lines: 70 },
    },
  },
});
