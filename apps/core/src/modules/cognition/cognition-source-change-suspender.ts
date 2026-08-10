import type {
  LifecycleOperation,
  LifecycleParticipant,
  ParticipantResult,
} from '../data-lifecycle/data-lifecycle.js';
import type { Cognition } from './cognition.js';

/** Lifecycle participant for Cognition-owned source-change suspension facts. */
export class CognitionSourceChangeSuspender implements LifecycleParticipant {
  readonly participantId = 'cognition-source-change-suspender';

  constructor(private readonly cognition: Cognition) {}

  supports(operation: LifecycleOperation): boolean {
    return this.cognition.supports(operation);
  }

  apply(operation: LifecycleOperation): ParticipantResult {
    return this.cognition.suspendSourceChange(operation);
  }
}
