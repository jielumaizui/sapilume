import type {
  CaptureConversationCommand,
  SourceCommitResult,
} from '../modules/source-evidence/source-evidence-contract.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';

/**
 * Application command seam for source ingestion (F1-01). The LocalAgentGateway
 * drains accepted ConnectorInbox events through this application path instead
 * of touching the SourceEvidence write entry directly; the Module stays the
 * only owner of se_* state.
 */
export class SourceIngestion {
  constructor(private readonly sourceEvidence: SourceEvidence) {}

  /**
   * One accepted connector event becomes a Project-safe SourceRevision,
   * Evidence and exact UTF-8 EvidenceSpan. Replay returns the same Evidence
   * identity; a tombstoned turn is rejected by the owner.
   */
  captureAcceptedConversationEvent(command: CaptureConversationCommand): SourceCommitResult {
    return this.sourceEvidence.captureConversation(command);
  }
}
