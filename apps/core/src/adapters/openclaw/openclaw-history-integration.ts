import { OPENCLAW_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { createNativeHistoryIntegration } from '../agent-connector/native-history-integration.js';
import {
  OPENCLAW_HISTORY_READER_ID,
  OPENCLAW_HISTORY_READER_VERSION,
  OpenClawConversationHistoryReader,
  type OpenClawHistorySource,
} from './openclaw-conversation-history-reader.js';
import { OpenClawNativeHistorySource } from './openclaw-native-history-source.js';

export function createOpenClawHistoryIntegration(input: {
  readonly history: SourceEvidence['conversationHistory'];
  readonly userId: () => string;
  readonly source?: OpenClawHistorySource | undefined;
  readonly registration: (agentRegistrationId: string) => {
    readonly agentType: string;
    readonly connectorInstallationId: string | null;
  } | null;
}) {
  return createNativeHistoryIntegration({
    ...input,
    agentType: OPENCLAW_AGENT_TYPE,
    surfaceId: 'im-gateway',
    readerId: OPENCLAW_HISTORY_READER_ID,
    readerVersion: OPENCLAW_HISTORY_READER_VERSION,
    reader: new OpenClawConversationHistoryReader(input.source ?? new OpenClawNativeHistorySource()),
  });
}
