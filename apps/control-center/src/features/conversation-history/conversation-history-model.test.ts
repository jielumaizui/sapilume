import { describe, expect, it } from 'vitest';
import {
  historyFidelityLabelKey,
  historyImportStateLabelKey,
  historyMissingReasonLabelKey,
  historyOperationIsTerminal,
  historyOperationStateLabelKey,
  historyStreamStateLabelKey,
  rangeIsDirectlyImportable,
  rangeNeedsConfirmation,
} from './conversation-history-model';

describe('conversation history model', () => {
  it('maps every fidelity, import state, stream state and operation state to a label key', () => {
    expect(historyFidelityLabelKey('ORIGINAL_COMPLETE')).toBe('historyFidelityOriginalComplete');
    expect(historyFidelityLabelKey('ORIGINAL_PARTIAL')).toBe('historyFidelityOriginalPartial');
    expect(historyFidelityLabelKey('COMPRESSED')).toBe('historyFidelityCompressed');
    expect(historyFidelityLabelKey('UNAVAILABLE')).toBe('historyFidelityUnavailable');
    expect(historyImportStateLabelKey('PENDING')).toBe('historyImportPending');
    expect(historyImportStateLabelKey('AWAITING_CONFIRMATION')).toBe('historyImportAwaiting');
    expect(historyImportStateLabelKey('IMPORTED')).toBe('historyImportImported');
    expect(historyImportStateLabelKey('SKIPPED_UNAVAILABLE')).toBe('historyImportSkipped');
    expect(historyStreamStateLabelKey('ACTIVE')).toBe('historyStreamStateActive');
    expect(historyStreamStateLabelKey('COMPLETED')).toBe('historyStreamStateCompleted');
    expect(historyOperationStateLabelKey('PENDING')).toBe('historyOperationRunning');
    expect(historyOperationStateLabelKey('RUNNING')).toBe('historyOperationRunning');
    expect(historyOperationStateLabelKey('COMPLETED')).toBe('historyOperationCompleted');
    expect(historyOperationStateLabelKey('REVOKED')).toBe('historyOperationRevoked');
    expect(historyOperationStateLabelKey('FAILED')).toBe('historyOperationFailed');
    expect(historyMissingReasonLabelKey('HERMES_EXPORT_OMITS_COMPACTED_MESSAGES')).toBe('historyHermesActiveOnly');
    expect(historyMissingReasonLabelKey('HERMES_EXPORT_TURN_ID_UNCORRELATED')).toBe('historyHermesTurnUncorrelated');
    expect(historyMissingReasonLabelKey('CLINE_MESSAGES_TERMINAL_AMBIGUOUS')).toBe('historyClineTerminalAmbiguous');
    expect(historyMissingReasonLabelKey('CLINE_MESSAGES_INTERMEDIATE_TEXT_UNAVAILABLE')).toBe('historyClineIntermediateTextUnavailable');
    expect(historyMissingReasonLabelKey('OTHER_NATIVE_REASON')).toBeNull();
  });

  it('gates the import actions on fidelity and import state', () => {
    const base = { importOperationId: null };
    expect(
      rangeIsDirectlyImportable({
        ...base,
        fidelity: 'ORIGINAL_COMPLETE',
        importState: 'PENDING',
      }),
    ).toBe(true);
    expect(
      rangeIsDirectlyImportable({
        ...base,
        fidelity: 'ORIGINAL_PARTIAL',
        importState: 'PENDING',
      }),
    ).toBe(true);
    expect(
      rangeIsDirectlyImportable({
        ...base,
        fidelity: 'COMPRESSED',
        importState: 'PENDING',
      }),
    ).toBe(false);
    expect(
      rangeIsDirectlyImportable({
        fidelity: 'ORIGINAL_COMPLETE',
        importState: 'PENDING',
        importOperationId: 'op-1',
      }),
    ).toBe(false);
    expect(
      rangeIsDirectlyImportable({
        ...base,
        fidelity: 'UNAVAILABLE',
        importState: 'SKIPPED_UNAVAILABLE',
      }),
    ).toBe(false);
    expect(rangeNeedsConfirmation({ fidelity: 'COMPRESSED', importState: 'AWAITING_CONFIRMATION' })).toBe(true);
    expect(rangeNeedsConfirmation({ fidelity: 'COMPRESSED', importState: 'IMPORTED' })).toBe(false);
    expect(rangeNeedsConfirmation({ fidelity: 'ORIGINAL_COMPLETE', importState: 'PENDING' })).toBe(false);
  });

  it('observes only terminal operation states as final', () => {
    expect(historyOperationIsTerminal('PENDING')).toBe(false);
    expect(historyOperationIsTerminal('RUNNING')).toBe(false);
    expect(historyOperationIsTerminal('COMPLETED')).toBe(true);
    expect(historyOperationIsTerminal('REVOKED')).toBe(true);
    expect(historyOperationIsTerminal('FAILED')).toBe(true);
  });
});
