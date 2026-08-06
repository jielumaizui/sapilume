import { describe, expect, it } from 'vitest';
import type { LifecycleParticipant } from '../modules/data-lifecycle/data-lifecycle.js';
import { LifecycleParticipantRegistry } from './lifecycle-participant-registry.js';

function participant(participantId: string): LifecycleParticipant {
  return {
    participantId,
    supports: () => true,
    apply: () => Promise.resolve({ outcome: 'APPLIED' as const }),
  };
}

describe('LifecycleParticipantRegistry', () => {
  it('keeps registration order as the durable propagation order and rejects duplicate ids', () => {
    const registry = new LifecycleParticipantRegistry();
    registry.register(participant('connector-capture'));
    registry.register(participant('agent-runtime'));
    registry.register(participant('source-evidence'));

    expect(registry.ordered().map((entry) => entry.participantId)).toEqual([
      'connector-capture',
      'agent-runtime',
      'source-evidence',
    ]);
    expect(registry.participantIds()).toEqual([
      'connector-capture',
      'agent-runtime',
      'source-evidence',
    ]);
    expect(() => registry.register(participant('connector-capture'))).toThrow(
      /non-empty and unique/,
    );
    expect(() => registry.register(participant(''))).toThrow(/non-empty and unique/);
  });
});
