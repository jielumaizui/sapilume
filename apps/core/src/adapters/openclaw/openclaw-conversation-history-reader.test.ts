import { describe, expect, it } from 'vitest';
import { openClawTurnsFromJsonl } from './openclaw-conversation-history-reader.js';

function line(value: unknown): string {
  return JSON.stringify(value);
}

describe('OpenClaw public JSONL history reader', () => {
  it('uses the version-bound bootstrap marker and parent lineage instead of time, text, or session ordering', () => {
    const raw = [
      line({ id: 'system', type: 'message', message: { role: 'system', content: 'ignore' } }),
      line({
        id: 'user-a',
        parentId: 'system',
        type: 'message',
        timestamp: 20,
        message: { role: 'user', content: 'same text' },
      }),
      line({
        id: 'assistant-a',
        parentId: 'user-a',
        type: 'message',
        timestamp: 10,
        message: { role: 'assistant', content: [{ type: 'text', text: 'native answer' }] },
      }),
      line({
        id: 'marker-a',
        parentId: 'assistant-a',
        type: 'custom',
        customType: 'openclaw:bootstrap-context:full',
        data: { runId: 'run-a', sessionId: 'transcript-a' },
      }),
      line({ id: 'user-b', type: 'message', message: { role: 'user', content: 'same text' } }),
      line({
        id: 'assistant-b',
        parentId: 'user-b',
        type: 'message',
        message: { role: 'assistant', content: 'unlinked' },
      }),
    ].join('\n');
    expect(openClawTurnsFromJsonl('agent:main:channel', 'transcript-a', raw)).toEqual([
      expect.objectContaining({ turnId: 'run-a:user', nativeTurnId: 'run-a', role: 'USER', text: 'same text' }),
      expect.objectContaining({
        turnId: 'run-a:assistant',
        nativeTurnId: 'run-a',
        role: 'ASSISTANT',
        text: 'native answer',
      }),
    ]);
  });

  it('fails closed when the marker session, assistant parent, or user lineage is not exact', () => {
    const raw = [
      line({ id: 'user', type: 'message', message: { role: 'user', content: 'private' } }),
      line({
        id: 'assistant',
        parentId: 'missing-user',
        type: 'message',
        message: { role: 'assistant', content: 'private response' },
      }),
      line({
        id: 'marker-one',
        parentId: 'assistant',
        type: 'custom',
        customType: 'openclaw:bootstrap-context:full',
        data: { runId: 'wrong-session', sessionId: 'other' },
      }),
      line({
        id: 'marker-two',
        parentId: 'missing-assistant',
        type: 'custom',
        customType: 'openclaw:bootstrap-context:full',
        data: { runId: 'missing-parent', sessionId: 'transcript-a' },
      }),
      line({
        id: 'marker-three',
        parentId: 'assistant',
        type: 'custom',
        customType: 'openclaw:bootstrap-context:full',
        data: { runId: 'no-lineage', sessionId: 'transcript-a' },
      }),
    ].join('\n');
    expect(openClawTurnsFromJsonl('agent:main:channel', 'transcript-a', raw)).toEqual([]);
  });
});
