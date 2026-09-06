import { afterEach, describe, expect, it, vi } from 'vitest';
import { cognitionCommandResume, forgetCognitionCommand, type ResumableCognitionCommand, rememberCognitionCommand } from './cognition-command-resume';

class MemoryStorage {
  private readonly values = new Map<string, string>();
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
  removeItem(key: string): void {
    this.values.delete(key);
  }
}

const command = (overrides: Partial<ResumableCognitionCommand> = {}): ResumableCognitionCommand => ({
  action: 'CORRECT',
  commandText: 'Use the corrected statement.',
  cognitionId: 'cognition-1',
  expectedRevisionId: 'revision-1',
  idempotencyKey: 'idempotency-1',
  sessionId: 'session-1',
  ...overrides,
});

describe('durable Cognition command pointer', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('survives a component lifetime and only the matching receipt may remove it', () => {
    vi.stubGlobal('window', { localStorage: new MemoryStorage() });
    rememberCognitionCommand(command());

    expect(cognitionCommandResume('cognition-1', 'session-1')).toEqual({ kind: 'RESUME', command: command() });
    forgetCognitionCommand('cognition-1', 'different-request');
    expect(cognitionCommandResume('cognition-1', 'session-1')).toEqual({ kind: 'RESUME', command: command() });
    forgetCognitionCommand('cognition-1', 'idempotency-1');
    expect(cognitionCommandResume('cognition-1', 'session-1')).toBeNull();
  });

  it('requires explicit reconfirmation after the browser session generation changes', () => {
    vi.stubGlobal('window', { localStorage: new MemoryStorage() });
    rememberCognitionCommand(command());

    expect(cognitionCommandResume('cognition-1', 'restored-session')).toEqual({ kind: 'RECONFIRM', command: command() });
    expect(cognitionCommandResume('cognition-1', 'session-1')).toEqual({ kind: 'RESUME', command: command() });
  });

  it('fails closed on malformed or cross-cognition storage records', () => {
    const storage = new MemoryStorage();
    storage.setItem(
      'sapilume.cognition-command-resume.v1',
      JSON.stringify({
        'cognition-1': command({ cognitionId: 'cognition-2' }),
        'cognition-2': { ...command({ cognitionId: 'cognition-2' }), action: 'RETRY' },
        'cognition-3': {
          action: 'CORRECT',
          commandText: 'legacy unbound command',
          cognitionId: 'cognition-3',
          expectedRevisionId: 'revision-3',
          idempotencyKey: 'idempotency-3',
        },
      }),
    );
    vi.stubGlobal('window', { localStorage: storage });

    expect(cognitionCommandResume('cognition-1', 'session-1')).toBeNull();
    expect(cognitionCommandResume('cognition-2', 'session-1')).toBeNull();
    expect(cognitionCommandResume('cognition-3', 'session-1')).toBeNull();
  });
});
