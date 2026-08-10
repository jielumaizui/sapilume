import { describe, expect, it, vi } from 'vitest';
import { ConnectorRuntimeCleanup } from './connector-runtime-cleanup.js';

describe('ConnectorRuntimeCleanup', () => {
  it('reconciles turn state in one owner batch and removes unlinked and closed runtime rows', () => {
    const openTurnIds = vi.fn(() => ['turn-open']);
    const purgeUnlinkedRuns = vi.fn(() => 2);
    const purgeTurnIds = vi.fn(() => 3);
    const cleanup = new ConnectorRuntimeCleanup(
      { openTurnIds },
      {
        listCoordinatedTurnIds: () => ['turn-open', 'turn-closed', 'turn-missing'],
        purgeUnlinkedRuns,
        purgeTurnIds,
      },
    );

    expect(cleanup.purgeClosedTurns()).toBe(5);
    expect(openTurnIds).toHaveBeenCalledOnce();
    expect(openTurnIds).toHaveBeenCalledWith(['turn-open', 'turn-closed', 'turn-missing']);
    expect(purgeUnlinkedRuns).toHaveBeenCalledOnce();
    expect(purgeTurnIds).toHaveBeenCalledWith(['turn-closed', 'turn-missing']);
  });
});
