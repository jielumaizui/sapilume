import { defineConfig } from 'vitest/config';
import { workspaceSourceAliases } from '../../vitest.workspace-source-aliases.js';

export default defineConfig({
  resolve: {
    alias: workspaceSourceAliases(new URL('../../', import.meta.url)),
  },
  test: {
    include: ['src/**/*.test.ts'],
  },
});
