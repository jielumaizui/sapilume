import type { LifecycleParticipant } from '../modules/data-lifecycle/data-lifecycle.js';

/**
 * The composition-only registry of lifecycle propagation participants
 * (F1-03): one ordered, id-unique owner graph used identically at first
 * boot, after an atomic restore switch and during staging reconciliation.
 * It replaces the fixed participant array deletion-projection.ts hardcoded.
 * New owners register in the slice that lands their first real consumer,
 * never ahead of it.
 */
export class LifecycleParticipantRegistry {
  private readonly participants: LifecycleParticipant[] = [];
  private readonly ids = new Set<string>();

  register(participant: LifecycleParticipant): void {
    if (participant.participantId.length === 0 || this.ids.has(participant.participantId)) {
      throw new Error('lifecycle participant ids must be non-empty and unique');
    }
    this.ids.add(participant.participantId);
    this.participants.push(participant);
  }

  /** Propagation order is registration order; DataLifecycle records it durably. */
  ordered(): readonly LifecycleParticipant[] {
    return this.participants;
  }

  participantIds(): readonly string[] {
    return [...this.ids];
  }
}
