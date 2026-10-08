import { describe, expect, it, vi } from 'vitest';
import { openClawTurnsFromJsonl } from './openclaw-conversation-history-reader.js';

function line(value: unknown): string {
  return JSON.stringify({ parentId: null, timestamp: '2026-07-01T00:00:00.000Z', ...(value as object) });
}

function liveControl(): { readonly signal: AbortSignal; readonly deadlineAtMs: number } {
  return { signal: new AbortController().signal, deadlineAtMs: Number.MAX_SAFE_INTEGER };
}

describe('OpenClaw public SDK transcript history reader', () => {
  it.each([
    {},
    { type: 'session', version: 2, id: 'transcript-a', timestamp: '2026-07-01T00:00:00.000Z', cwd: 'D:/isolated' },
    { type: 'session', version: 5, id: 'transcript-a', timestamp: '2026-07-01T00:00:00.000Z', cwd: 'D:/isolated' },
    { type: 'session', version: 4, id: 'other-session', timestamp: '2026-07-01T00:00:00.000Z', cwd: 'D:/isolated' },
    { type: 'session', version: 4, id: 'transcript-a', timestamp: 10, cwd: 'D:/isolated' },
  ])('rejects a header outside the indexed version 3/4 session: %j', (header) => {
    expect(() => openClawTurnsFromJsonl('transcript-a', JSON.stringify(header), liveControl())).toThrow('OPENCLAW_JSONL_INVALID');
  });

  it('retains upgrade access to version 3 history', () => {
    const raw = JSON.stringify({ type: 'session', version: 3, id: 'transcript-a', timestamp: '2026-07-01T00:00:00.000Z', cwd: 'D:/isolated' });
    expect(openClawTurnsFromJsonl('transcript-a', raw, liveControl())).toEqual([]);
  });

  it.each([
    { timestamp: 10 },
    { timestamp: 'not-a-date' },
    { timestamp: '2026-02-30T00:00:00.000Z' },
    { timestamp: undefined },
    { parentId: undefined },
    { type: 'session' },
  ])('rejects malformed public graph entry fields: %j', (fields) => {
    const raw = [
      JSON.stringify({ type: 'session', version: 4, id: 'transcript-a', timestamp: '2026-09-04T00:00:00.000Z', cwd: 'D:/isolated' }),
      line({ id: 'user', type: 'message', message: { role: 'user', content: 'untrusted' }, ...fields }),
    ].join('\n');
    expect(() => openClawTurnsFromJsonl('transcript-a', raw, liveControl())).toThrow('OPENCLAW_JSONL_INVALID');
  });

  it('uses the version-bound bootstrap marker and parent lineage instead of time, text, or session ordering', () => {
    const raw = [
      JSON.stringify({ type: 'session', version: 4, id: 'transcript-a', timestamp: '2026-09-04T00:00:00.000Z', cwd: 'D:/isolated' }),
      line({ id: 'system', type: 'message', message: { role: 'system', content: 'ignore' } }),
      line({
        id: 'user-a',
        parentId: 'system',
        type: 'message',
        timestamp: '1970-01-01T00:00:00.020Z',
        message: { role: 'user', content: 'same text' },
      }),
      line({
        id: 'assistant-a',
        parentId: 'user-a',
        type: 'message',
        timestamp: '1970-01-01T00:00:00.010Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'native answer' }] },
      }),
      line({
        id: 'marker-a',
        parentId: 'assistant-a',
        type: 'custom',
        customType: 'openclaw:bootstrap-context:full',
        data: { runId: 'run-a', sessionId: 'transcript-a' },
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
    ].join('\n');
    expect(openClawTurnsFromJsonl('transcript-a', raw, liveControl())).toEqual([
      expect.objectContaining({ turnId: 'run-a:user', nativeTurnId: 'run-a', role: 'USER', text: 'same text', occurredAtMs: 20 }),
      expect.objectContaining({
        turnId: 'run-a:assistant',
        nativeTurnId: 'run-a',
        role: 'ASSISTANT',
        text: 'native answer',
        occurredAtMs: 10,
      }),
    ]);
  });

  it('fails closed when a matched run coexists with an unlinked user message', () => {
    const raw = [
      JSON.stringify({ type: 'session', version: 4, id: 'transcript-a', timestamp: '2026-09-04T00:00:00.000Z', cwd: 'D:/isolated' }),
      line({ id: 'user-a', type: 'message', message: { role: 'user', content: 'prompt' } }),
      line({ id: 'assistant-a', parentId: 'user-a', type: 'message', message: { role: 'assistant', content: 'answer' } }),
      line({
        id: 'marker-a',
        parentId: 'assistant-a',
        type: 'custom',
        customType: 'openclaw:bootstrap-context:full',
        data: { runId: 'run-a', sessionId: 'transcript-a' },
      }),
      line({ id: 'user-b', parentId: 'marker-a', type: 'message', message: { role: 'user', content: 'unlinked' } }),
    ].join('\n');
    expect(() => openClawTurnsFromJsonl('transcript-a', raw, liveControl())).toThrow('OPENCLAW_JSONL_TURN_IDENTITY_UNAVAILABLE');
  });

  it('fails closed when the marker session, assistant parent, or user lineage is not exact', () => {
    const raw = [
      JSON.stringify({ type: 'session', version: 4, id: 'transcript-a', timestamp: '2026-09-04T00:00:00.000Z', cwd: 'D:/isolated' }),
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
    expect(() => openClawTurnsFromJsonl('transcript-a', raw, liveControl())).toThrow('OPENCLAW_JSONL_TURN_IDENTITY_UNAVAILABLE');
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

    let turns!: ReturnType<typeof openClawTurnsFromJsonl>;
    expect(() => {
      turns = openClawTurnsFromJsonl(
        'transcript-a',
        [
          JSON.stringify({ type: 'session', version: 4, id: 'transcript-a', timestamp: '2026-09-04T00:00:00.000Z', cwd: 'D:/isolated' }),
          ...records.map(line),
        ].join('\n'),
        liveControl(),
      );
    }).not.toThrow();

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
      if (clockReads === 2) controller.abort();
      return 0;
    });
    const raw = [
      JSON.stringify({ type: 'session', version: 4, id: 'transcript-a', timestamp: '2026-09-04T00:00:00.000Z', cwd: 'D:/isolated' }),
      ...Array.from({ length: 300 }, (_value, ordinal) => line({ id: `record-${ordinal}`, type: 'event' })),
    ].join('\n');
    try {
      expect(() => openClawTurnsFromJsonl('transcript-a', raw, { signal: controller.signal, deadlineAtMs: 1 })).toThrow('OPENCLAW_HISTORY_CANCELLED');
    } finally {
      clock.mockRestore();
    }
  });

  it('checks the deadline at an unresolved parent-chain step', () => {
    const controller = new AbortController();
    let clockReads = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (++clockReads <= 4 ? 0 : 2));
    const raw = [
      JSON.stringify({ type: 'session', version: 4, id: 'transcript-a', timestamp: '2026-09-04T00:00:00.000Z', cwd: 'D:/isolated' }),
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
      expect(() => openClawTurnsFromJsonl('transcript-a', raw, { signal: controller.signal, deadlineAtMs: 1 })).toThrow('OPENCLAW_HISTORY_DEADLINE');
    } finally {
      clock.mockRestore();
    }
  });

  it('rejects expiry during final visible-text work before publishing turns', () => {
    let clockReads = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (++clockReads <= 5 ? 0 : 2));
    const raw = [
      JSON.stringify({ type: 'session', version: 4, id: 'transcript-a', timestamp: '2026-09-04T00:00:00.000Z', cwd: 'D:/isolated' }),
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
      expect(() =>
        openClawTurnsFromJsonl('transcript-a', raw, {
          signal: new AbortController().signal,
          deadlineAtMs: 1,
        }),
      ).toThrow('OPENCLAW_HISTORY_DEADLINE');
    } finally {
      clock.mockRestore();
    }
  });
});
