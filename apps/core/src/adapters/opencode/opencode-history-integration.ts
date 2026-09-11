import { OPENCODE_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { createNativeHistoryIntegration } from '../agent-connector/native-history-integration.js';
import {
  OPENCODE_HISTORY_READER_ID,
  OPENCODE_HISTORY_READER_VERSION,
  OpenCodeConversationHistoryReader,
  type OpenCodeHistorySource,
} from './opencode-conversation-history-reader.js';
import { OpenCodeNativeHistorySource, ProcessOpenCodeCliRunner } from './opencode-native-history-source.js';
import type { CliProcessRunner } from '../agent-connector/cli-process-runner.js';

export function createOpenCodeHistoryIntegration(input: {
  readonly history: SourceEvidence['conversationHistory'];
  readonly userId: () => string;
  readonly source?: OpenCodeHistorySource | undefined;
  readonly processes?: CliProcessRunner | undefined;
  readonly readerCancellationSettlementMs?: number | undefined;
  readonly registration: (agentRegistrationId: string) => {
    readonly agentType: string;
    readonly connectorInstallationId: string | null;
  } | null;
}) {
  return createNativeHistoryIntegration({
    ...input,
    agentType: OPENCODE_AGENT_TYPE,
    surfaceId: 'tui',
    readerId: OPENCODE_HISTORY_READER_ID,
    readerVersion: OPENCODE_HISTORY_READER_VERSION,
    reader: new OpenCodeConversationHistoryReader(input.source ?? new OpenCodeNativeHistorySource({ runner: new ProcessOpenCodeCliRunner(input.processes) })),
  });
}
