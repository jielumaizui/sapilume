import { homedir } from 'node:os';
import { join } from 'node:path';
import { ConversationHistoryRegistrationInvalid } from '../../modules/source-evidence/source-conversation-history-contract.js';
import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { WORKBUDDY_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import { registerDiscoveredHistorySessions } from '../agent-connector/native-history-integration.js';
import {
  WORKBUDDY_HISTORY_READER_ID,
  WORKBUDDY_HISTORY_READER_VERSION,
  WorkBuddyConversationHistoryReader,
  type WorkBuddyHistorySource,
} from './workbuddy-history.js';
import { WorkBuddyNativeHistorySource } from './workbuddy-history.js';

export interface WorkBuddyHistoryDiscovery {
  discoverSessions(input: {
    readonly agentRegistrationId: string;
    readonly signal: AbortSignal;
    readonly deadlineAtMs: number;
  }): Promise<{ readonly discoveredSessionCount: number; readonly readerDriftSessionCount: number }>;
}

/** Connects WorkBuddy's official transcript owner to the SourceEvidence history owner. */
export function createWorkBuddyHistoryIntegration(input: {
  readonly history: SourceEvidence['conversationHistory'];
  readonly userId: () => string;
  readonly profileRoot?: string | undefined;
  readonly source?: WorkBuddyHistorySource | undefined;
  readonly registration: (agentRegistrationId: string) => {
    readonly agentType: string;
    readonly connectorInstallationId: string | null;
  } | null;
}) {
  const profileRoot = input.profileRoot ?? process.env['WORKBUDDY_CONFIG_DIR'] ?? join(homedir(), '.workbuddy');
  const reader = new WorkBuddyConversationHistoryReader(input.source ?? new WorkBuddyNativeHistorySource(profileRoot));
  const integration: WorkBuddyHistoryDiscovery & {
    readonly agentType: typeof WORKBUDDY_AGENT_TYPE;
    readonly reader: WorkBuddyConversationHistoryReader;
    observeSession(input: { readonly agentRegistrationId: string; readonly connectorInstallationId: string; readonly nativeSessionId: string }): void;
  } = {
    agentType: WORKBUDDY_AGENT_TYPE,
    reader,
    async discoverSessions(discovery) {
      const registration = input.registration(discovery.agentRegistrationId);
      if (registration?.agentType !== WORKBUDDY_AGENT_TYPE || registration.connectorInstallationId === null) {
        throw new ConversationHistoryRegistrationInvalid();
      }
      const connectorInstallationId = registration.connectorInstallationId;
      const userId = input.userId();
      input.history.assertHistoryReadAuthorized({ userId, agentRegistrationId: discovery.agentRegistrationId });
      const sessions = await reader.listSessions(discovery);
      return registerDiscoveredHistorySessions(
        input.history,
        sessions.map((session) => ({
          userId,
          agentRegistrationId: discovery.agentRegistrationId,
          connectorInstallationId,
          surfaceId: 'desktop',
          nativeSessionId: session.nativeSessionId,
          readerId: WORKBUDDY_HISTORY_READER_ID,
          readerVersion: WORKBUDDY_HISTORY_READER_VERSION,
        })),
      );
    },
    observeSession(observation) {
      input.history.observeLiveSession({
        userId: input.userId(),
        ...observation,
        surfaceId: 'desktop',
        readerId: WORKBUDDY_HISTORY_READER_ID,
        readerVersion: WORKBUDDY_HISTORY_READER_VERSION,
      });
    },
  };
  return integration;
}
