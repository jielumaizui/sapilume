import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { SqliteCognitionExternalEvidencePlanStore } from '../adapters/sqlite/cognition-external-evidence-plan-store.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import type { PublicEvidenceQueryPolicy } from './public-evidence-query-policy.js';
import type { ExternalSearchAdmissionPreview } from './external-search-admission-preview.js';
import type { ExternalEvidenceSearchCommand } from './external-evidence-search-command.js';

/** A checkpoint event prepares a CG plan and enqueues work in the existing SE owner. */
export class AutomaticPublicEvidenceQuery {
  constructor(
    private readonly dependencies: {
      readonly db: SqliteDatabase;
      readonly plans: SqliteCognitionExternalEvidencePlanStore;
      readonly policy: PublicEvidenceQueryPolicy;
      readonly dataLifecycle: DataLifecycle;
      readonly admission: ExternalSearchAdmissionPreview;
      readonly search: ExternalEvidenceSearchCommand;
    },
  ) {}

  reconcile(checkpointId: string): void {
    const d = this.dependencies;
    d.db.transaction(() => {
      const target = d.plans.readAutomaticApprovalTarget(checkpointId);
      if (target === null || target.gap.state !== 'OPEN' || target.gap.requirement.requiresObjectiveObservation) return;
      let plan = d.plans.readInitialForGap(target.gap.gapId, target.gap.generation);
      if (plan === null) {
        const query = d.policy.create(target.gap);
        if (query === null) return;
        plan = d.plans.ensureInitialPlan({
          gap: target.gap,
          checkpointId,
          checkpointOrdinal: target.ordinal,
          rollingSummaryDigest: target.summaryDigest,
          publicEnvelope: query.acceptance,
          publicQuestion: query.publicQuestion,
          deleteGeneration: d.dataLifecycle.ownerGenerations().deletionGeneration,
          nowMs: Date.now(),
        });
      }
      if (plan.acceptance?.mode !== 'PUBLIC_ENVELOPE' || d.search.readForPlan(plan.planId) !== null) return;
      if (d.admission.forPlan(target.gap, plan, Date.now()).status !== 'ADMITTED') return;
      d.search.start({ gapId: target.gap.gapId, gapGeneration: target.gap.generation, planId: plan.planId, planDigest: plan.canonicalDigest });
    });
  }
}
