import { homedir } from 'node:os';
import { join } from 'node:path';
import { ConversationHistoryRegistrationInvalid } from '../../modules/source-evidence/source-conversation-history-contract.js';
import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { CODEX_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import { CodexAppServerThreadClient } from './codex-app-server-thread-client.js';
import {
  CODEX_HISTORY_READER_ID,
  CODEX_HISTORY_READER_VERSION,
  CodexConversationHistoryReader,
  type CodexHistorySource,
} from './codex-conversation-history-reader.js';
import { CodexNativeHistorySource } from './codex-native-history-source.js';
import { createCodexPlatformPolicy } from './codex-platform-policy.js';
import { CodexRolloutHistorySource } from './codex-rollout-history-source.js';

export interface CodexHistoryDiscovery {
  discoverSessions(input: {
    readonly agentRegistrationId: string;
    readonly signal: AbortSignal;
    readonly deadlineAtMs: number;
  }): Promise<{ readonly discoveredSessionCount: number }>;
}

export function createCodexHistoryIntegration(input: {
  readonly history: SourceEvidence['conversationHistory'];
  readonly userId: () => string;
  readonly codexHome?: string | undefined;
  readonly codexExecutable?: string | undefined;
  readonly source?: CodexHistorySource | undefined;
  readonly registration: (agentRegistrationId: string) => {
    readonly agentType: string;
    readonly connectorInstallationId: string | null;
  } | null;
}) {
  const codexHome = input.codexHome ?? (process.env.CODEX_HOME?.trim() || join(homedir(), '.codex'));
  const platformPolicy = createCodexPlatformPolicy();
  const source =
    input.source ??
    new CodexNativeHistorySource(
      new CodexAppServerThreadClient({
        executable: input.codexExecutable,
        codexHome,
        processLifecycle: platformPolicy.processLifecycle,
      }),
      new CodexRolloutHistorySource(codexHome),
      platformPolicy.supportedThreadCliVersion,
    );
  const reader = new CodexConversationHistoryReader(source);
  const integration: CodexHistoryDiscovery & {
    readonly agentType: typeof CODEX_AGENT_TYPE;
    reader: CodexConversationHistoryReader;
    observeSession(observation: { readonly agentRegistrationId: string; readonly connectorInstallationId: string; readonly nativeSessionId: string }): void;
  } = {
    agentType: CODEX_AGENT_TYPE,
    reader,
    async discoverSessions(discovery) {
      const registration = input.registration(discovery.agentRegistrationId);
      if (registration?.agentType !== CODEX_AGENT_TYPE || registration.connectorInstallationId === null) {
        throw new ConversationHistoryRegistrationInvalid();
      }
      const userId = input.userId();
      input.history.assertHistoryReadAuthorized({
        userId,
        agentRegistrationId: discovery.agentRegistrationId,
      });
      const sessions = await reader.listSessions(discovery);
      for (const session of sessions) {
        input.history.registerHistoryStream({
          userId,
          agentRegistrationId: discovery.agentRegistrationId,
          connectorInstallationId: registration.connectorInstallationId,
          surfaceId: 'tui',
          nativeSessionId: session.nativeSessionId,
          readerId: CODEX_HISTORY_READER_ID,
          readerVersion: CODEX_HISTORY_READER_VERSION,
        });
      }
      return { discoveredSessionCount: sessions.length };
    },
    observeSession(observation: { readonly agentRegistrationId: string; readonly connectorInstallationId: string; readonly nativeSessionId: string }): void {
      input.history.registerHistoryStream({
        userId: input.userId(),
        ...observation,
        surfaceId: 'tui',
        readerId: CODEX_HISTORY_READER_ID,
        readerVersion: CODEX_HISTORY_READER_VERSION,
      });
    },
  };
  return integration;
}
