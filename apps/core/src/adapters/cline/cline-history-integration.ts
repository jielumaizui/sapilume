import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { ConversationHistoryRegistrationInvalid } from '../../modules/source-evidence/source-conversation-history-contract.js';
import { CLINE_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import { CLINE_HISTORY_READER_ID, CLINE_HISTORY_READER_VERSION, ClineConversationHistoryReader, type ClineHistorySource } from './cline-conversation-history-reader.js';
import { ClineNativeHistorySource } from './cline-native-history-source.js';

/** Routes Cline's public exported session messages to SourceEvidence without retaining a second transcript. */
export function createClineHistoryIntegration(input: { readonly history: SourceEvidence['conversationHistory']; readonly userId: () => string; readonly source?: ClineHistorySource | undefined; readonly registration: (agentRegistrationId: string) => { readonly agentType: string; readonly connectorInstallationId: string | null } | null; }) {
  const reader = new ClineConversationHistoryReader(input.source ?? new ClineNativeHistorySource());
  return {
    agentType: CLINE_AGENT_TYPE,
    reader,
    async discoverSessions(discovery: { readonly agentRegistrationId: string; readonly signal: AbortSignal; readonly deadlineAtMs: number }) {
      const registration = input.registration(discovery.agentRegistrationId);
      if (registration?.agentType !== CLINE_AGENT_TYPE || registration.connectorInstallationId === null) throw new ConversationHistoryRegistrationInvalid();
      const userId = input.userId();
      input.history.assertHistoryReadAuthorized({ userId, agentRegistrationId: discovery.agentRegistrationId });
      const sessions = await reader.listSessions(discovery);
      for (const session of sessions) input.history.registerHistoryStream({ userId, agentRegistrationId: discovery.agentRegistrationId, connectorInstallationId: registration.connectorInstallationId, surfaceId: 'tui', nativeSessionId: session.nativeSessionId, readerId: CLINE_HISTORY_READER_ID, readerVersion: CLINE_HISTORY_READER_VERSION });
      return { discoveredSessionCount: sessions.length };
    },
    observeSession(observation: { readonly agentRegistrationId: string; readonly connectorInstallationId: string; readonly nativeSessionId: string }): void {
      input.history.registerHistoryStream({ userId: input.userId(), ...observation, surfaceId: 'tui', readerId: CLINE_HISTORY_READER_ID, readerVersion: CLINE_HISTORY_READER_VERSION });
    },
  };
}
