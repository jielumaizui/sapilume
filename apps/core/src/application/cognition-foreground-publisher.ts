import { scheduler } from 'node:timers/promises';
import type { Cognition } from '../modules/cognition/cognition.js';
import type { CognitionCommandView, CognitionSubmitReceipt, CognitionSubmitRequest } from '../modules/cognition/cognition-contract.js';
import type { OwnerWorkClaim } from '../support/durable-work/owner-work-contract.js';

export interface CognitionForegroundAdmission {
  readonly receipt: CognitionSubmitReceipt;
  readonly claim: OwnerWorkClaim | null;
}

/** Platform composition chooses one foreground publication policy. */
export interface CognitionForegroundPublisher {
  admit(request: CognitionSubmitRequest): Promise<CognitionForegroundAdmission>;
  drive(operationId: string, deadlineMs: number, initialClaim: OwnerWorkClaim | null): Promise<CognitionCommandView | null>;
  markNotificationDelivered(commandId: string): Promise<void>;
}

/** Baseline admission: one yielded submission and delivery at a time. */
export class SerialCognitionForegroundPublisher implements CognitionForegroundPublisher {
  private admissionTail: Promise<void> = Promise.resolve();

  constructor(private readonly cognition: Cognition) {}

  admit(request: CognitionSubmitRequest): Promise<CognitionForegroundAdmission> {
    const admitted = this.admissionTail.then(() => scheduler.yield()).then(() => ({ receipt: this.cognition.submit(request), claim: null }));
    this.admissionTail = admitted.then(
      () => undefined,
      () => undefined,
    );
    return admitted;
  }

  drive(operationId: string, deadlineMs: number): Promise<CognitionCommandView | null> {
    return this.cognition.driveInteractive(operationId, deadlineMs);
  }

  markNotificationDelivered(commandId: string): Promise<void> {
    this.cognition.markNotificationDelivered(commandId);
    return Promise.resolve();
  }
}
