import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { ConversationHistoryRegistrationInvalid } from '../../modules/source-evidence/source-conversation-history-contract.js';
import { OPENCODE_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import {
  OPENCODE_HISTORY_READER_ID,
  OPENCODE_HISTORY_READER_VERSION,
  OpenCodeConversationHistoryReader,
  type OpenCodeHistorySource,
} from './opencode-conversation-history-reader.js';
import { OpenCodeNativeHistorySource } from './opencode-native-history-source.js';

export interface OpenCodeHistoryDiscovery {
  discoverSessions(input: {
    readonly agentRegistrationId: string;
    readonly signal: AbortSignal;
    readonly deadlineAtMs: number;
  }): Promise<{ readonly discoveredSessionCount: number }>;
}

/** Routes OpenCode's public export owner to SourceEvidence history without a second store. */
export function createOpenCodeHistoryIntegration(input: {
  readonly history: SourceEvidence['conversationHistory'];
  readonly userId: () => string;
  readonly source?: OpenCodeHistorySource | undefined;
  readonly registration: (agentRegistrationId: string) => {
    readonly agentType: string;
    readonly connectorInstallationId: string | null;
  } | null;
}) {
  const reader = new OpenCodeConversationHistoryReader(input.source ?? new OpenCodeNativeHistorySource());
  const integration: OpenCodeHistoryDiscovery & {
    readonly agentType: typeof OPENCODE_AGENT_TYPE;
    readonly reader: OpenCodeConversationHistoryReader;
    observeSession(input: {
      readonly agentRegistrationId: string;
      readonly connectorInstallationId: string;
      readonly nativeSessionId: string;
    }): void;
  } = {
    agentType: OPENCODE_AGENT_TYPE,
    reader,
    async discoverSessions(discovery) {
      const registration = input.registration(discovery.agentRegistrationId);
      if (registration?.agentType !== OPENCODE_AGENT_TYPE || registration.connectorInstallationId === null) {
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
          readerId: OPENCODE_HISTORY_READER_ID,
          readerVersion: OPENCODE_HISTORY_READER_VERSION,
        });
      }
      return { discoveredSessionCount: sessions.length };
    },
    observeSession(observation) {
      input.history.registerHistoryStream({
        userId: input.userId(),
        ...observation,
        surfaceId: 'tui',
        readerId: OPENCODE_HISTORY_READER_ID,
        readerVersion: OPENCODE_HISTORY_READER_VERSION,
      });
    },
  };
  return integration;
}
