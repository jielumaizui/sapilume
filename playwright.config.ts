import { defineConfig } from '@playwright/test';

export default defineConfig({
  globalSetup: './scripts/e2e-system-chrome-preflight.mjs',
  testDir: './tests/e2e',
  timeout: 30_000,
  workers: 1,
  reporter: [['list'], ['./scripts/playwright-execution-reporter.mjs']],
  use: {
    headless: true,
  },
});
