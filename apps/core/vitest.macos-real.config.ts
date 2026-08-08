import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/platform/macos-real.integration.ts'],
    fileParallelism: false,
  },
});
