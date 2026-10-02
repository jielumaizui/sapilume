import { randomUUID, createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import { exactDataUseScope, dataUseGrantCovers } from '../data-lifecycle/data-lifecycle-contract.js';
import { autonomyModelSelected, autonomySourceSelected } from '../user-control/autonomy-envelope.js';
import { EvolutionCapability } from './evolution-capability.js';
import { EvolutionCommandConflict } from './evolution-comparison.js';
import { BUILTIN_LEARNING_METHOD } from './learning-method-ref.js';
import type { LearningMethodRef } from './learning-method-contract.js';
import { learningMethodContractCurrent } from './learning-method-protocol.js';
import { LEARNING_METHOD_SLOT } from './evolution-slot.js';

export const LearningMethodActivationCommandSchema = z
  .object({ commandId: z.string().min(1).max(128), evaluationId: z.string().uuid(), expectedSlotRevision: z.number().int().nonnegative() })
  .strict();
export const LearningMethodRollbackCommandSchema = z
  .object({ commandId: z.string().min(1).max(128), expectedSlotRevision: z.number().int().nonnegative() })
  .strict();

/** Learner activation shares EV's slot CAS and UC's approval owner. Task slots are independent. */
export class EvolutionLearningMethod extends EvolutionCapability {
  private qualifiedLearningMethod(evaluationId: string) {
    const subject = this.repository.learningMethodActivationSubject(this.userId, evaluationId),
      context = this.capabilityPolicy;
    if (
      subject === null ||
      context === undefined ||
      !learningMethodContractCurrent(subject.protocol) ||
      subject.protocol.runtimeDigest !== context.runtimeDigest() ||
      subject.protocol.schemaVersion !== context.schemaVersion() ||
      canonicalJsonScj1(subject.protocol.model) !== canonicalJsonScj1(context.modelSnapshot())
    )
      return null;
    for (const ref of this.repository.evaluationDependencies(evaluationId))
      if (ref.owner === 'SE' && ref.refKind === 'SOURCE' && !this.sourceEvidence.isSourceRevisionAvailable(ref.refId, ref.refGeneration)) return null;
    return subject;
  }
  private learningMethodPermission(authorizationId: string, subject: NonNullable<ReturnType<EvolutionLearningMethod['qualifiedLearningMethod']>>) {
    const permission = this.repository.capabilityUsePermission(authorizationId, subject.revision.revisionId, subject.protocol.evaluationId, subject.digest),
      grant = permission === null ? null : this.dataLifecycle.dataUseGrant(permission.permissionId);
    return grant?.state === 'granted' &&
      grant.userId === this.userId &&
      grant.generation === permission?.permissionGeneration &&
      grant.useKind === 'CAPABILITY_EXECUTION' &&
      dataUseGrantCovers('CAPABILITY_EXECUTION', grant.scope, exactDataUseScope({ operation: authorizationId, source: subject.digest }))
      ? permission
      : null;
  }
  currentLearningMethodRef(): LearningMethodRef {
    const programme = this.repository.findProgramme(this.userId);
    if (programme === null || !programme.canUseValidated) return BUILTIN_LEARNING_METHOD;
    const slot = this.repository.policyState(programme.programmeId, LEARNING_METHOD_SLOT);
    const subject = slot.activeEvaluationId === null ? null : this.qualifiedLearningMethod(slot.activeEvaluationId);
    if (
      slot.state !== 'ACTIVE' ||
      subject === null ||
      slot.activeCandidateId !== subject.revision.revisionId ||
      slot.activeAuthorizationId === null ||
      this.learningMethodPermission(slot.activeAuthorizationId, subject) === null
    )
      return BUILTIN_LEARNING_METHOD;
    return { kind: 'LEARNED', capabilityRevisionId: subject.revision.revisionId, digest: subject.digest };
  }
  learningMethodStatus() {
    const programme = this.repository.findProgramme(this.userId),
      currentMethod = this.currentLearningMethodRef(),
      slot = programme === null ? null : this.repository.policyState(programme.programmeId, LEARNING_METHOD_SLOT),
      subject = slot?.activeEvaluationId == null ? null : this.qualifiedLearningMethod(slot.activeEvaluationId);
    return {
      currentMethod,
      slotRevision: slot?.revision ?? 0,
      title: currentMethod.kind === 'LEARNED' ? (subject?.revision.specification.title ?? null) : null,
    };
  }
  rollbackLearningMethod(raw: z.infer<typeof LearningMethodRollbackCommandSchema>) {
    const input = LearningMethodRollbackCommandSchema.parse(raw),
      fingerprint = createHash('sha256').update(canonicalJsonScj1(input)).digest('hex');
    return this.repository.transact(() => {
      const receipt = this.repository.commandReceipt(input.commandId);
      if (receipt !== null) {
        if (receipt.kind !== 'LEARNING_METHOD_ROLLBACK' || receipt.fingerprint !== fingerprint || receipt.resultRef === null)
          throw new EvolutionCommandConflict();
        return JSON.parse(receipt.resultRef) as { slotRevision: number; currentMethod: LearningMethodRef };
      }
      const programme = this.repository.findProgramme(this.userId);
      if (programme === null) throw new EvolutionCommandConflict();
      const slot = this.repository.policyState(programme.programmeId, LEARNING_METHOD_SLOT);
      if (slot.activeEvaluationId === null || slot.revision !== input.expectedSlotRevision) throw new EvolutionCommandConflict();
      const subject = slot.previousEvaluationId === null ? null : this.qualifiedLearningMethod(slot.previousEvaluationId),
        previous =
          subject !== null &&
          slot.previousCandidateId === subject.revision.revisionId &&
          slot.previousAuthorizationId !== null &&
          this.learningMethodPermission(slot.previousAuthorizationId, subject) !== null
            ? {
                candidateId: subject.revision.revisionId,
                evaluationId: subject.protocol.evaluationId,
                approvalId: slot.previousApprovalId,
                authorizationId: slot.previousAuthorizationId,
              }
            : null;
      if (
        this.repository.rollbackPolicy({
          slot: LEARNING_METHOD_SLOT,
          programmeId: programme.programmeId,
          expectedEvaluationId: slot.activeEvaluationId,
          previous,
          reasonCode: 'USER_ROLLBACK',
          nowMs: Date.now(),
        }) === 'STALE'
      )
        throw new EvolutionCommandConflict();
      const { title: _, ...result } = this.learningMethodStatus();
      const resultRef = canonicalJsonScj1(result);
      this.repository.recordCommand({
        commandId: input.commandId,
        programmeId: programme.programmeId,
        kind: 'LEARNING_METHOD_ROLLBACK',
        fingerprint,
        resultRef,
        nowMs: Date.now(),
      });
      return JSON.parse(resultRef) as typeof result;
    });
  }
  private reconcileLearningMethod(): void {
    const programme = this.repository.findProgramme(this.userId);
    if (programme === null) return;
    const slot = this.repository.policyState(programme.programmeId, LEARNING_METHOD_SLOT);
    const active = slot.activeEvaluationId === null ? null : this.qualifiedLearningMethod(slot.activeEvaluationId);
    if (
      slot.state === 'BASELINE' ||
      (programme.canUseValidated &&
        active !== null &&
        slot.activeCandidateId === active.revision.revisionId &&
        slot.activeAuthorizationId !== null &&
        this.learningMethodPermission(slot.activeAuthorizationId, active))
    )
      return;
    const prior = slot.previousEvaluationId === null ? null : this.qualifiedLearningMethod(slot.previousEvaluationId),
      previous =
        programme.canUseValidated &&
        prior !== null &&
        slot.previousCandidateId === prior.revision.revisionId &&
        slot.previousAuthorizationId !== null &&
        this.learningMethodPermission(slot.previousAuthorizationId, prior) !== null
          ? {
              candidateId: prior.revision.revisionId,
              evaluationId: prior.protocol.evaluationId,
              approvalId: slot.previousApprovalId,
              authorizationId: slot.previousAuthorizationId,
            }
          : null;
    if (slot.activeEvaluationId !== null)
      this.repository.rollbackPolicy({
        slot: LEARNING_METHOD_SLOT,
        programmeId: programme.programmeId,
        expectedEvaluationId: slot.activeEvaluationId,
        previous,
        reasonCode: 'LEARNING_METHOD_ACTIVE_DEPENDENCY_CHANGED',
        nowMs: Date.now(),
      });
  }
  override claimDue(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    this.repository.transact(() => this.reconcileLearningMethod());
    return super.claimDue(nowMs, limit);
  }
  override recoverExpiredClaims(nowMs: number): number {
    this.repository.transact(() => this.reconcileLearningMethod());
    return super.recoverExpiredClaims(nowMs);
  }
  learningMethodActivationView(evaluationId: string) {
    const subject = this.qualifiedLearningMethod(evaluationId),
      programme = this.repository.findProgramme(this.userId);
    if (subject === null || programme === null || !programme.canUseValidated) return null;
    const slot = this.repository.policyState(programme.programmeId, LEARNING_METHOD_SLOT);
    return {
      candidateId: subject.revision.revisionId,
      evaluationId,
      title: subject.revision.specification.title,
      slotRevision: slot.revision,
      active: slot.state === 'ACTIVE' && slot.activeEvaluationId === evaluationId,
      validUntilMs: subject.protocol.validUntilMs,
    };
  }
  activateQualifiedLearningMethod(evaluationId: string): boolean {
    const policy = this.capabilityPolicy?.autonomy.readEffective(),
      view = this.learningMethodActivationView(evaluationId);
    if (
      policy === undefined ||
      !policy.canLearn ||
      !policy.envelope?.automaticActivation ||
      !policy.envelope.capabilityLearning ||
      view === null ||
      view.active
    )
      return false;
    this.activateLearningMethod(
      view.candidateId,
      { commandId: `learner-auto:${evaluationId}:${policy.revision}`, evaluationId, expectedSlotRevision: view.slotRevision },
      policy.revision,
    );
    return true;
  }
  activateLearningMethod(candidateId: string, raw: z.infer<typeof LearningMethodActivationCommandSchema>, autonomyRevision?: number) {
    const input = LearningMethodActivationCommandSchema.parse(raw),
      fingerprint = createHash('sha256')
        .update(canonicalJsonScj1({ candidateId, ...input, ...(autonomyRevision === undefined ? {} : { autonomyRevision }) }))
        .digest('hex');
    return this.repository.transact(() => {
      const prior = this.repository.commandReceipt(input.commandId);
      if (prior !== null) {
        if (prior.kind !== 'LEARNING_METHOD_ACTIVATE' || prior.fingerprint !== fingerprint || prior.resultRef === null) throw new EvolutionCommandConflict();
        return JSON.parse(prior.resultRef) as { candidateId: string; evaluationId: string; slotRevision: number };
      }
      const subject = this.qualifiedLearningMethod(input.evaluationId),
        programme = this.repository.findProgramme(this.userId),
        policy = this.capabilityPolicy?.autonomy.readEffective();
      if (
        subject === null ||
        subject.revision.revisionId !== candidateId ||
        programme?.programmeId !== subject.programmeId ||
        !programme.canUseValidated ||
        this.repository.policyState(programme.programmeId, LEARNING_METHOD_SLOT).revision !== input.expectedSlotRevision ||
        (policy?.envelope != null &&
          (!policy.envelope.capabilityLearning ||
            !autonomyModelSelected(policy.envelope, subject.protocol.model.profileId, subject.protocol.model.profileGeneration, 'CAPABILITY_BUILD') ||
            this.repository.capabilitySourceRefs(candidateId).some((ref) => !autonomySourceSelected(policy.envelope!, ref.sourceId))))
      )
        throw new EvolutionCommandConflict();
      const authorizationId = randomUUID(),
        nowMs = Date.now(),
        grant = this.dataLifecycle.grantUse({
          useKind: 'CAPABILITY_EXECUTION',
          userId: this.userId,
          scope: exactDataUseScope({ operation: authorizationId, source: subject.digest }),
        });
      if (autonomyRevision !== undefined)
        this.approvals.authorizeAutonomy({
          target: 'LEARNING_METHOD_V1',
          authorizationId,
          candidateId,
          evaluationId: input.evaluationId,
          payloadDigest: subject.digest,
          expectedAutonomyRevision: autonomyRevision,
          permissionId: grant.permissionId,
          permissionGeneration: grant.generation,
          nowMs,
        });
      else {
        const approval = {
          approvalId: authorizationId,
          commandId: input.commandId,
          userId: this.userId,
          candidateId,
          evaluationId: input.evaluationId,
          payloadDigest: subject.digest,
          expectedRevisionsJson: canonicalJsonScj1({
            slot: input.expectedSlotRevision,
            evaluation: subject.evaluationRevision,
            permissionId: grant.permissionId,
            permissionGeneration: grant.generation,
          }),
          previousRefJson: canonicalJsonScj1(LEARNING_METHOD_SLOT),
          approvedAtMs: nowMs,
        };
        this.approvals.record(approval);
        this.approvals.authorizeManual(approval, authorizationId);
      }
      const slotRevision = this.repository.activatePolicy({
        slot: LEARNING_METHOD_SLOT,
        programmeId: subject.programmeId,
        expectedPolicyRevision: input.expectedSlotRevision,
        candidateId,
        evaluationId: input.evaluationId,
        contextQaEvaluationId: null,
        approvalId: autonomyRevision === undefined ? authorizationId : null,
        authorizationId,
        nowMs,
      });
      const result = { candidateId, evaluationId: input.evaluationId, slotRevision };
      this.repository.recordCommand({
        commandId: input.commandId,
        programmeId: subject.programmeId,
        kind: 'LEARNING_METHOD_ACTIVATE',
        fingerprint,
        resultRef: canonicalJsonScj1(result),
        nowMs,
      });
      return result;
    });
  }
}
