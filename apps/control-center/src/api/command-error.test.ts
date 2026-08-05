import { describe, expect, it } from 'vitest';
import { ApiCommandError } from './control-center-client';
import { commandErrorText } from './command-error';

describe('command error presentation', () => {
  it('keeps an unknown Core reason code visible to the user', () => {
    const error = new ApiCommandError('NEW_CORE_REASON', 409, undefined);

    expect(commandErrorText(error, 'zh')).toContain('NEW_CORE_REASON');
    expect(commandErrorText(error, 'en')).toContain('NEW_CORE_REASON');
  });

  it('uses the stable generic message for non-command failures', () => {
    expect(commandErrorText(new TypeError('network'), 'en')).toContain('The change was not saved');
  });
});
