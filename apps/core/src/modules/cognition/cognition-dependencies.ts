import type { DeletionRetryPolicy } from '../data-lifecycle/data-lifecycle.js';
import type {
  CognitionEligibilityPort,
  CognitionEvidencePort,
  CognitionModelResolution,
  CognitionRepository,
  CognitionTerminalFailure,
} from './cognition-persistence-contract.js';
import type { CognitionLexicalCandidatePort, CognitionLexicalReceiptSink } from './cognition-contract.js';
import type { CognitionConfiguration } from './cognition-configuration.js';
import type { DistillationConfiguration } from './distillation-configuration.js';
import type { CognitionWorkshopRepository } from './cognition-workshop-contract.js';
import type { CognitionOrganizationRepository } from './cognition-organization-contract.js';
import type { CognitionPermissionSnapshot } from './cognition-contract.js';

export interface CognitionDependencies {
  repository: CognitionRepository;
  organizationRepository: CognitionOrganizationRepository;
  workshopRepository: CognitionWorkshopRepository;
  sourceEvidence: CognitionEvidencePort;
  dataLifecycle: CognitionEligibilityPort;
  /** Null selects the current active LLM; a snapshot must resolve that exact frozen profile. */
  modelResolver: (
    snapshot: CognitionPermissionSnapshot | null,
  ) => Promise<CognitionModelResolution | null>;
  configuration: CognitionConfiguration;
  distillation: DistillationConfiguration;
  relationCandidates: CognitionLexicalCandidatePort;
  lexicalReceipts: CognitionLexicalReceiptSink;
  userId: () => string;
  modelTimeoutMs: () => number;
  evidenceWaitMaxMs: () => number;
  retryPolicy: DeletionRetryPolicy;
  claimLeaseMs: number;
  onTerminalFailure?: ((failure: CognitionTerminalFailure) => void) | undefined;
}
