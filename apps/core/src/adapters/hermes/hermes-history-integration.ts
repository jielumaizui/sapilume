import { HERMES_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { createNativeHistoryIntegration } from '../agent-connector/native-history-integration.js';
import {
  HERMES_HISTORY_READER_ID,
  HERMES_HISTORY_READER_VERSION,
  HermesConversationHistoryReader,
  type HermesHistorySource,
} from './hermes-conversation-history-reader.js';
import { HermesNativeHistorySource } from './hermes-native-history-source.js';
import type { CliProcessRunner } from '../agent-connector/cli-process-runner.js';
import { ProcessHermesCliRunner } from './hermes-cli.js';

export function createHermesHistoryIntegration(input: {
  readonly history: SourceEvidence['conversationHistory'];
  readonly userId: () => string;
  readonly source?: HermesHistorySource | undefined;
  readonly processes?: CliProcessRunner | undefined;
  readonly readerCancellationSettlementMs?: number | undefined;
  readonly registration: (agentRegistrationId: string) => {
    readonly agentType: string;
    readonly connectorInstallationId: string | null;
  } | null;
}) {
  return createNativeHistoryIntegration({
    ...input,
    agentType: HERMES_AGENT_TYPE,
    surfaceId: 'tui',
    readerId: HERMES_HISTORY_READER_ID,
    readerVersion: HERMES_HISTORY_READER_VERSION,
    reader: new HermesConversationHistoryReader(input.source ?? new HermesNativeHistorySource({ runner: new ProcessHermesCliRunner(input.processes) })),
  });
}
