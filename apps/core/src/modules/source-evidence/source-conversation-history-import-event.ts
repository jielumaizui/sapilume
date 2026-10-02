import type { SourceConnectorCapture } from './source-connector-capture.js';
import {
  type ConversationHistoryEvent,
  ConversationHistoryImportDeferred,
  type ConversationHistoryPorts,
  type ConversationHistoryStreamRecord,
  type HistoryImportOperationRecord,
} from './source-conversation-history-contract.js';
import { SourceEvidenceEventConflict, SourceEvidenceStateCorrupt, sourceDigest } from './source-evidence-values.js';

/**
 * Accepts one already-authorized history event through the canonical live
 * ConnectorTurn/inbox owner. This leaf owns no durable state or policy; the
 * conversation-history owner freezes authorization and invokes it in order.
 */
export function importConversationHistoryEvent(input: {
  readonly capture: SourceConnectorCapture;
  readonly ports: ConversationHistoryPorts;
  readonly stream: ConversationHistoryStreamRecord;
  readonly operation: HistoryImportOperationRecord;
  readonly historyRangeId: string;
  readonly permissionGeneration: number;
  readonly event: ConversationHistoryEvent;
}): 'imported' | 'skipped-deleted' {
  const { capture, ports, stream, operation, permissionGeneration, event } = input;
  const identity = {
    agentRegistrationId: stream.agentRegistrationId,
    connectorInstallationId: stream.connectorInstallationId,
    nativeSessionId: stream.nativeSessionId,
    nativeTurnId: event.nativeTurnId,
    eventKind: event.eventKind,
  };
  const payloadSha256 = `sha256:${sourceDigest(Buffer.from(event.payload, 'utf8'))}`;
  const existing = capture.findEvent(identity);
  if (existing !== null && existing.payloadSha256 !== payloadSha256) {
    throw new SourceEvidenceEventConflict();
  }
  if (existing?.sourceRevisionId != null) return 'imported';
  const inboxId =
    existing?.inboxId ??
    capture.accept(
      {
        ...identity,
        origin: 'HISTORY_BACKFILL',
        historyRangeId: input.historyRangeId,
        bridgeRequestId: `history-import:${operation.operationId}`,
        agentSessionGeneration: 1,
        permissionGeneration,
        deletionGenerationObserved: 0,
        stopCycle: event.eventKind === 'ASSISTANT_STOP_OBSERVED' ? (event.stopCycle ?? 1) : null,
        stopHookActive: event.eventKind === 'ASSISTANT_STOP_OBSERVED' ? false : null,
        payloadSha256,
        payload: event.payload,
        cwdHint: null,
        occurredAtMs: event.occurredAtMs,
        capturedAtMs: Date.now(),
      },
      ports.inboxLimits,
    ).inboxId;
  if (inboxId === null) throw new SourceEvidenceStateCorrupt();
  const claim = capture.claim(inboxId, ports.claimLeaseMs);
  if (claim === null) throw new ConversationHistoryImportDeferred();
  const outcome = ports.drain({ inboxId, claimToken: claim.claimToken });
  if (outcome === 'failed-corrupt') throw new SourceEvidenceStateCorrupt();
  return outcome === 'committed' ? 'imported' : 'skipped-deleted';
}
