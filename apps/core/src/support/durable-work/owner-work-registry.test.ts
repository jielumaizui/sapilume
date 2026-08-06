import { describe, expect, it } from 'vitest';
import type { OwnerWorkParticipant } from './owner-work-contract.js';
import { OwnerWorkRegistry } from './owner-work-registry.js';

function participant(participantId: string, lane: OwnerWorkParticipant['lane']): OwnerWorkParticipant {
  return {
    participantId,
    lane,
    claimDue: () => [],
    renewClaim: () => false,
    executeClaim: () => Promise.resolve(),
    failClaim: () => undefined,
  };
}

describe('OwnerWorkRegistry', () => {
  it('groups participants by lane and rejects duplicate or empty ids', () => {
    const registry = new OwnerWorkRegistry();
    registry.register(participant('capture-owner', 'CAPTURE'));
    registry.register(participant('maintenance-owner', 'MAINTENANCE'));

    expect(registry.participantsForLane('CAPTURE').map((entry) => entry.participantId)).toEqual([
      'capture-owner',
    ]);
    expect(registry.participantsForLane('MAINTENANCE').map((entry) => entry.participantId)).toEqual([
      'maintenance-owner',
    ]);
    expect(() => registry.register(participant('capture-owner', 'MAINTENANCE'))).toThrow(
      /non-empty and unique/,
    );
    expect(() => registry.register(participant('', 'CAPTURE'))).toThrow(/non-empty and unique/);
  });

  it('allows an empty MODEL lane without placeholder handlers or tables', () => {
    const registry = new OwnerWorkRegistry();

    expect(registry.participantsForLane('MODEL')).toEqual([]);
    expect(registry.participantIds()).toEqual([]);
  });
});
