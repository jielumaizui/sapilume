import { describe, expect, it, vi } from 'vitest';
import { openClawTurnsFromJsonl } from './openclaw-conversation-history-reader.js';

function line(value: unknown): string {
  return JSON.stringify(value);
}

function liveControl(): { readonly signal: AbortSignal; readonly deadlineAtMs: number } {
  return { signal: new AbortController().signal, deadlineAtMs: Number.MAX_SAFE_INTEGER };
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
      line({
        id: 'marker-duplicate',
        parentId: 'assistant-a',
        type: 'custom',
        customType: 'openclaw:bootstrap-context:full',
        data: { runId: 'run-a', sessionId: 'transcript-a' },
      }),
      line({ id: 'cycle-a', parentId: 'cycle-b', type: 'event' }),
      line({ id: 'cycle-b', parentId: 'cycle-a', type: 'event' }),
      line({ id: 'cycle-assistant', parentId: 'cycle-a', type: 'message', message: { role: 'assistant', content: 'private cycle' } }),
      line({
        id: 'marker-cycle',
        parentId: 'cycle-assistant',
        type: 'custom',
        customType: 'openclaw:bootstrap-context:full',
        data: { runId: 'run-cycle', sessionId: 'transcript-a' },
      }),
    ].join('\n');
    expect(openClawTurnsFromJsonl('agent:main:channel', 'transcript-a', raw, liveControl())).toEqual([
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
    expect(openClawTurnsFromJsonl('agent:main:channel', 'transcript-a', raw, liveControl())).toEqual([]);
  });

  it('memoizes a near-limit shared parent chain and preserves marker order', { timeout: 10_000 }, () => {
    const records: unknown[] = [{ id: 'user', type: 'message', message: { role: 'user', content: 'shared user' } }];
    let parentId = 'user';
    for (let ordinal = 0; ordinal < 39_810; ordinal += 1) {
      const id = `chain-${ordinal}`;
      records.push({ id, parentId, type: 'event' });
      parentId = id;
    }
    for (let ordinal = 0; ordinal < 90; ordinal += 1) {
      const assistantId = `assistant-${ordinal}`;
      records.push({
        id: assistantId,
        parentId,
        type: 'message',
        message: { role: 'assistant', content: 'shared assistant' },
      });
      records.push({
        id: `marker-${ordinal}`,
        parentId: assistantId,
        type: 'custom',
        customType: 'openclaw:bootstrap-context:full',
        data: { runId: `run-${ordinal}`, sessionId: 'transcript-a' },
      });
    }

    const turns = openClawTurnsFromJsonl('agent:main:channel', 'transcript-a', records.map(line).join('\n'), liveControl());

    expect(records).toHaveLength(39_991);
    expect(turns).toHaveLength(180);
    expect(turns[0]).toMatchObject({ turnId: 'run-0:user', text: 'shared user' });
    expect(turns.at(-1)).toMatchObject({ turnId: 'run-89:assistant', text: 'shared assistant' });
  });

  it('checks cancellation during bounded record batches', () => {
    const controller = new AbortController();
    let clockReads = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => {
      clockReads += 1;
      if (clockReads === 1) controller.abort();
      return 0;
    });
    const raw = Array.from({ length: 300 }, (_value, ordinal) => line({ id: `record-${ordinal}`, type: 'event' })).join('\n');
    try {
      expect(() => openClawTurnsFromJsonl('agent:main:channel', 'transcript-a', raw, { signal: controller.signal, deadlineAtMs: 1 })).toThrow(
        'OPENCLAW_HISTORY_CANCELLED',
      );
    } finally {
      clock.mockRestore();
    }
  });

  it('checks the deadline at an unresolved parent-chain step', () => {
    const controller = new AbortController();
    let clockReads = 0;
    let expireAfterReturn = false;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => {
      clockReads += 1;
      if (clockReads === 3) {
        expireAfterReturn = true;
        return 0;
      }
      return expireAfterReturn ? 2 : 0;
    });
    const raw = [
      line({ id: 'user', type: 'message', message: { role: 'user', content: 'user' } }),
      line({ id: 'assistant', parentId: 'user', type: 'message', message: { role: 'assistant', content: 'assistant' } }),
      line({
        id: 'marker',
        parentId: 'assistant',
        type: 'custom',
        customType: 'openclaw:bootstrap-context:full',
        data: { runId: 'run', sessionId: 'transcript-a' },
      }),
    ].join('\n');
    try {
      expect(() => openClawTurnsFromJsonl('agent:main:channel', 'transcript-a', raw, { signal: controller.signal, deadlineAtMs: 1 })).toThrow(
        'OPENCLAW_HISTORY_DEADLINE',
      );
    } finally {
      clock.mockRestore();
    }
  });
});
