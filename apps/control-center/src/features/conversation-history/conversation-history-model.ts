import type {
  ConversationHistoryRangeView,
  ConversationHistoryStreamView,
  HistoryImportOperationStateView,
} from '@sapilume/core/control-center/conversation-history-contract';
import type { StringKey } from '../../i18n';

/** Pure ConversationHistorySection decisions, extracted for direct unit tests. */

/** The native conversation identity a history block binds to one Source detail. */
export interface ConversationIdentity {
  readonly agentRegistrationId: string;
  readonly connectorInstallationId: string;
  readonly nativeSessionId: string;
}

/** A stream belongs to this Source's history block on the three shared identity axes. */
export function streamMatchesConversation(
  stream: Pick<
    ConversationHistoryStreamView,
    'agentRegistrationId' | 'connectorInstallationId' | 'nativeSessionId'
  >,
  conversation: ConversationIdentity,
): boolean {
  return stream.agentRegistrationId === conversation.agentRegistrationId &&
    stream.connectorInstallationId === conversation.connectorInstallationId &&
    stream.nativeSessionId === conversation.nativeSessionId;
}

export function historyFidelityLabelKey(
  fidelity: ConversationHistoryRangeView['fidelity'],
): StringKey {
  switch (fidelity) {
    case 'ORIGINAL_COMPLETE': return 'historyFidelityOriginalComplete';
    case 'ORIGINAL_PARTIAL': return 'historyFidelityOriginalPartial';
    case 'COMPRESSED': return 'historyFidelityCompressed';
    case 'UNAVAILABLE': return 'historyFidelityUnavailable';
  }
}

export function historyImportStateLabelKey(
  importState: ConversationHistoryRangeView['importState'],
): StringKey {
  switch (importState) {
    case 'PENDING': return 'historyImportPending';
    case 'AWAITING_CONFIRMATION': return 'historyImportAwaiting';
    case 'IMPORTED': return 'historyImportImported';
    case 'SKIPPED_UNAVAILABLE': return 'historyImportSkipped';
  }
}

export function historyStreamStateLabelKey(
  state: ConversationHistoryStreamView['state'],
): StringKey {
  switch (state) {
    case 'ACTIVE': return 'historyStreamStateActive';
    case 'COMPLETED': return 'historyStreamStateCompleted';
  }
}

export function historyOperationStateLabelKey(
  state: HistoryImportOperationStateView,
): StringKey {
  switch (state) {
    case 'PENDING':
    case 'RUNNING': return 'historyOperationRunning';
    case 'COMPLETED': return 'historyOperationCompleted';
    case 'REVOKED': return 'historyOperationRevoked';
    case 'FAILED': return 'historyOperationFailed';
  }
}

/** A polled import receipt is FINAL only when the watched operation is terminal. */
export function historyOperationIsTerminal(state: HistoryImportOperationStateView): boolean {
  return state !== 'PENDING' && state !== 'RUNNING';
}

/** ORIGINAL_* ranges import directly; COMPRESSED goes through preview, UNAVAILABLE never imports. */
export function rangeIsDirectlyImportable(
  range: Pick<ConversationHistoryRangeView, 'fidelity' | 'importState' | 'importOperationId'>,
): boolean {
  return range.importState === 'PENDING' && range.importOperationId === null &&
    (range.fidelity === 'ORIGINAL_COMPLETE' || range.fidelity === 'ORIGINAL_PARTIAL');
}

/** The COMPRESSED gate opens the preview dialog; every other state has no confirmation action. */
export function rangeNeedsConfirmation(
  range: Pick<ConversationHistoryRangeView, 'fidelity' | 'importState'>,
): boolean {
  return range.fidelity === 'COMPRESSED' && range.importState === 'AWAITING_CONFIRMATION';
}
