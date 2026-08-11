import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/performance',
  timeout: 15 * 60_000,
  workers: 1,
  reporter: [['list']],
  use: { headless: true },
});
