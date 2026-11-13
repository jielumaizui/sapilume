import { CognitionStateCorrupt, TERMINAL_STATE_TO_FINAL_RESULT, type CognitionTargetSpanRef } from './cognition-contract.js';
import type { CognitionOperationRecord } from './cognition-persistence-contract.js';
import type { CognitionDependencies } from './cognition-dependencies.js';
import type { CognitionAdmissionPolicy } from './cognition-admission-policy.js';
import type { CognitionSourceProvenancePolicy } from './cognition-source-provenance-policy.js';
import { ExactQuoteIndexUnavailable, ExactQuoteTooShort } from '../source-evidence/source-evidence-values.js';

/** Resolves one explicit target against the original SourceEvidence owner. */
export class CognitionTargetResolver {
  constructor(
    private readonly dependencies: CognitionDependencies,
    private readonly admission: CognitionAdmissionPolicy,
    private readonly provenance: CognitionSourceProvenancePolicy,
  ) {}

  async resolve(claimToken: string, operation: CognitionOperationRecord): Promise<void> {
    const command = this.admission.requireCommand(operation.operationId);
    const terminateAs = (state: 'needs_target' | 'discarded_deleted_generation', detailCode: string): void => {
      this.admission.terminate(operation, claimToken, {
        state,
        finalResult: TERMINAL_STATE_TO_FINAL_RESULT[state],
        detailCode,
      });
    };
    const waitOrTimeout = (detailCode: string): void => {
      const now = Date.now();
      const deadline = operation.createdAtMs + this.dependencies.evidenceWaitMaxMs();
      if (now >= deadline) {
        terminateAs('needs_target', detailCode);
        return;
      }
      this.dependencies.repository.transitionOperation(operation.operationId, claimToken, {
        state: 'waiting_for_evidence',
        nextRunAtMs: now + this.dependencies.retryPolicy.delayMs(1, operation.operationId),
        waitingDeadlineMs: deadline,
        lastErrorCode: null,
        releaseClaim: true,
      });
    };
    const resolveTo = (refs: readonly CognitionTargetSpanRef[]): void => {
      if (this.provenance.barrierTripped(refs, operation.observedDeletionGeneration)) {
        terminateAs('discarded_deleted_generation', 'DISCARDED_DELETED_GENERATION');
        return;
      }
      this.dependencies.repository.transact(() => {
        if (
          !this.dependencies.repository.transitionOperation(operation.operationId, claimToken, {
            state: 'target_resolved',
            nextRunAtMs: null,
            waitingDeadlineMs: null,
            lastErrorCode: null,
          })
        )
          return;
        this.dependencies.repository.updateTriggerTargetRefs(
          operation.triggerId,
          refs[0]?.sourceRevisionId ?? null,
          refs,
          [],
          operation.observedDeletionGeneration,
        );
      });
    };
    const hint = command.targetHint;
    if (hint === null) {
      terminateAs('needs_target', 'TARGET_HINT_MISSING');
      return;
    }
    if (hint.kind === 'HOOK_CONVERSATION_CUT') {
      const result = this.dependencies.sourceEvidence.resolveHookConversationCut(hint.cut);
      if (result.state === 'PENDING') waitOrTimeout('HOOK_TARGET_EVIDENCE_NOT_READY');
      else if (result.state === 'UNAVAILABLE') terminateAs('needs_target', 'HOOK_TARGET_UNAVAILABLE');
      else resolveTo(result.spans.map((span) => ({ evidenceSpanId: span.evidenceSpanId, sourceRevisionId: span.sourceRevisionId, sourceId: span.sourceId })));
      return;
    }
    if (hint.kind === 'EVIDENCE_REFS') {
      const bundle = this.dependencies.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'EXPLICIT_COMMAND', evidenceSpanIds: hint.evidenceSpanIds });
      if (bundle.spans.length !== hint.evidenceSpanIds.length) {
        waitOrTimeout('TARGET_EVIDENCE_REF_NOT_FOUND');
        return;
      }
      if (bundle.spans.some((span) => !span.eligibleForCognition || !this.admission.modelRoleFor(span.role))) {
        terminateAs('needs_target', 'TARGET_EVIDENCE_INELIGIBLE');
        return;
      }
      resolveTo(bundle.spans.map((span) => ({ evidenceSpanId: span.evidenceSpanId, sourceRevisionId: span.sourceRevisionId, sourceId: span.sourceId })));
      return;
    }
    if (hint.kind === 'COGNITION_ID') throw new CognitionStateCorrupt();
    let resolution: Awaited<ReturnType<CognitionDependencies['sourceEvidence']['resolveExactQuote']>>;
    try {
      resolution = await this.dependencies.sourceEvidence.resolveExactQuote({ quote: hint.quote });
    } catch (error) {
      if (error instanceof ExactQuoteTooShort) {
        terminateAs('needs_target', 'TARGET_QUOTE_TOO_SHORT');
        return;
      }
      if (error instanceof ExactQuoteIndexUnavailable && error.readiness === 'UPDATING') {
        waitOrTimeout('TARGET_QUOTE_INDEX_UPDATING');
        return;
      }
      throw error;
    }
    if (resolution.outcome === 'NOT_FOUND') {
      waitOrTimeout('TARGET_QUOTE_NOT_FOUND');
      return;
    }
    if (resolution.outcome === 'AMBIGUOUS') {
      terminateAs('needs_target', 'TARGET_QUOTE_AMBIGUOUS');
      return;
    }
    if (!resolution.span.eligibleForCognition || !this.admission.modelRoleFor(resolution.span.role)) {
      terminateAs('needs_target', 'TARGET_EVIDENCE_INELIGIBLE');
      return;
    }
    resolveTo([{ evidenceSpanId: resolution.span.evidenceSpanId, sourceRevisionId: resolution.span.sourceRevisionId, sourceId: resolution.span.sourceId }]);
  }
}
