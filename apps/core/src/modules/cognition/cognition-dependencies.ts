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
import type { CognitionPolicyPort } from './cognition-policy-port.js';
import type { TemporalValidity } from './cognition-domain-contract.js';

export interface CognitionDependencies {
  repository: CognitionRepository;
  organizationRepository: CognitionOrganizationRepository;
  workshopRepository: CognitionWorkshopRepository;
  canonicalDirectSignalCount: (input: {
    readonly evidenceSpanIds: readonly string[];
    readonly normativeText: string;
    readonly payloadDigest: string;
    readonly temporalValidity: TemporalValidity;
  }) => number;
  sourceEvidence: CognitionEvidencePort;
  dataLifecycle: CognitionEligibilityPort;
  /** Null selects the current active LLM; a snapshot must resolve that exact frozen profile. */
  modelResolver: (snapshot: CognitionPermissionSnapshot | null) => Promise<CognitionModelResolution | null>;
  /** The persisted profile owner can rule out all current LLMs synchronously. */
  hasActiveLlmProfile?: (() => boolean) | undefined;
  /** Recheck the selected active profile inside the first preparation transaction. */
  modelProfileCurrent?: ((profileId: string, generation: number) => boolean) | undefined;
  modelInputSourceAllowed?: ((sourceId: string) => boolean) | undefined;
  /** Exact verified/active model lookup for authorized EV preview only. */
  previewModelResolver?: ((ref: { readonly profileId: string; readonly generation: number }) => Promise<CognitionModelResolution | null>) | undefined;
  policy: CognitionPolicyPort;
  configuration: CognitionConfiguration;
  distillation: DistillationConfiguration;
  relationCandidates: CognitionLexicalCandidatePort;
  lexicalReceipts: CognitionLexicalReceiptSink;
  userId: () => string;
  judgmentStandardFormation: () => {
    readonly p5Enabled: boolean;
    readonly judgmentStandardFormationEnabled: boolean;
  };
  evidenceWaitMaxMs: () => number;
  retryPolicy: DeletionRetryPolicy;
  claimLeaseMs: number;
  evolutionProgrammeId?: (() => string | null) | undefined;
  onCorrectionCommitted?:
    | ((input: {
        readonly commandId: string;
        readonly text: string;
        readonly cognitionId: string;
        readonly previousRevisionId: string;
        readonly successorRevisionId: string;
      }) => boolean)
    | undefined;
  onTerminalFailure?: ((failure: CognitionTerminalFailure) => void) | undefined;
}
