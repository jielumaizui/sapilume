import type { AgentRuntime } from '../modules/agent-runtime/agent-runtime.js';
import type { Context } from '../modules/context/context.js';
import type { JudgmentSignals } from '../modules/cognition/judgment-signals.js';
import type { P5Settings } from '../modules/user-control/p5-settings.js';
import type { JudgmentFeedbackFacts } from '../modules/cognition/judgment-signals.js';
import type { JudgmentReviews } from '../modules/cognition/judgment-reviews.js';
import type { Evolution } from '../modules/evolution/evolution.js';

/** Joins canonical Run and Pack facts inside the existing feedback transaction. */
export class JudgmentFeedbackObserver {
  constructor(
    private readonly agentRuntime: AgentRuntime,
    private readonly context: Context,
    private readonly judgmentSignals: JudgmentSignals,
    private readonly settings: P5Settings,
    private readonly reviews?: JudgmentReviews,
    private readonly evolution?: Pick<Evolution, 'recordDecisionSupportAttribution'>,
  ) {}

  record(input: {
    readonly runId: string;
    readonly exposureId: string | null;
    readonly sourceRevisionId: string;
    readonly userEvidenceSpanId: string;
  }): JudgmentFeedbackFacts | null {
    if (!this.settings.read().p5Enabled) return null;
    const run = this.agentRuntime.findRun(input.runId);
    const exposure = input.exposureId === null ? null : this.agentRuntime.findExposure(input.exposureId);
    const summary = run !== null && exposure?.runId === run.runId ? this.agentRuntime.explanationSummary(run, exposure) : null;
    const explanation = summary === null ? null : this.context.explain({ packId: summary.packId });
    const support = explanation?.decisionSupport;
    const facts = this.judgmentSignals.record({
      sourceRevisionId: input.sourceRevisionId,
      userEvidenceSpanId: input.userEvidenceSpanId,
      presentationTargets:
        support?.presentation.packIncluded === true
          ? support.frame.standards.map((standard) => ({
              revisionId: standard.revisionId,
              packId: summary!.packId,
              renderConfirmed: support.presentation.renderConfirmed,
            }))
          : [],
    });
    for (const signal of facts?.signals ?? []) {
      const standard = support?.frame.standards.find((item) => item.revisionId === signal.targetRevisionId);
      if (
        this.evolution !== undefined &&
        input.exposureId !== null &&
        support?.block !== null &&
        support?.block !== undefined &&
        summary !== null &&
        support.frame.deliveryPolicy != null &&
        standard !== undefined &&
        facts?.reference.presentationPackId === summary?.packId
      ) {
        this.evolution.recordDecisionSupportAttribution({
          packId: summary.packId,
          blockId: support.block.blockId,
          runId: input.runId,
          exposureId: input.exposureId,
          standardRevisionId: signal.targetRevisionId,
          referenceId: signal.referenceId,
          signalId: signal.signalId,
          signalKind: signal.kind,
          policyCandidateId: support.frame.deliveryPolicy.candidateId,
          policyEvaluationId: support.frame.deliveryPolicy.evaluationId,
          policyRevision: support.frame.deliveryPolicy.policyRevision,
          bundleDigest: support.frame.deliveryPolicy.bundleDigest,
          targetDigest: support.frame.deliveryPolicy.targetDigest,
          eligibilitySnapshot: {
            baseMaturity: standard.baseMaturity,
            contested: standard.contested,
            reviewDue: standard.reviewDue,
          },
        });
      }
      if (signal.kind === 'REJECTS_STANDARD') {
        this.reviews?.observeMaterialChallenge({ judgmentRevisionId: signal.targetRevisionId, evidenceSpanId: signal.userEvidenceSpanId });
      }
    }
    return facts;
  }

  forEvidenceSpan(userEvidenceSpanId: string): JudgmentFeedbackFacts | null {
    const facts = this.judgmentSignals.forEvidenceSpan(userEvidenceSpanId);
    if (facts?.reference.presentationPackId === null || facts === null) return facts;
    const support = this.context.explain({ packId: facts.reference.presentationPackId })?.decisionSupport;
    return support?.frame.standards.some((standard) => standard.revisionId === facts.reference.targetRevisionId) ? facts : null;
  }
}
