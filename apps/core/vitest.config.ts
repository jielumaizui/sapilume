import { defineConfig } from 'vitest/config';
import { workspaceTestCache } from '../../vitest.workspace-cache.js';
import { workspaceSourceAliases } from '../../vitest.workspace-source-aliases.js';

const claudeHistoryTests = 'src/adapters/claude-code/claude-code-native-history-source.test.ts';

export default defineConfig({
  ...workspaceTestCache(import.meta.url),
  resolve: {
    alias: workspaceSourceAliases(new URL('../../', import.meta.url)),
  },
  test: {
    environment: 'node',
    // Keep the local Core scheduler aligned with the formal Windows gate. This
    // bounds shared child-process and native-addon contention without changing
    // the test denominator, per-test deadlines, retries, or assertions.
    maxWorkers: 2,
    reporters: [process.platform === 'win32' ? 'dot' : 'default', '../../scripts/vitest-execution-reporter.mjs'],
    setupFiles: ['src/test-support/isolated-agent-config.ts'],
    // Creating 20,000 native history files saturates Windows antivirus scanning.
    // Run that boundary suite separately so it cannot starve unrelated deadlines.
    ...(process.platform === 'win32'
      ? {
          projects: [
            { extends: true, test: { name: 'core', include: ['src/**/*.test.ts'], exclude: [claudeHistoryTests] } },
            { extends: true, test: { name: 'claude-history', include: [claudeHistoryTests], sequence: { groupOrder: 1 } } },
          ],
        }
      : { include: ['src/**/*.test.ts'] }),
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts', 'dist/**/*.js'],
      exclude: ['src/**/*.test.ts', 'src/test-support/**', 'src/test-fixtures/**', 'src/platform/macos-real.integration.ts', 'dist/development-executable/**'],
      excludeAfterRemap: true,
      reporter: ['text', 'json-summary'],
      reportsDirectory: '../../coverage/core',
      thresholds: { statements: 70, branches: 66.6, functions: 70, lines: 70 },
    },
  },
});
