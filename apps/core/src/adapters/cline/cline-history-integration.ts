import { CLINE_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { createNativeHistoryIntegration } from '../agent-connector/native-history-integration.js';
import {
  CLINE_HISTORY_READER_ID,
  CLINE_HISTORY_READER_VERSION,
  ClineConversationHistoryReader,
  type ClineHistorySource,
} from './cline-conversation-history-reader.js';
import { ClineNativeHistorySource } from './cline-native-history-source.js';

export function createClineHistoryIntegration(input: {
  readonly history: SourceEvidence['conversationHistory'];
  readonly userId: () => string;
  readonly source?: ClineHistorySource | undefined;
  readonly registration: (agentRegistrationId: string) => {
    readonly agentType: string;
    readonly connectorInstallationId: string | null;
  } | null;
}) {
  return createNativeHistoryIntegration({
    ...input,
    agentType: CLINE_AGENT_TYPE,
    surfaceId: 'tui',
    readerId: CLINE_HISTORY_READER_ID,
    readerVersion: CLINE_HISTORY_READER_VERSION,
    reader: new ClineConversationHistoryReader(input.source ?? new ClineNativeHistorySource()),
  });
}
