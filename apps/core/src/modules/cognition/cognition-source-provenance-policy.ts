import { sourceDeletionBarrierKey } from '../data-lifecycle/data-lifecycle-contract.js';
import type { CognitionDependencies } from './cognition-dependencies.js';
import type { CognitionTargetSpanRef } from './cognition-contract.js';

/** Canonical SourceEvidence resolution and deletion-barrier policy for Cognition. */
export class CognitionSourceProvenancePolicy {
  constructor(private readonly dependencies: CognitionDependencies) {}

  resolve(
    projectId: string,
    links: readonly { readonly evidenceSpanId: string; readonly sourceRevisionId: string }[],
  ): readonly CognitionTargetSpanRef[] {
    if (links.length === 0) return [];
    const bundle = this.dependencies.sourceEvidence.read({
      mode: 'EXACT_SPANS',
      projectId,
      purpose: 'AUTOMATIC_COVERAGE',
      evidenceSpanIds: links.map((link) => link.evidenceSpanId),
    });
    return bundle.spans.map((span) => ({
      evidenceSpanId: span.evidenceSpanId,
      sourceRevisionId: span.sourceRevisionId,
      sourceId: span.sourceId,
    }));
  }

  barrierTripped(
    refs: readonly CognitionTargetSpanRef[],
    observedDeletionGeneration: number,
  ): boolean {
    for (const sourceId of new Set(refs.map((ref) => ref.sourceId))) {
      const target = this.dependencies.sourceEvidence.findSourceDeletionTarget(sourceId);
      if (target === null) return true;
      const barrier = this.dependencies.dataLifecycle.deletionBarrierFor(
        'source',
        sourceDeletionBarrierKey(target),
      );
      if (barrier !== null && barrier.generation > observedDeletionGeneration) return true;
    }
    return false;
  }
}
