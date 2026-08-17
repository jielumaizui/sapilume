import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { ConversationHistoryRegistrationInvalid } from '../../modules/source-evidence/source-conversation-history-contract.js';
import { OPENCLAW_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import { OPENCLAW_HISTORY_READER_ID, OPENCLAW_HISTORY_READER_VERSION, OpenClawConversationHistoryReader, type OpenClawHistorySource } from './openclaw-conversation-history-reader.js';
import { OpenClawNativeHistorySource } from './openclaw-native-history-source.js';

/** Routes version-bound public OpenClaw session JSONL into SourceEvidence. */
export function createOpenClawHistoryIntegration(input: { readonly history: SourceEvidence['conversationHistory']; readonly userId: () => string; readonly source?: OpenClawHistorySource | undefined; readonly registration: (agentRegistrationId: string) => { readonly agentType: string; readonly connectorInstallationId: string | null } | null }) {
  const reader = new OpenClawConversationHistoryReader(input.source ?? new OpenClawNativeHistorySource());
  return {
    agentType: OPENCLAW_AGENT_TYPE,
    reader,
    async discoverSessions(discovery: { readonly agentRegistrationId: string; readonly signal: AbortSignal; readonly deadlineAtMs: number }) {
      const registration = input.registration(discovery.agentRegistrationId);
      if (registration?.agentType !== OPENCLAW_AGENT_TYPE || registration.connectorInstallationId === null) throw new ConversationHistoryRegistrationInvalid();
      const userId = input.userId(); input.history.assertHistoryReadAuthorized({ userId, agentRegistrationId: discovery.agentRegistrationId });
      const sessions = await reader.listSessions(discovery);
      for (const session of sessions) input.history.registerHistoryStream({ userId, agentRegistrationId: discovery.agentRegistrationId, connectorInstallationId: registration.connectorInstallationId, surfaceId: 'im-gateway', nativeSessionId: session.nativeSessionId, readerId: OPENCLAW_HISTORY_READER_ID, readerVersion: OPENCLAW_HISTORY_READER_VERSION });
      return { discoveredSessionCount: sessions.length };
    },
    observeSession(observation: { readonly agentRegistrationId: string; readonly connectorInstallationId: string; readonly nativeSessionId: string }): void {
      input.history.registerHistoryStream({ userId: input.userId(), ...observation, surfaceId: 'im-gateway', readerId: OPENCLAW_HISTORY_READER_ID, readerVersion: OPENCLAW_HISTORY_READER_VERSION });
    },
  };
}
