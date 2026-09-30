import type {
  ConversationHistoryRangeView,
  ConversationHistoryStreamView,
  HistoryImportOperationStateView,
} from '@sapilume/core/control-center/conversation-history-contract';
import type { StringKey } from '../../i18n';

/** Pure conversation-history display and action decisions. */

export function historyFidelityLabelKey(fidelity: ConversationHistoryRangeView['fidelity']): StringKey {
  switch (fidelity) {
    case 'ORIGINAL_COMPLETE':
      return 'historyFidelityOriginalComplete';
    case 'ORIGINAL_PARTIAL':
      return 'historyFidelityOriginalPartial';
    case 'COMPRESSED':
      return 'historyFidelityCompressed';
    case 'UNAVAILABLE':
      return 'historyFidelityUnavailable';
  }
}

export function historyMissingReasonLabelKey(reason: string): StringKey | null {
  switch (reason) {
    case 'HERMES_EXPORT_OMITS_COMPACTED_MESSAGES':
      return 'historyHermesActiveOnly';
    case 'HERMES_EXPORT_TURN_ID_UNCORRELATED':
      return 'historyHermesTurnUncorrelated';
    case 'CLINE_MESSAGES_TERMINAL_AMBIGUOUS':
      return 'historyClineTerminalAmbiguous';
    case 'CLINE_MESSAGES_INTERMEDIATE_TEXT_UNAVAILABLE':
      return 'historyClineIntermediateTextUnavailable';
    default:
      return null;
  }
}

export function historyImportStateLabelKey(importState: ConversationHistoryRangeView['importState']): StringKey {
  switch (importState) {
    case 'PENDING':
      return 'historyImportPending';
    case 'AWAITING_CONFIRMATION':
      return 'historyImportAwaiting';
    case 'IMPORTED':
      return 'historyImportImported';
    case 'SKIPPED_UNAVAILABLE':
      return 'historyImportSkipped';
  }
}

export function historyStreamStateLabelKey(state: ConversationHistoryStreamView['state']): StringKey {
  switch (state) {
    case 'ACTIVE':
      return 'historyStreamStateActive';
    case 'COMPLETED':
      return 'historyStreamStateCompleted';
  }
}

export function historyOperationStateLabelKey(state: HistoryImportOperationStateView): StringKey {
  switch (state) {
    case 'PENDING':
    case 'RUNNING':
      return 'historyOperationRunning';
    case 'COMPLETED':
      return 'historyOperationCompleted';
    case 'REVOKED':
      return 'historyOperationRevoked';
    case 'FAILED':
      return 'historyOperationFailed';
  }
}

/** A polled import receipt is FINAL only when the watched operation is terminal. */
export function historyOperationIsTerminal(state: HistoryImportOperationStateView): boolean {
  return state !== 'PENDING' && state !== 'RUNNING';
}

/** ORIGINAL_* ranges import directly; COMPRESSED goes through preview, UNAVAILABLE never imports. */
export function rangeIsDirectlyImportable(range: Pick<ConversationHistoryRangeView, 'fidelity' | 'importState' | 'importOperationId'>): boolean {
  return (
    range.importState === 'PENDING' && range.importOperationId === null && (range.fidelity === 'ORIGINAL_COMPLETE' || range.fidelity === 'ORIGINAL_PARTIAL')
  );
}

/** The COMPRESSED gate opens the preview dialog; every other state has no confirmation action. */
export function rangeNeedsConfirmation(range: Pick<ConversationHistoryRangeView, 'fidelity' | 'importState'>): boolean {
  return range.fidelity === 'COMPRESSED' && range.importState === 'AWAITING_CONFIRMATION';
}
