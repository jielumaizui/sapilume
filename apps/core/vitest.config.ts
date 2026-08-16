import { defineConfig } from 'vitest/config';
import { workspaceSourceAliases } from '../../vitest.workspace-source-aliases.js';

export default defineConfig({
  resolve: {
    alias: workspaceSourceAliases(new URL('../../', import.meta.url)),
  },
  test: {
    environment: 'node',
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
