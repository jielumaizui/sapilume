import { homedir } from 'node:os';
import { join } from 'node:path';
import { CLAUDE_CODE_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { ConversationHistoryRegistrationInvalid } from '../../modules/source-evidence/source-conversation-history-contract.js';
import {
  CLAUDE_CODE_HISTORY_READER_ID,
  CLAUDE_CODE_HISTORY_READER_VERSION,
  ClaudeCodeConversationHistoryReader,
  type ClaudeCodeHistorySource,
} from './claude-code-conversation-history-reader.js';
import { ClaudeCodeNativeHistorySource } from './claude-code-native-history-source.js';

export interface ClaudeCodeHistoryDiscovery {
  discoverSessions(input: {
    readonly agentRegistrationId: string;
    readonly signal: AbortSignal;
    readonly deadlineAtMs: number;
  }): Promise<{ readonly discoveredSessionCount: number }>;
}

/** Connects Claude Code's official transcript owner to the SourceEvidence history owner. */
export function createClaudeCodeHistoryIntegration(input: {
  readonly history: SourceEvidence['conversationHistory'];
  readonly userId: () => string;
  readonly claudeDir?: string | undefined;
  readonly source?: ClaudeCodeHistorySource | undefined;
  readonly registration: (agentRegistrationId: string) => {
    readonly agentType: string;
    readonly connectorInstallationId: string | null;
  } | null;
}) {
  const claudeDir = input.claudeDir ?? process.env['CLAUDE_CONFIG_DIR'] ?? join(homedir(), '.claude');
  const reader = new ClaudeCodeConversationHistoryReader(
    input.source ?? new ClaudeCodeNativeHistorySource(join(claudeDir, 'projects')),
  );
  const integration: ClaudeCodeHistoryDiscovery & {
    readonly agentType: typeof CLAUDE_CODE_AGENT_TYPE;
    readonly reader: ClaudeCodeConversationHistoryReader;
    observeSession(input: {
      readonly agentRegistrationId: string;
      readonly connectorInstallationId: string;
      readonly nativeSessionId: string;
    }): void;
  } = {
    agentType: CLAUDE_CODE_AGENT_TYPE,
    reader,
    async discoverSessions(discovery) {
      const registration = input.registration(discovery.agentRegistrationId);
      if (registration?.agentType !== CLAUDE_CODE_AGENT_TYPE || registration.connectorInstallationId === null) {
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
          readerId: CLAUDE_CODE_HISTORY_READER_ID,
          readerVersion: CLAUDE_CODE_HISTORY_READER_VERSION,
        });
      }
      return { discoveredSessionCount: sessions.length };
    },
    observeSession(observation) {
      input.history.registerHistoryStream({
        userId: input.userId(),
        ...observation,
        surfaceId: 'tui',
        readerId: CLAUDE_CODE_HISTORY_READER_ID,
        readerVersion: CLAUDE_CODE_HISTORY_READER_VERSION,
      });
    },
  };
  return integration;
}
