import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import type { CoreStack } from '../composition/core-stack.js';
import { exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import type { ConversationHistoryEvent, ConversationHistoryRangeFidelity } from '../modules/source-evidence/source-conversation-history-contract.js';
import { rangeReport, SyntheticHistoryReader } from './conversation-history-fixture.js';

/** Uses the real Source history reader, admitted content cut, import operation and inbox drainer. */
export async function importNativeHistoryFixture(input: {
  stack: CoreStack;
  reader: SyntheticHistoryReader;
  agentRegistrationId: string;
  connectorInstallationId: string;
  nativeSessionId: string;
  events: readonly ConversationHistoryEvent[];
  fidelity?: Exclude<ConversationHistoryRangeFidelity, 'UNAVAILABLE'>;
}) {
  const { stack, reader, events } = input;
  const userId = stack.userControl.getState().userId;
  stack.dataLifecycle.grantUse({ useKind: 'CONVERSATION_HISTORY_READ', userId, scope: exactDataUseScope({ agent: input.agentRegistrationId }) });
  const history = stack.sourceEvidence.conversationHistory;
  const stream = history.registerHistoryStream({
    userId,
    agentRegistrationId: input.agentRegistrationId,
    connectorInstallationId: input.connectorInstallationId,
    nativeSessionId: input.nativeSessionId,
    surfaceId: 'synthetic-history',
    readerId: reader.readerId,
    readerVersion: reader.readerVersion,
  });
  const rangeKey = randomUUID(),
    fidelity = input.fidelity ?? 'ORIGINAL_COMPLETE';
  reader.setEvents(rangeKey, events);
  reader.pushPage({ ranges: [rangeReport(rangeKey, fidelity, events.length)], nextCursor: null, complete: true });
  await history.discoverHistoryRanges({ historyStreamId: stream.historyStreamId, restart: true });
  const range = history.listHistoryRanges(stream.historyStreamId).find((item) => item.nativeRangeKey === rangeKey)!;
  const operation =
    fidelity === 'COMPRESSED'
      ? history.confirmHistoryImportPreview({
          userId,
          previewId: history.createHistoryImportPreview({ userId, historyStreamId: stream.historyStreamId, requestId: randomUUID() }).previewId,
        })
      : history.requestHistoryImport({ userId, historyStreamId: stream.historyStreamId, historyRangeIds: [range.historyRangeId] });
  const claim = history.claimDue(Date.now() + 100, 20).find((item) => item.workId === operation.operationId);
  expect(claim).toBeDefined();
  await history.executeClaim(claim!, new AbortController().signal);
  expect(history.listHistoryRanges(stream.historyStreamId).find((item) => item.historyRangeId === range.historyRangeId)).toMatchObject({
    importState: 'IMPORTED',
    importedEventCount: events.length,
    fidelity,
  });
  return range.historyRangeId;
}
