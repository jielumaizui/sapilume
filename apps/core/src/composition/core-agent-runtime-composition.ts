import { SqliteAgentRuntimeRepository } from '../adapters/sqlite/agent-runtime-repository.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { AgentRuntime } from '../modules/agent-runtime/agent-runtime.js';
import type { Context } from '../modules/context/context.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import type { Evolution } from '../modules/evolution/evolution.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import type { UserControl } from '../modules/user-control/user-control.js';
import type { ConfigurationCatalog } from '../application/configuration-catalog.js';

export function buildAgentRuntime(
  database: SqliteDatabase,
  context: Context,
  configuration: ConfigurationCatalog,
  dataLifecycle: DataLifecycle,
  sourceEvidence: SourceEvidence,
  userControl: UserControl,
  evolution: () => Evolution | null,
): AgentRuntime {
  return new AgentRuntime(
    new SqliteAgentRuntimeRepository(database),
    context,
    () => configuration.effectiveContextRunBudget(),
    (input) => {
      const userId = userControl.getState().userId;
      const sourceId = sourceEvidence.connectorCapture.findConversationSourceId({
        userId,
        agentRegistrationId: input.agentRegistrationId,
        connectorInstallationId: input.connectorInstallationId,
        nativeSessionId: input.nativeSessionId,
      });
      const contextEligibility = dataLifecycle.checkEligibility({
        useKind: 'CONTEXT_DELIVERY',
        userId,
        scope: exactDataUseScope({ agent: input.agentRegistrationId, ...(sourceId === null ? {} : { source: sourceId }) }),
      });
      return {
        eligible: contextEligibility.eligible,
        contextPermissionGeneration: contextEligibility.generation,
        deletionGenerationObserved: sourceId === null ? 0 : (dataLifecycle.deletionBarrierFor('source', sourceId)?.generation ?? 0),
      };
    },
    (runKey) => dataLifecycle.agentRunDeletionBarrier(runKey) !== null,
    {
      snapshot: (nowMs) => evolution()?.snapshotContextPolicyForRun(nowMs) ?? null,
      resolve: (record, nowMs) =>
        evolution()?.frozenContextPolicy(
          record.policyCandidateId!,
          record.policyEvaluationId!,
          record.policyValidityGeneration!,
          record.policyPayloadDigest!,
          nowMs,
        ) ?? null,
    },
    () => userControl.llmRoleActivation().switchRevision,
  );
}
