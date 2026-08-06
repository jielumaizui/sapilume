import {
  OWNER_WORK_LANES,
  type OwnerWorkLane,
  type OwnerWorkParticipant,
} from './owner-work-contract.js';

/**
 * Scheduling registry of the owners' work participants, grouped by lane.
 * Registration validates only identity and lane; an empty lane (MODEL before
 * its first real owner lands) is valid and never gets placeholder handlers.
 */
export class OwnerWorkRegistry {
  private readonly byLane: Record<OwnerWorkLane, OwnerWorkParticipant[]> = {
    CAPTURE: [],
    MODEL: [],
    MAINTENANCE: [],
  };
  private readonly ids = new Set<string>();

  register(participant: OwnerWorkParticipant): void {
    if (!OWNER_WORK_LANES.includes(participant.lane)) {
      throw new Error(`owner work lane is invalid: ${String(participant.lane)}`);
    }
    if (participant.participantId.length === 0 || this.ids.has(participant.participantId)) {
      throw new Error('owner work participant ids must be non-empty and unique');
    }
    this.ids.add(participant.participantId);
    this.byLane[participant.lane].push(participant);
  }

  participantsForLane(lane: OwnerWorkLane): readonly OwnerWorkParticipant[] {
    return this.byLane[lane];
  }

  participantIds(): readonly string[] {
    return [...this.ids];
  }
}
