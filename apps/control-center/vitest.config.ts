import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';
import { workspaceSourceAliases } from '../../vitest.workspace-source-aliases.js';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: workspaceSourceAliases(new URL('../../', import.meta.url)),
  },
  test: {
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
      reporter: ['text', 'json-summary'],
      reportsDirectory: '../../coverage/control-center',
      thresholds: {
        statements: 25,
        branches: 80,
        functions: 58,
        lines: 25,
        'src/features/settings/ModelProfileCard.tsx': {
          statements: 95,
          branches: 90,
          functions: 95,
          lines: 95,
        },
        'src/features/settings/ModelRolesPanel.tsx': {
          statements: 100,
          branches: 100,
          functions: 100,
          lines: 100,
        },
      },
    },
  },
});
