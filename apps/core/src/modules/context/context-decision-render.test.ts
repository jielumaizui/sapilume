import { describe, expect, it } from 'vitest';
import { recordDecisionRender } from './context-decision-render.js';

describe('Context decision render reconciliation', () => {
  it('preserves the owner receipt when downstream reconciliation fails and retries idempotently', () => {
    let recorded = false;
    const repository = {
      recordDecisionRender: () => {
        const result = recorded ? 'ALREADY_RECORDED' : 'RECORDED';
        recorded = true;
        return result;
      },
    };
    const input = { packId: 'pack-1', blockId: 'block-1', rendererGeneration: 1, renderedAtMs: 1 };
    expect(() =>
      recordDecisionRender(repository, input, () => {
        throw new Error('checkpoint unavailable');
      }),
    ).toThrow('checkpoint unavailable');
    expect(recorded).toBe(true);
    const reconciled: string[] = [];
    expect(recordDecisionRender(repository, input, (packId) => reconciled.push(packId))).toBe('ALREADY_RECORDED');
    expect(reconciled).toEqual(['pack-1']);
  });
});
