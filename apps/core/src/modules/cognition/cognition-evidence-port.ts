import type { SourceHookConversationCut, HookConversationTargetResolution } from '../source-evidence/source-hook-conversation-cut-contract.js';
import type {
  ConversationStreamWindow,
  EvidenceBundle,
  EvidenceProvenanceProjection,
  EvidenceReadRequest,
  EvidenceSpanView,
  FileDistillationWindow,
  SourceDistillationContext,
} from '../source-evidence/source-evidence-contract.js';
import type { ExactQuoteResolution } from '../source-evidence/source-evidence-persistence-contract.js';

/** The narrow SourceEvidence read seam available to the Cognition owner. */
export interface CognitionEvidencePort {
  read(request: EvidenceReadRequest): EvidenceBundle;
  evidenceProvenance(evidenceSpanIds: readonly string[]): EvidenceProvenanceProjection;
  resolveExactQuote(input: { quote: string }): Promise<ExactQuoteResolution>;
  resolveExactQuoteInOwnerTurn?(quote: string): ExactQuoteResolution;
  findSourceDeletionTarget(sourceId: string): { readonly sourceId: string; readonly sourceGeneration: number } | null;
  listSourceRevisionIds(sourceId: string): readonly string[];
  readConversationStreamWindow(input: {
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
    afterAcceptanceSeq: number;
    limit: number;
  }): ConversationStreamWindow;
  readFileDistillationWindow(sourceRevisionId: string): FileDistillationWindow | null;
  ensureParagraphSpans(sourceRevisionId: string): EvidenceSpanView[];
  distillationSubjectForRevision(sourceRevisionId: string): SourceDistillationContext | null;
  resolveHookConversationCut(cut: SourceHookConversationCut): HookConversationTargetResolution;
}
