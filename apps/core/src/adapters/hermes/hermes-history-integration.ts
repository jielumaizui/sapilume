import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { ConversationHistoryRegistrationInvalid } from '../../modules/source-evidence/source-conversation-history-contract.js';
import { HERMES_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import {
  HERMES_HISTORY_READER_ID,
  HERMES_HISTORY_READER_VERSION,
  HermesConversationHistoryReader,
  type HermesHistorySource,
} from './hermes-conversation-history-reader.js';
import { HermesNativeHistorySource } from './hermes-native-history-source.js';

export interface HermesHistoryDiscovery {
  discoverSessions(input: {
    readonly agentRegistrationId: string;
    readonly signal: AbortSignal;
    readonly deadlineAtMs: number;
  }): Promise<{ readonly discoveredSessionCount: number }>;
}

/** Routes Hermes' public session-export owner to SourceEvidence without a second store. */
export function createHermesHistoryIntegration(input: {
  readonly history: SourceEvidence['conversationHistory'];
  readonly userId: () => string;
  readonly source?: HermesHistorySource | undefined;
  readonly registration: (agentRegistrationId: string) => {
    readonly agentType: string;
    readonly connectorInstallationId: string | null;
  } | null;
}) {
  const reader = new HermesConversationHistoryReader(input.source ?? new HermesNativeHistorySource());
  const integration: HermesHistoryDiscovery & {
    readonly agentType: typeof HERMES_AGENT_TYPE;
    readonly reader: HermesConversationHistoryReader;
    observeSession(input: {
      readonly agentRegistrationId: string;
      readonly connectorInstallationId: string;
      readonly nativeSessionId: string;
    }): void;
  } = {
    agentType: HERMES_AGENT_TYPE,
    reader,
    async discoverSessions(discovery) {
      const registration = input.registration(discovery.agentRegistrationId);
      if (registration?.agentType !== HERMES_AGENT_TYPE || registration.connectorInstallationId === null) {
        throw new ConversationHistoryRegistrationInvalid();
      }
      const userId = input.userId();
      input.history.assertHistoryReadAuthorized({ userId, agentRegistrationId: discovery.agentRegistrationId });
      const sessions = await reader.listSessions(discovery);
      for (const session of sessions) {
        input.history.registerHistoryStream({
          userId,
          agentRegistrationId: discovery.agentRegistrationId,
          connectorInstallationId: registration.connectorInstallationId,
          surfaceId: 'tui',
          nativeSessionId: session.nativeSessionId,
          readerId: HERMES_HISTORY_READER_ID,
          readerVersion: HERMES_HISTORY_READER_VERSION,
        });
      }
      return { discoveredSessionCount: sessions.length };
    },
    observeSession(observation) {
      input.history.registerHistoryStream({
        userId: input.userId(),
        ...observation,
        surfaceId: 'tui',
        readerId: HERMES_HISTORY_READER_ID,
        readerVersion: HERMES_HISTORY_READER_VERSION,
      });
    },
  };
  return integration;
}
