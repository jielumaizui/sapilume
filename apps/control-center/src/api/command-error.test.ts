import { describe, expect, it } from 'vitest';
import { commandErrorText, commandWasDefinitelyRejected } from './command-error';
import { ApiCommandError, ApiCommandOutcomeUnknown, ApiRequestTimeout } from './transport';

describe('command error presentation', () => {
  it('keeps an unknown Core reason code visible to the user', () => {
    const error = new ApiCommandError('NEW_CORE_REASON', 409, undefined);

    expect(commandErrorText(error, 'zh')).toContain('NEW_CORE_REASON');
    expect(commandErrorText(error, 'en')).toContain('NEW_CORE_REASON');
    expect(commandErrorText(error, 'en')).toContain('was not committed');
  });

  it('explains a historical reader version conflict without suggesting a retry', () => {
    const error = new ApiCommandError('CONVERSATION_HISTORY_READER_DRIFT', 409, undefined);
    expect(commandErrorText(error, 'en')).toContain('old ranges cannot be safely discovered or imported yet');
    expect(commandErrorText(error, 'zh')).toContain('旧范围暂不能安全地继续发现或导入');
  });

  it('does not present a read or unclassified failure as a rejected command', () => {
    const message = commandErrorText(new TypeError('network'), 'en');

    expect(message).toContain('The request failed');
    expect(message).not.toMatch(/not (?:saved|committed)|outcome is unknown|receipt/iu);
  });

  it('presents an unconfirmed command outcome without inventing receipt recovery', () => {
    for (const error of [
      new ApiRequestTimeout('/api/v1/backup/create', true),
      new ApiCommandOutcomeUnknown('/api/v1/backup/create', new TypeError('socket disconnected')),
      new ApiCommandError('COMMAND_FAILED', 503, undefined),
    ]) {
      const message = commandErrorText(error, 'en');
      expect(message).toContain('command outcome is unknown');
      expect(message).not.toMatch(/not (?:saved|committed)|receipt|recover/iu);
    }
  });

  it('mentions receipt reconciliation only for a caller that owns it', () => {
    const error = new ApiRequestTimeout('/api/v1/cognition-commands', true);

    expect(commandErrorText(error, 'en')).not.toContain('idempotent receipt');
    expect(commandErrorText(error, 'en', { recovery: 'IDEMPOTENT_RECEIPT' })).toContain('idempotent receipt');
    expect(commandErrorText(error, 'en', { recovery: 'IDEMPOTENT_RECEIPT' })).toContain('outcome is unknown');
  });

  it('keeps a read timeout separate from every command outcome', () => {
    const message = commandErrorText(new ApiRequestTimeout('/api/v1/sources', false), 'en');

    expect(message).toContain('The read timed out');
    expect(message).not.toMatch(/command|receipt|saved|committed/iu);
  });

  it('separates explicit client rejection from unknown command transport states', () => {
    for (const status of [400, 401, 403, 404, 408, 409, 413, 422, 425, 429, 499]) {
      expect(commandWasDefinitelyRejected(new ApiCommandError('REJECTED', status, undefined))).toBe(true);
    }
    for (const status of [399, 500, 503]) {
      expect(commandWasDefinitelyRejected(new ApiCommandError('RETRYABLE', status, undefined))).toBe(false);
    }
    expect(commandWasDefinitelyRejected(new TypeError('network unavailable'))).toBe(false);
  });
});
