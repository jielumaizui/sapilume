import { describe, expect, it } from 'vitest';
import { ControlCenterSessionSchema } from './contracts/system.js';

describe('Control Center runtime contract', () => {
  it('composes the UserControl state schema without redeclaring a projection', () => {
    expect(
      ControlCenterSessionSchema.safeParse({
        sessionId: 'session-1',
        csrfToken: 'csrf-1',
        installationId: 'installation-1',
        userControl: {
          userId: 'user-1',
          locale: 'en',
          onboardingStep: 'done',
        },
        dataUses: [
          {
            useKind: 'NEW_CONVERSATION_CAPTURE',
            generation: 1,
            grants: [],
          },
          {
            useKind: 'CONTEXT_DELIVERY',
            generation: 4,
            grants: [
              {
                permissionId: 'grant-1',
                useKind: 'CONTEXT_DELIVERY',
                scope: {
                  agent: { mode: 'EXACT', value: 'registration-1' },
                  source: { mode: 'ANY' },
                  operation: { mode: 'ANY' },
                  processingLocation: { mode: 'ANY' },
                  provider: { mode: 'ANY' },
                  profileGeneration: { mode: 'ANY' },
                  binding: { mode: 'ANY' },
                  modelRole: { mode: 'ANY' },
                  modelPurpose: { mode: 'ANY' },
                  destinationFingerprint: { mode: 'ANY' },
                },
                state: 'granted',
                generation: 4,
                retentionPolicy: 'KEEP_UNTIL_USER_DELETES',
                createdAtMs: 1,
                updatedAtMs: 1,
              },
            ],
          },
        ],
        agents: [
          {
            agentRegistrationId: 'registration-1',
            agentType: 'codex',
            displayName: 'Codex',
            preference: 'enabled',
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
        needsAttention: { issues: [], totalCount: 0, nextCursor: null },
        diagnostics: {
          coreVersion: '0.0.0',
          pendingJobs: 0,
          failedJobs: 0,
          cognition: {
            pendingOperations: 0,
            processingOperations: 0,
            failedOperations: 0,
            openTails: 0,
            conflictOperations: 0,
            technical: {
              processorVersion: 'f1-automatic-coverage-v1',
              coveredSegments: 0,
              holeSegments: 0,
              lexicalPendingReceipts: 0,
              lexicalFailedReceipts: 0,
              lexicalWatermarkSeq: 0,
              semanticRelations: 0,
            },
          },
          recentActivity: [],
        },
        readModels: Object.fromEntries(['sources', 'workshop', 'hive', 'garden'].map((space) => [space, {
          schemaVersion: 1,
          ownerWatermark: 0,
          latestWrittenOwnerWatermark: 0,
          displayCacheGeneration: 0,
          permissionGeneration: 0,
          deletionGeneration: 0,
          readiness: 'CURRENT',
          backlogCount: 0,
          lastErrorCode: null,
        }])),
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
