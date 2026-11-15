import { describe, expect, it } from 'vitest';
import { commandErrorText, commandWasDefinitelyRejected } from './command-error';
import { ApiCommandError, ApiCommandOutcomeUnknown, ApiRequestTimeout } from './transport';

describe('command error presentation', () => {
  it.each(['zh', 'en'] as const)('distinguishes recorded and unrecorded credential cleanup in %s', (locale) => {
    const ref = 'tavily-a875e79a-0bd9-48dd-8428-556d6ce27167-2cf754e3-2949-4b28-ae3e-2793bfd806af';
    const error = (cleanupRecord: string) =>
      new ApiCommandError('EXTERNAL_SEARCH_PROFILE_SAVE_CLEANUP_FAILED', 500, {
        profileSaved: false,
        cleanup: [{ credentialRef: ref, cleanupRecord }],
      });
    const recorded = commandErrorText(error('RECORDED'), locale);
    const unrecorded = commandErrorText(error('NOT_RECORDED'), locale);
    expect(recorded).toContain(locale === 'zh' ? '清理记录已保存' : 'cleanup records were saved');
    expect(unrecorded).toContain(locale === 'zh' ? '未能保存其清理记录' : 'without saved cleanup records');
    expect(unrecorded).toContain(ref);
    for (const text of [recorded, unrecorded]) {
      expect(text).toContain(locale === 'zh' ? '搜索配置未保存' : 'profile was not saved');
      expect(text).not.toMatch(/outcome is unknown|will retry|已完成/u);
    }
  });

  it.each([
    undefined,
    { profileSaved: true, cleanup: [] },
    { profileSaved: false, cleanup: [] },
    { profileSaved: false, cleanup: [{ credentialRef: 'arbitrary secret', cleanupRecord: 'RECORDED' }] },
    { profileSaved: false, cleanup: [{ credentialRef: 'tavily-' + 'a'.repeat(73), cleanupRecord: 'UNKNOWN' }] },
    { profileSaved: false, cleanup: Array.from({ length: 4 }, () => ({ credentialRef: 'tavily-' + 'a'.repeat(73), cleanupRecord: 'RECORDED' })) },
  ])('does not assert a save outcome from malformed cleanup details %j', (details) => {
    const message = commandErrorText(new ApiCommandError('EXTERNAL_SEARCH_PROFILE_SAVE_CLEANUP_FAILED', 500, details), 'en');
    expect(message).toContain('command outcome is unknown');
    expect(message).not.toContain('arbitrary secret');
  });

  it('keeps an unknown Core reason code visible to the user', () => {
    const error = new ApiCommandError('NEW_CORE_REASON', 409, undefined);

    expect(commandErrorText(error, 'zh')).toContain('NEW_CORE_REASON');
    expect(commandErrorText(error, 'en')).toContain('NEW_CORE_REASON');
    expect(commandErrorText(error, 'en')).toContain('was not committed');
  });

  it('explains a historical reader version conflict without suggesting a retry', () => {
    const error = new ApiCommandError('CONVERSATION_HISTORY_READER_DRIFT', 409, undefined);
    expect(commandErrorText(error, 'en')).toContain('old ranges cannot be safely discovered or imported yet');
    expect(commandErrorText(error, 'zh')).toContain('旧范围暂不能安全地发现或导入');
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
