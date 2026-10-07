import { defineConfig } from '@playwright/test';

export default defineConfig({
  outputDir: process.env['SAPILUME_TEST_OUTPUT_DIR'] ?? './test-results',
  globalSetup: './scripts/e2e-system-chrome-preflight.mjs',
  testDir: './tests/e2e',
  timeout: 30_000,
  workers: 1,
  reporter: [['list'], ['./scripts/playwright-execution-reporter.mjs']],
  use: {
    headless: true,
  },
});
