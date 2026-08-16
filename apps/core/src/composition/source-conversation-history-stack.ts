import { createCodexHistoryIntegration } from '../adapters/codex/codex-history-integration.js';
import type { CodexHistorySource } from '../adapters/codex/codex-conversation-history-reader.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import type {
  ConversationHistoryPorts,
  ConversationHistoryReader,
} from '../modules/source-evidence/source-conversation-history-contract.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import type { UserControl } from '../modules/user-control/user-control.js';

export function buildConversationHistoryStack(input: {
  readonly sourceEvidence: SourceEvidence;
  readonly userControl: UserControl;
  readonly dataLifecycle: DataLifecycle;
  readonly additionalReaders: readonly ConversationHistoryReader[];
  readonly codexHistorySource?: CodexHistorySource | undefined;
  readonly drain: ConversationHistoryPorts['drain'];
  readonly retryPolicy: ConversationHistoryPorts['retryPolicy'];
  readonly claimLeaseMs: number;
  readonly inboxLimits: ConversationHistoryPorts['inboxLimits'];
  readonly onTerminalFailure: NonNullable<ConversationHistoryPorts['onTerminalFailure']>;
}) {
  const integration = createCodexHistoryIntegration({
    history: input.sourceEvidence.conversationHistory,
    userId: () => input.userControl.getState().userId,
    source: input.codexHistorySource,
    registration: (agentRegistrationId) => {
      const connection = input.userControl.getAgentConnection(agentRegistrationId);
      if (connection === null) return null;
      return {
        agentType: connection.agentType,
        connectorInstallationId: input.userControl
          .getActiveLocalAgentBinding(agentRegistrationId)?.agentInstallationId ?? null,
      };
    },
  });
  const readers = new Map<string, ConversationHistoryReader>();
  for (const reader of [integration.reader, ...input.additionalReaders]) {
    const key = `${reader.readerId}@${reader.readerVersion}`;
    if (readers.has(key)) throw new Error(`duplicate ConversationHistoryReader: ${key}`);
    readers.set(key, reader);
  }
  input.sourceEvidence.conversationHistory.attach({
    readerFor: (readerId, readerVersion) => readers.get(`${readerId}@${readerVersion}`) ?? null,
    historyReadGrant: ({ userId, agentRegistrationId }) => {
      const eligibility = input.dataLifecycle.checkEligibility({
        useKind: 'CONVERSATION_HISTORY_READ',
        userId,
        scope: exactDataUseScope({ agent: agentRegistrationId }),
      });
      if (eligibility.matchedGrants.length !== 1) return null;
      const grant = eligibility.matchedGrants[0]!;
      return { permissionId: grant.permissionId, generation: grant.generation };
    },
    eligibility: {
      check: ({ userId, permissionId }) => {
        const grant = input.dataLifecycle.dataUseGrant(permissionId);
        return {
          granted: grant !== null && grant.userId === userId && grant.state === 'granted',
          generation: grant?.generation ?? null,
        };
      },
    },
    drain: input.drain,
    retryPolicy: input.retryPolicy,
    claimLeaseMs: input.claimLeaseMs,
    previewTtlMs: 10 * 60 * 1000,
    importDeadlineMs: 5 * 60 * 1000,
    inboxLimits: input.inboxLimits,
    onTerminalFailure: input.onTerminalFailure,
  });
  return integration;
}
