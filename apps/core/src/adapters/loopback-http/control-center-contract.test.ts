import { describe, expect, it } from 'vitest';
import { ControlCenterSessionSchema } from './control-center-contract.js';

describe('Control Center runtime contract', () => {
  it('composes the UserControl state schema without redeclaring a projection', () => {
    expect(
      ControlCenterSessionSchema.safeParse({
        sessionId: 'session-1',
        csrfToken: 'csrf-1',
        userControl: {
          userId: 'user-1',
          locale: 'en',
          onboardingStep: 'done',
          defaultProjectId: null,
        },
        projects: [{ projectId: 'project-1', name: 'Alpha' }],
        dataUses: [
          { useKind: 'NEW_CONVERSATION_CAPTURE', state: 'revoked', generation: 1 },
          { useKind: 'CONTEXT_DELIVERY', state: 'granted', generation: 4 },
        ],
        agents: [
          {
            agentRegistrationId: 'registration-1',
            agentType: 'codex',
            displayName: 'Codex',
            preference: 'enabled',
            defaultProjectId: null,
            projectMappings: [],
            observed: {
              state: 'CONNECTING',
              reasonCode: 'CODEX_PLUGIN_NOT_INSTALLED',
              cliVersion: '0.142.0',
              desktopVersion: null,
              ideExtensionDetected: false,
              pluginInstalled: false,
              pluginVersion: null,
              mcpServerConfigured: false,
            },
          },
        ],
        needsAttention: [],
        diagnostics: { coreVersion: '0.0.0', pendingJobs: 0, failedJobs: 0, recentActivity: [] },
        controlCenterAddress: 'http://sapilume-test.localhost:23117/',
      }).success,
    ).toBe(true);
  });

  it('rejects a malformed session instead of trusting a TypeScript assertion', () => {
    const result = ControlCenterSessionSchema.safeParse({
      sessionId: 'session-1',
      csrfToken: 'csrf-1',
      userControl: {
        userId: 'user-1',
        locale: 'en',
        onboardingStep: 'done',
        onboardingCompleted: true,
      },
      controlCenterAddress: 'http://sapilume-test.localhost:23117/',
    });

    expect(result.success).toBe(false);
  });
});
