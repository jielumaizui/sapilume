import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';
import { workspaceTestCache } from '../../vitest.workspace-cache.js';
import { workspaceSourceAliases } from '../../vitest.workspace-source-aliases.js';

export default defineConfig({
  ...workspaceTestCache(import.meta.url),
  plugins: [react()],
  resolve: {
    alias: workspaceSourceAliases(new URL('../../', import.meta.url)),
  },
  test: {
    reporters: ['default', '../../scripts/vitest-execution-reporter.mjs'],
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'src/test-support/**'],
      reporter: ['text', 'json-summary'],
      reportsDirectory: '../../coverage/control-center',
      thresholds: {
        statements: 25,
        branches: 64.8,
        functions: 58,
        lines: 25,
        'src/features/settings/ModelProfileCard.tsx': {
          statements: 91.3,
          branches: 82.5,
          functions: 90.2,
          lines: 95,
        },
        'src/features/settings/ModelRolesPanel.tsx': {
          statements: 100,
          branches: 100,
          functions: 100,
          lines: 100,
        },
        'src/app/EvidenceAnswerResults.tsx': {
          statements: 100,
          branches: 100,
          functions: 100,
          lines: 100,
        },
        'src/features/cognition-hive/CognitionMocPanel.tsx': {
          statements: 80,
          branches: 55,
          functions: 60,
          lines: 80,
        },
        'src/features/cognition-hive/ContextEvidenceLinks.tsx': {
          statements: 100,
          branches: 100,
          functions: 100,
          lines: 100,
        },
        'src/features/cognition-workshop/WorkshopQualityPanel.tsx': {
          statements: 90,
          branches: 60,
          functions: 70,
          lines: 90,
        },
        'src/features/needs-attention/NeedsAttentionPanel.tsx': {
          statements: 83.3,
          branches: 35,
          functions: 75,
          lines: 83.3,
        },
        'src/features/needs-attention/NeedsAttentionInspectorContent.tsx': {
          statements: 75,
          branches: 20,
          functions: 60,
          lines: 75,
        },
        'src/features/agents/AgentsPage.tsx': {
          statements: 75,
          branches: 45,
          functions: 40,
          lines: 75,
        },
        'src/features/agents/AgentInspectorContent.tsx': {
          statements: 80,
          branches: 20,
          functions: 100,
          lines: 80,
        },
        'src/features/agents/agent-presentation.ts': {
          statements: 85,
          branches: 60,
          functions: 100,
          lines: 85,
        },
      },
    },
  },
});
