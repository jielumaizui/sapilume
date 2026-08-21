import { afterEach, describe, expect, it, vi } from 'vitest';
import { forgetCognitionCommand, rememberCognitionCommand, resumableCognitionCommand, type ResumableCognitionCommand } from './cognition-command-resume';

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
  ...overrides,
});

describe('durable Cognition command pointer', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('survives a component lifetime and only the matching receipt may remove it', () => {
    vi.stubGlobal('window', { localStorage: new MemoryStorage() });
    rememberCognitionCommand(command());

    expect(resumableCognitionCommand('cognition-1')).toEqual(command());
    forgetCognitionCommand('cognition-1', 'different-request');
    expect(resumableCognitionCommand('cognition-1')).toEqual(command());
    forgetCognitionCommand('cognition-1', 'idempotency-1');
    expect(resumableCognitionCommand('cognition-1')).toBeNull();
  });

  it('fails closed on malformed or cross-cognition storage records', () => {
    const storage = new MemoryStorage();
    storage.setItem(
      'sapilume.cognition-command-resume.v1',
      JSON.stringify({
        'cognition-1': command({ cognitionId: 'cognition-2' }),
        'cognition-2': { ...command({ cognitionId: 'cognition-2' }), action: 'RETRY' },
      }),
    );
    vi.stubGlobal('window', { localStorage: storage });

    expect(resumableCognitionCommand('cognition-1')).toBeNull();
    expect(resumableCognitionCommand('cognition-2')).toBeNull();
  });
});
