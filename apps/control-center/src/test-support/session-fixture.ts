import type { ControlCenterSession } from '@sapilume/core/control-center/system-contract';

export function sessionFixture(): ControlCenterSession {
  const readModel: ControlCenterSession['readModels']['hive'] = {
    schemaVersion: 1,
    ownerWatermark: 0,
    latestWrittenOwnerWatermark: 0,
    displayCacheGeneration: 0,
    permissionGeneration: 4,
    deletionGeneration: 0,
    readiness: 'CURRENT',
    backlogCount: 0,
    lastErrorCode: null,
  };
  return {
    sessionId: 'session-1',
    csrfToken: 'csrf-1',
    installationId: 'installation-1',
    platform: { kind: 'windows', credentialStoreLabel: 'Credential Manager' },
    userControl: { userId: 'user-1', locale: 'en', onboardingStep: 'done' },
    dataUses: [
      { useKind: 'NEW_CONVERSATION_CAPTURE', generation: 1, grants: [] },
      { useKind: 'CONTEXT_DELIVERY', generation: 1, grants: [] },
      { useKind: 'NEW_FILE_IMPORT', generation: 1, grants: [] },
      { useKind: 'MODEL_PROCESSING', generation: 1, grants: [] },
    ],
    agents: [],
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
    readModels: {
      sources: { ...readModel },
      workshop: { ...readModel },
      hive: { ...readModel },
      garden: { ...readModel },
    },
    controlCenterAddress: 'http://sapilume-test.localhost:23117/',
  };
}
