import { CognitionModelCallAborted, type ModelAttemptObserver } from '../cognition/cognition-model-port.js';

/** Recheck the actual input grants at every physical send, including transport repair. */
export function contextModelPermissionFence(attempt: ModelAttemptObserver | undefined, current: () => boolean): ModelAttemptObserver {
  return {
    beforeSend(reservation) {
      if (!current()) throw new CognitionModelCallAborted();
      return attempt?.beforeSend(reservation);
    },
    settle: (result) => attempt?.settle(result),
  };
}
