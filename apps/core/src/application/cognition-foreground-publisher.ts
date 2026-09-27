import { scheduler } from 'node:timers/promises';
import type { Cognition } from '../modules/cognition/cognition.js';
import type { CognitionSubmitReceipt, CognitionSubmitRequest } from '../modules/cognition/cognition-contract.js';

/** Platform composition chooses one foreground publication policy. */
export interface CognitionForegroundPublisher {
  admit(request: CognitionSubmitRequest): Promise<CognitionSubmitReceipt>;
  markNotificationDelivered(commandId: string): Promise<void>;
}

/** Baseline admission: one yielded submission and delivery at a time. */
export class SerialCognitionForegroundPublisher implements CognitionForegroundPublisher {
  private admissionTail: Promise<void> = Promise.resolve();

  constructor(private readonly cognition: Cognition) {}

  admit(request: CognitionSubmitRequest): Promise<CognitionSubmitReceipt> {
    const admitted = this.admissionTail.then(() => scheduler.yield()).then(() => this.cognition.submit(request));
    this.admissionTail = admitted.then(
      () => undefined,
      () => undefined,
    );
    return admitted;
  }

  markNotificationDelivered(commandId: string): Promise<void> {
    this.cognition.markNotificationDelivered(commandId);
    return Promise.resolve();
  }
}
