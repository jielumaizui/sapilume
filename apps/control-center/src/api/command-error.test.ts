import { describe, expect, it } from 'vitest';
import { ApiCommandError } from './transport';
import { commandErrorText, commandWasDefinitelyRejected } from './command-error';

describe('command error presentation', () => {
  it('keeps an unknown Core reason code visible to the user', () => {
    const error = new ApiCommandError('NEW_CORE_REASON', 409, undefined);

    expect(commandErrorText(error, 'zh')).toContain('NEW_CORE_REASON');
    expect(commandErrorText(error, 'en')).toContain('NEW_CORE_REASON');
  });

  it('uses the stable generic message for non-command failures', () => {
    expect(commandErrorText(new TypeError('network'), 'en')).toContain('The change was not saved');
  });

  it('separates terminal rejection from recoverable command transport states', () => {
    for (const status of [400, 409, 413, 422]) {
      expect(commandWasDefinitelyRejected(new ApiCommandError('REJECTED', status, undefined))).toBe(true);
    }
    for (const status of [401, 403, 404, 408, 425, 429, 500, 503]) {
      expect(commandWasDefinitelyRejected(new ApiCommandError('RETRYABLE', status, undefined))).toBe(false);
    }
    expect(commandWasDefinitelyRejected(new TypeError('network unavailable'))).toBe(false);
  });
});
