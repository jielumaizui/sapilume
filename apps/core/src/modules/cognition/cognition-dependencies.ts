import type { DeletionRetryPolicy } from '../data-lifecycle/data-lifecycle.js';
import type {
  CognitionEligibilityPort,
  CognitionEvidencePort,
  CognitionModelResolution,
  CognitionRepository,
  CognitionTerminalFailure,
} from './cognition-persistence-contract.js';
import type { CognitionRelationCandidatePort, CognitionLexicalReceiptSink } from './cognition-contract.js';
import type { CognitionScopeAuthorizationPort } from './cognition-authorization-port.js';
import type { CognitionConfiguration } from './cognition-configuration.js';
import type { DistillationConfiguration } from './distillation-configuration.js';

export interface CognitionDependencies {
  repository: CognitionRepository;
  sourceEvidence: CognitionEvidencePort;
  dataLifecycle: CognitionEligibilityPort;
  scopeAuthorization?: CognitionScopeAuthorizationPort | undefined;
  modelResolver: () => Promise<CognitionModelResolution | null>;
  configuration: CognitionConfiguration;
  distillation: DistillationConfiguration;
  relationCandidates: CognitionRelationCandidatePort;
  lexicalReceipts: CognitionLexicalReceiptSink;
  userId: () => string;
  modelTimeoutMs: () => number;
  evidenceWaitMaxMs: () => number;
  retryPolicy: DeletionRetryPolicy;
  claimLeaseMs: number;
  onTerminalFailure?: ((failure: CognitionTerminalFailure) => void) | undefined;
}
