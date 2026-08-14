import { describe, expect, it } from 'vitest';
import {
  historyFidelityLabelKey,
  historyImportStateLabelKey,
  historyOperationIsTerminal,
  historyOperationStateLabelKey,
  historyStreamStateLabelKey,
  rangeIsDirectlyImportable,
  rangeNeedsConfirmation,
  streamMatchesConversation,
} from './conversation-history-model';

const conversation = {
  agentRegistrationId: 'agent-1',
  connectorInstallationId: 'installation-1',
  nativeSessionId: 'session-1',
};

describe('conversation history model', () => {
  it('matches streams on the three shared conversation identity axes only', () => {
    expect(streamMatchesConversation(conversation, conversation)).toBe(true);
    expect(streamMatchesConversation(
      { ...conversation, nativeSessionId: 'session-2' },
      conversation,
    )).toBe(false);
    expect(streamMatchesConversation(
      { ...conversation, agentRegistrationId: 'agent-2' },
      conversation,
    )).toBe(false);
    expect(streamMatchesConversation(
      { ...conversation, connectorInstallationId: 'installation-2' },
      conversation,
    )).toBe(false);
  });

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
  });

  it('gates the import actions on fidelity and import state', () => {
    const base = { importOperationId: null };
    expect(rangeIsDirectlyImportable({
      ...base,
      fidelity: 'ORIGINAL_COMPLETE',
      importState: 'PENDING',
    })).toBe(true);
    expect(rangeIsDirectlyImportable({
      ...base,
      fidelity: 'ORIGINAL_PARTIAL',
      importState: 'PENDING',
    })).toBe(true);
    expect(rangeIsDirectlyImportable({
      ...base,
      fidelity: 'COMPRESSED',
      importState: 'PENDING',
    })).toBe(false);
    expect(rangeIsDirectlyImportable({
      fidelity: 'ORIGINAL_COMPLETE',
      importState: 'PENDING',
      importOperationId: 'op-1',
    })).toBe(false);
    expect(rangeIsDirectlyImportable({
      ...base,
      fidelity: 'UNAVAILABLE',
      importState: 'SKIPPED_UNAVAILABLE',
    })).toBe(false);
    expect(rangeNeedsConfirmation({ fidelity: 'COMPRESSED', importState: 'AWAITING_CONFIRMATION' }))
      .toBe(true);
    expect(rangeNeedsConfirmation({ fidelity: 'COMPRESSED', importState: 'IMPORTED' })).toBe(false);
    expect(rangeNeedsConfirmation({ fidelity: 'ORIGINAL_COMPLETE', importState: 'PENDING' }))
      .toBe(false);
  });

  it('observes only terminal operation states as final', () => {
    expect(historyOperationIsTerminal('PENDING')).toBe(false);
    expect(historyOperationIsTerminal('RUNNING')).toBe(false);
    expect(historyOperationIsTerminal('COMPLETED')).toBe(true);
    expect(historyOperationIsTerminal('REVOKED')).toBe(true);
    expect(historyOperationIsTerminal('FAILED')).toBe(true);
  });
});
