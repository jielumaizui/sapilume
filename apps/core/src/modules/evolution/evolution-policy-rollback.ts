import { BEHAVIOR_POLICY_SLOT } from './evolution-slot.js';
import { BehaviorPolicyBundleSchema } from './behavior-policy.js';
import type { EvolutionRepository } from './evolution-persistence-contract.js';
import { EvolutionComparison } from './evolution-comparison.js';

export class EvolutionPolicyRollback extends EvolutionComparison {
  protected validPreviousPolicy(policy: ReturnType<EvolutionRepository['policyState']>): {
    readonly candidateId: string;
    readonly evaluationId: string;
    readonly approvalId: string | null;
    readonly authorizationId: string | null;
  } | null {
    const evaluationId = policy.previousEvaluationId;
    if (evaluationId === null || evaluationId === policy.activeEvaluationId) return null;
    const prior = this.repository.activationCandidate(this.userId, evaluationId);
    if (prior === null || policy.previousCandidateId !== prior.candidateId) return null;
    if (prior.restoreEpoch !== this.repository.currentRestoreEpoch() || prior.validUntilMs <= Date.now()) return null;
    if (!this.validEvaluationDependencies(evaluationId, prior.target === 'DECISION_SUPPORT_DELIVERY_V1')) return null;
    const bundle = BehaviorPolicyBundleSchema.parse(JSON.parse(prior.bundleJson));
    if (this.contextPolicyQaStatus(evaluationId, bundle) !== 'QUALIFIED' || !this.cognitionBindingCurrent(evaluationId)) return null;
    const authorization = this.repository.behaviorAuthorization({
      authorizationId: policy.previousAuthorizationId,
      approvalId: policy.previousApprovalId,
      candidateId: prior.candidateId,
      evaluationId,
      payloadDigest: prior.payloadDigest,
    });
    if (
      authorization === null ||
      (authorization === 'AUTOMATION_ENVELOPE_DERIVATION' &&
        (policy.previousAuthorizationId === null ||
          !this.decisionSupportEnvelope.authorizationStillValid(policy.previousAuthorizationId) ||
          !this.decisionSupportEnvelope.withinScope(bundle)))
    )
      return null;
    return { candidateId: prior.candidateId, evaluationId, approvalId: policy.previousApprovalId, authorizationId: policy.previousAuthorizationId };
  }

  protected rollbackAfterRegression(programmeId: string, evaluationId: string, reasonCode: string): void {
    const policy = this.repository.policyState(programmeId, BEHAVIOR_POLICY_SLOT);
    if (policy.activeEvaluationId !== evaluationId || policy.state !== 'ACTIVE') return;
    const previous = this.validPreviousPolicy(policy);
    this.repository.rollbackPolicy({
      slot: BEHAVIOR_POLICY_SLOT,
      programmeId,
      expectedEvaluationId: evaluationId,
      previous,
      reasonCode: policy.previousEvaluationId !== null && previous === null ? 'PREVIOUS_NOT_ACTIVATABLE' : reasonCode,
      nowMs: Date.now(),
    });
  }
}
