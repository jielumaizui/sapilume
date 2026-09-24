import { createHash, randomUUID } from 'node:crypto';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import { dataUseGrantCovers, exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import {
  ApproveDecisionSupportEnvelopeSchema,
  DEFAULT_DECISION_SUPPORT_ENVELOPE_SCOPE,
  type ApproveDecisionSupportEnvelope,
  type DecisionSupportAutomationEnvelope,
  type DecisionSupportEnvelopeScope,
} from '../modules/user-control/decision-support-envelope-contract.js';
import { DecisionSupportEnvelope, DecisionSupportEnvelopeConflict, decisionSupportEnvelopeDigest } from '../modules/user-control/decision-support-envelope.js';
import type { P5Settings } from '../modules/user-control/p5-settings.js';
import { behaviorPolicyDigest, changesOnlyTarget, decisionSupportDelivery, type BehaviorPolicyBundle } from '../modules/evolution/behavior-policy.js';

export function decisionSupportEnvelopeApprovalText(scope: DecisionSupportEnvelopeScope, locale: 'en' | 'zh' = 'zh'): string {
  if (locale === 'en') {
    const auto = scope.allowAutoActivationWithinEnvelope ? 'allowed' : 'not allowed';
    return (
      `I authorize Sapilume to adjust decision support within envelope ${decisionSupportEnvelopeDigest(scope)}, ` +
      `up to ${scope.maxCadence} cadence and ${scope.maxExpressionDepth} depth; automatic activation is ${auto}.`
    );
  }
  return (
    `我批准 Sapilume 在决策支持包络 ${decisionSupportEnvelopeDigest(scope)} 内，` +
    `至多使用 ${scope.maxCadence} 节奏和 ${scope.maxExpressionDepth} 深度；自动激活${scope.allowAutoActivationWithinEnvelope ? '允许' : '不允许'}。`
  );
}

/** Captures exact USER approval Source and immutable UserControl envelope in one local transaction. */
export class DecisionSupportEnvelopeCommand {
  constructor(
    private readonly dependencies: {
      readonly db: SqliteDatabase;
      readonly owner: DecisionSupportEnvelope;
      readonly sourceEvidence: SourceEvidence;
      readonly dataLifecycle: DataLifecycle;
      readonly settings: P5Settings;
      readonly userId: () => string;
    },
  ) {}

  current(): DecisionSupportAutomationEnvelope | null {
    return this.dependencies.owner.current();
  }

  effectiveScope(): DecisionSupportEnvelopeScope {
    const current = this.current();
    if (current === null || current.revokedAtMs !== null) return DEFAULT_DECISION_SUPPORT_ENVELOPE_SCOPE;
    const span = this.dependencies.sourceEvidence.read({
      mode: 'EXACT_SPANS',
      purpose: 'EXPLICIT_COMMAND',
      evidenceSpanIds: [current.explicitUserApprovalEvidenceRef],
    }).spans[0];
    return span?.role === 'USER' &&
      span.eligibleForCognition &&
      (span.quote === decisionSupportEnvelopeApprovalText(current, 'zh') || span.quote === decisionSupportEnvelopeApprovalText(current, 'en'))
      ? current
      : DEFAULT_DECISION_SUPPORT_ENVELOPE_SCOPE;
  }

  isEnabled(): boolean {
    const settings = this.dependencies.settings.read();
    return settings.p5Enabled && settings.decisionSupportEnabled;
  }

  withinScope(bundle: BehaviorPolicyBundle): boolean {
    if (!this.isEnabled()) return false;
    const component = decisionSupportDelivery(bundle);
    if (component.state !== 'ENABLED') return false;
    const scope = this.effectiveScope();
    return (
      (component.cadence === 'QUIET' || scope.maxCadence === 'NORMAL') && (component.expressionDepth === 'COMPACT' || scope.maxExpressionDepth === 'EXPANDED')
    );
  }

  deriveAuthorization(input: {
    readonly candidateId: string;
    readonly evaluationId: string;
    readonly previousBundle: BehaviorPolicyBundle;
    readonly bundle: BehaviorPolicyBundle;
    readonly expectedEnvelopeGeneration: number;
    readonly expectedEnvelopeDigest: string;
    readonly expectedBudgetRevision: number;
    readonly nowMs: number;
  }): string {
    const envelope = this.current();
    if (
      envelope === null ||
      envelope.revokedAtMs !== null ||
      !this.effectiveScope().allowAutoActivationWithinEnvelope ||
      envelope.generation !== input.expectedEnvelopeGeneration ||
      envelope.approvedPayloadDigest !== input.expectedEnvelopeDigest ||
      envelope.interventionBudgetRevisionRef !== input.expectedBudgetRevision ||
      !this.withinScope(input.bundle) ||
      !changesOnlyTarget(input.previousBundle, input.bundle, 'DECISION_SUPPORT_DELIVERY_V1')
    )
      throw new DecisionSupportEnvelopeConflict();
    const authorizationId = randomUUID();
    const oldBundleDigest = behaviorPolicyDigest(input.previousBundle);
    const payloadDigest = behaviorPolicyDigest(input.bundle);
    const oneFieldDeltaDigest = createHash('sha256')
      .update(
        JSON.stringify({
          before: decisionSupportDelivery(input.previousBundle),
          after: decisionSupportDelivery(input.bundle),
        }),
      )
      .digest('hex');
    this.dependencies.db.run(
      `INSERT INTO uc_behavior_activation_authorizations (
         authorization_id, kind, approval_id, envelope_id, envelope_generation, target,
         candidate_id, evaluation_id, payload_digest, old_bundle_digest,
         one_field_delta_digest, owner_watermarks_json, created_at_ms
       ) VALUES (?, 'AUTOMATION_ENVELOPE_DERIVATION', NULL, ?, ?, 'DECISION_SUPPORT_DELIVERY_V1', ?, ?, ?, ?, ?, ?, ?)`,
      authorizationId,
      envelope.envelopeId,
      envelope.generation,
      input.candidateId,
      input.evaluationId,
      payloadDigest,
      oldBundleDigest,
      oneFieldDeltaDigest,
      JSON.stringify({
        interventionBudgetRevision: envelope.interventionBudgetRevisionRef,
        p5Revision: this.dependencies.settings.read().p5Revision,
        decisionSupportRevision: this.dependencies.settings.read().decisionSupportRevision,
      }),
      input.nowMs,
    );
    return authorizationId;
  }

  authorizationStillValid(authorizationId: string): boolean {
    const row = this.dependencies.db.get<{ envelope_id: string; envelope_generation: number }>(
      `SELECT envelope_id, envelope_generation
       FROM uc_behavior_activation_authorizations
       WHERE authorization_id = ? AND kind = 'AUTOMATION_ENVELOPE_DERIVATION'`,
      authorizationId,
    );
    const current = this.current();
    return (
      row !== undefined &&
      current !== null &&
      current.revokedAtMs === null &&
      current.envelopeId === row.envelope_id &&
      current.generation === row.envelope_generation &&
      this.effectiveScope().allowAutoActivationWithinEnvelope &&
      this.isEnabled()
    );
  }

  approve(raw: ApproveDecisionSupportEnvelope): DecisionSupportAutomationEnvelope {
    const input = ApproveDecisionSupportEnvelopeSchema.parse(raw);
    if (
      input.approvalText !== decisionSupportEnvelopeApprovalText(input.scope, 'zh') &&
      input.approvalText !== decisionSupportEnvelopeApprovalText(input.scope, 'en')
    )
      throw new DecisionSupportEnvelopeConflict();
    return this.dependencies.db.transaction(() => {
      const { owner, sourceEvidence, dataLifecycle, settings } = this.dependencies;
      const userId = this.dependencies.userId();
      const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
      const prior = sourceEvidence.runFeedback.findCommand(userId, input.commandId);
      const current = owner.current();
      if (prior !== null) {
        if (prior.typedKind !== 'PLAIN' || prior.fingerprint !== fingerprint || current?.approvalCommandId !== input.commandId)
          throw new DecisionSupportEnvelopeConflict();
        return current;
      }
      const switches = settings.read();
      if (
        switches.p5Revision !== input.expectedP5Revision ||
        switches.decisionSupportRevision !== input.expectedDecisionSupportRevision ||
        !switches.p5Enabled ||
        !switches.decisionSupportEnabled ||
        (current?.generation ?? 0) !== input.expectedGeneration
      )
        throw new DecisionSupportEnvelopeConflict();
      const sourceId = sourceEvidence.runFeedback.allocateSourceId();
      const scope = exactDataUseScope({ source: sourceId, operation: input.commandId });
      const grant = dataLifecycle.grantUse({ useKind: 'USER_COMMAND_CAPTURE', userId, scope });
      const eligibility = dataLifecycle.checkEligibility({ useKind: 'USER_COMMAND_CAPTURE', userId, scope });
      const matched = dataLifecycle.dataUseGrant(grant.permissionId);
      if (
        matched?.state !== 'granted' ||
        matched.generation !== grant.generation ||
        !dataUseGrantCovers('USER_COMMAND_CAPTURE', matched.scope, scope) ||
        eligibility.generation !== grant.generation ||
        !eligibility.matchedGrants.some((candidate) => candidate.permissionId === grant.permissionId) ||
        dataLifecycle.deletionBarrierFor('source', sourceId) !== null
      )
        throw new DecisionSupportEnvelopeConflict();
      const saved = sourceEvidence.runFeedback.record({
        sourceId,
        userId,
        commandId: input.commandId,
        text: input.approvalText,
        permissionGeneration: grant.generation,
        fingerprint,
      });
      const span = sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'EXPLICIT_COMMAND', evidenceSpanIds: [saved.record.evidenceSpanId] }).spans[0];
      if (span?.role !== 'USER' || !span.eligibleForCognition || span.quote !== input.approvalText) throw new DecisionSupportEnvelopeConflict();
      return owner.approve({
        scope: input.scope,
        commandId: input.commandId,
        evidenceSpanId: saved.record.evidenceSpanId,
        expectedGeneration: input.expectedGeneration,
        nowMs: Date.now(),
      });
    });
  }

  revoke(expectedGeneration: number): DecisionSupportAutomationEnvelope {
    return this.dependencies.db.transaction(() => this.dependencies.owner.revoke(expectedGeneration, Date.now()));
  }
}
