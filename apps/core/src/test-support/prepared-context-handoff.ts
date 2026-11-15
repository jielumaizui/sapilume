import { SqliteAgentRuntimeRepository } from '../adapters/sqlite/agent-runtime-repository.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';

export function reportPreparedContextHandoff(database: SqliteDatabase, packIdentity: string) {
  const runtime = new SqliteAgentRuntimeRepository(database);
  const begun = runtime.beginInitialExposure(
    {
      conversationCaptureGeneration: 0,
      runId: 'run-1',
      turnId: 'turn-1',
      agentRegistrationId: 'agent-1',
      connectorInstallationId: 'installation-1',
      agentSessionGeneration: 1,
      nativeSessionId: 'session-1',
      nativeTurnId: 'turn-1',
      initialContextEligible: true,
      contextPermissionGeneration: 3,
      deletionGenerationObserved: 0,
      refreshLimit: 2,
      contextConfigRevision: 0,
      contextTimeoutMs: 1_500,
      contextMaxItems: 20,
      contextMaxChars: 2_200,
      observability: 'OBSERVABLE',
      state: 'OPEN',
    },
    'exposure-1',
  );
  runtime.settleExposure({
    runId: begun.record.runId,
    exposureId: begun.exposureId,
    outcome: 'PREPARED',
    detailCode: null,
    contextPackIdentity: packIdentity,
    durationMs: 1,
  });
  return runtime.reportContextHandoff({
    agentRegistrationId: 'agent-1',
    connectorInstallationId: 'installation-1',
    nativeSessionId: 'session-1',
    nativeTurnId: 'turn-1',
    runId: 'run-1',
    exposureId: 'exposure-1',
    reportId: 'handoff-1',
    handoff: 'REPORTED',
    observedAtMs: 2,
  });
}
