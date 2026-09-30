import { beforeEach, describe, expect, it } from 'vitest';
import {
  HERMES_HISTORY_READER_ID,
  HERMES_HISTORY_READER_VERSION,
  HermesConversationHistoryReader,
  type HermesHistorySource,
  hermesTurnsFromExport,
} from './hermes-conversation-history-reader.js';

const call = { nativeSessionId: 'session-1', signal: new AbortController().signal, deadlineAtMs: Date.now() + 10_000 };

beforeEach(() => {
  if (process.platform === 'win32') call.deadlineAtMs = Date.now() + 10_000;
});

function source(): HermesHistorySource {
  return {
    listSessions: async () => [{ nativeSessionId: 'session-1', updatedAtMs: 2_000 }],
    read: async ({ nativeSessionId }) => ({
      nativeSessionId,
      source: 'SESSION_EXPORT',
      turns: [
        { turnId: 'active-export-only', missingReason: 'HERMES_EXPORT_OMITS_COMPACTED_MESSAGES' },
        { turnId: '1', missingReason: 'HERMES_EXPORT_TURN_ID_UNCORRELATED' },
        { turnId: '2', missingReason: 'HERMES_EXPORT_TURN_ID_UNCORRELATED' },
      ],
    }),
  };
}

describe('HermesConversationHistoryReader', () => {
  it('does not turn active-only exported rows into original events with guessed Hook identities', async () => {
    const reader = new HermesConversationHistoryReader(source());
    expect(reader.readerId).toBe(HERMES_HISTORY_READER_ID);
    expect(reader.readerVersion).toBe(HERMES_HISTORY_READER_VERSION);
    await expect(reader.describeRanges({ ...call, cursor: null, maxRanges: 10, maxBytes: 4_096 })).resolves.toMatchObject({
      ranges: [
        { nativeRangeKey: 'message:active-export-only', fidelity: 'UNAVAILABLE', missingReason: 'HERMES_EXPORT_OMITS_COMPACTED_MESSAGES' },
        { nativeRangeKey: 'message:1', fidelity: 'UNAVAILABLE', missingReason: 'HERMES_EXPORT_TURN_ID_UNCORRELATED' },
        { nativeRangeKey: 'message:2', fidelity: 'UNAVAILABLE', missingReason: 'HERMES_EXPORT_TURN_ID_UNCORRELATED' },
      ],
    });
    await expect(reader.readRangeEvents({ ...call, nativeRangeKey: 'message:1', cursor: null, maxEvents: 2, maxBytes: 4_096 })).resolves.toMatchObject({
      events: [],
    });
    expect(
      hermesTurnsFromExport('session-1', {
        id: 'session-1',
        started_at: 1,
        messages: [
          { id: 1, role: 'user', content: 'visible prompt', api_content: 'never raw history', timestamp: 1 },
          { id: 2, role: 'assistant', content: 'visible reply', api_content: 'never raw history', timestamp: 2 },
          { id: 3, role: 'tool', content: 'tool result', timestamp: 3 },
        ],
      }),
    ).toEqual([
      { turnId: 'active-export-only', missingReason: 'HERMES_EXPORT_OMITS_COMPACTED_MESSAGES' },
      { turnId: '1', missingReason: 'HERMES_EXPORT_TURN_ID_UNCORRELATED' },
      { turnId: '2', missingReason: 'HERMES_EXPORT_TURN_ID_UNCORRELATED' },
    ]);
  });

  it('fails closed for a mismatched export or duplicate message identity', () => {
    expect(() => hermesTurnsFromExport('other-session', { id: 'session-1', started_at: 1, messages: [] })).toThrow('HERMES_EXPORT_INVALID');
    expect(() =>
      hermesTurnsFromExport('session-1', {
        id: 'session-1',
        started_at: 1,
        messages: [
          { id: 1, role: 'user', content: 'first', timestamp: 1 },
          { id: 1, role: 'assistant', content: 'second', timestamp: 2 },
        ],
      }),
    ).toThrow('HERMES_EXPORT_DUPLICATE_MESSAGE_ID');
    expect(
      hermesTurnsFromExport('session-1', {
        id: 'session-1',
        started_at: 1,
        messages: [{ id: 1, role: 'user', content: null, timestamp: 1 }],
      }),
    ).toEqual([
      { turnId: 'active-export-only', missingReason: 'HERMES_EXPORT_OMITS_COMPACTED_MESSAGES' },
      { turnId: '1', missingReason: 'HERMES_EXPORT_TURN_ID_UNCORRELATED' },
    ]);
  });
});
