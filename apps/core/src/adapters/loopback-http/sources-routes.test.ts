import { describe, expect, it } from 'vitest';
import { decodeSourceListCursor, sourceCursorMatchesFilters } from './sources-routes.js';

const filters = {
  sourceKind: 'FILE' as const,
  coverageState: 'PROCESSED' as const,
  folderId: 'folder-1',
  originAgentId: 'agent-1',
  receivedAfterMs: 10,
  receivedBeforeMs: 20,
};

describe('Source list cursor', () => {
  it('is byte-bounded and bound to every active filter', () => {
    const encoded = Buffer.from(
      JSON.stringify({
        receivedAtMs: 15,
        sourceId: 'source-1',
        filters,
      }),
    ).toString('base64url');
    const cursor = decodeSourceListCursor(encoded);
    expect(cursor).not.toBeNull();
    expect(sourceCursorMatchesFilters(cursor!, filters)).toBe(true);
    expect(sourceCursorMatchesFilters(cursor!, { ...filters, originAgentId: 'agent-2' })).toBe(false);
    expect(sourceCursorMatchesFilters(cursor!, { ...filters, receivedBeforeMs: 21 })).toBe(false);
    expect(decodeSourceListCursor('a'.repeat(4_097))).toBeNull();
  });
});
