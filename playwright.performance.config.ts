import { defineConfig } from '@playwright/test';

export default defineConfig({
  outputDir: process.env['SAPILUME_TEST_OUTPUT_DIR'] ?? './test-results',
  testDir: './tests/performance',
  timeout: 15 * 60_000,
  workers: 1,
  reporter: [['list']],
  use: { headless: true },
});
