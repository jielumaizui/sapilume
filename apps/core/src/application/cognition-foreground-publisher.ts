import type { CognitionSubmitReceipt, CognitionSubmitRequest } from '../modules/cognition/cognition-contract.js';

/** Commands and delivery acknowledgements resolve only after durable publication. */
export interface CognitionForegroundPublisher {
  admit(request: CognitionSubmitRequest): Promise<CognitionSubmitReceipt>;
  markNotificationDelivered(commandId: string): Promise<void>;
}
