import type { Action } from '../modules/action/action.js';
import { ModelCredentialCleanup } from '../application/model-credential-cleanup.js';
import { ConfigurationCatalog } from '../application/configuration-catalog.js';
import { Cognition } from '../modules/cognition/cognition.js';
import type { JudgmentReviews } from '../modules/cognition/judgment-reviews.js';
import { CognitionQuality } from '../modules/cognition/cognition-quality.js';
import { CognitionVectorGeneration } from '../modules/context/cognition-vector-generation.js';
import { Context } from '../modules/context/context.js';
import { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { Evolution } from '../modules/evolution/evolution.js';
import { SourceConnectorCaptureWork } from '../modules/source-evidence/source-connector-capture-work.js';
import { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { SourceExactQuoteIndexWork } from '../modules/source-evidence/source-exact-quote-index-work.js';
import type { ExternalEvidenceSearchWork } from '../modules/source-evidence/external-evidence-work.js';
import { type ActivitySupportProjection, recordActivityWithAttention } from '../support/activity-log-support.js';
import { DurableWorkRunner } from '../support/durable-work/durable-work-runner.js';
import { OwnerWorkRegistry } from '../support/durable-work/owner-work-registry.js';
import { supportErrorCode } from '../support/error-code.js';
import { CognitionLexicalIndex } from '../support/lexical-index/cognition-lexical-index.js';
import { NeedsAttention } from '../support/needs-attention.js';
import type { ReadModelMaintenance } from '../support/read-models/read-model-maintenance.js';
import type { CoreStackDeps } from './core-stack-contract.js';

export function buildOwnerWorkRunner(input: {
  readonly nativeCapabilityRequests: import('../modules/agent-runtime/agent-capability-requests.js').AgentCapabilityRequests;
  readonly captureWork: SourceConnectorCaptureWork;
  readonly sourceEvidence: SourceEvidence;
  readonly sourceExactQuoteIndex: SourceExactQuoteIndexWork;
  readonly cognition: Cognition;
  readonly judgmentReviews: JudgmentReviews;
  readonly cognitionQuality: CognitionQuality;
  readonly cognitionVectorGeneration: CognitionVectorGeneration;
  readonly context: Context;
  readonly action: Action;
  readonly capabilityEvaluationWork: import('../modules/evolution/capability-evaluation-work.js').CapabilityEvaluationWork;
  readonly capabilityLearning: import('../modules/evolution/capability-learning.js').CapabilityLearning;
  readonly evolution: Evolution;
  readonly dataLifecycle: DataLifecycle;
  readonly lexicalIndex: CognitionLexicalIndex;
  readonly readModelMaintenance: ReadModelMaintenance;
  readonly modelCredentialCleanup: ModelCredentialCleanup;
  readonly externalEvidenceSearchWork: ExternalEvidenceSearchWork;
  readonly admissionGate: CoreStackDeps['admissionGate'];
  readonly configurationCatalog: ConfigurationCatalog;
  readonly needsAttention: NeedsAttention;
  readonly supportProjection: ActivitySupportProjection;
  readonly installationId: string;
}): { readonly ownerWorkRegistry: OwnerWorkRegistry; readonly durableWorkRunner: DurableWorkRunner } {
  const ownerWorkRegistry = new OwnerWorkRegistry();
  ownerWorkRegistry.register(input.captureWork);
  ownerWorkRegistry.register(input.nativeCapabilityRequests);
  ownerWorkRegistry.register(input.sourceEvidence.directorySync);
  ownerWorkRegistry.register(input.sourceEvidence.conversationHistory);
  ownerWorkRegistry.register(input.sourceExactQuoteIndex);
  ownerWorkRegistry.register(input.cognition);
  ownerWorkRegistry.register(input.judgmentReviews.work());
  ownerWorkRegistry.register(input.cognitionQuality);
  ownerWorkRegistry.register(input.cognitionVectorGeneration);
  ownerWorkRegistry.register(input.evolution.modelWork());
  ownerWorkRegistry.register(input.capabilityLearning);
  ownerWorkRegistry.register(input.capabilityEvaluationWork);
  ownerWorkRegistry.register(input.context);
  ownerWorkRegistry.register(input.action.work('MODEL'));
  ownerWorkRegistry.register(input.action.work('MAINTENANCE'));
  ownerWorkRegistry.register(input.evolution);
  ownerWorkRegistry.register(input.dataLifecycle);
  ownerWorkRegistry.register(input.lexicalIndex);
  ownerWorkRegistry.register(input.readModelMaintenance);
  ownerWorkRegistry.register(input.modelCredentialCleanup);
  ownerWorkRegistry.register(input.externalEvidenceSearchWork);
  const durableWorkRunner = new DurableWorkRunner({
    registry: ownerWorkRegistry,
    admissionGate: input.admissionGate,
    lanes: {
      CAPTURE: { claimLimit: 100, concurrency: 1 },
      MODEL: { claimLimit: 1, concurrency: input.configurationCatalog.effectiveModelConcurrency() },
      MAINTENANCE: { claimLimit: 16, concurrency: 1 },
    },
    onUnexpectedFailure: (lane, errorCode) => {
      const objectKey = `owner-work-${lane.toLowerCase()}`;
      try {
        input.needsAttention.open('BACKGROUND_WORK_FAILED', objectKey, `${lane} owner-work lane failed with ${errorCode}`);
      } catch (error) {
        process.stderr.write(`[sapilume] background failure attention write failed (${supportErrorCode(error)})\n`);
      }
      recordActivityWithAttention(
        input.supportProjection,
        'BACKGROUND_WORK_FAILED',
        objectKey,
        input.installationId,
        `${lane} owner-work lane failed with ${errorCode}`,
      );
    },
  });
  return { ownerWorkRegistry, durableWorkRunner };
}
