import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/performance',
  testMatch: '*.spec.ts',
  timeout: 120_000,
  workers: 1,
  reporter: [['list']],
  use: {
    headless: true,
  },
});
