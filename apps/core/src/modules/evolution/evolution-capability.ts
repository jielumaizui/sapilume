import { createHash, randomUUID } from 'node:crypto';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import type { FrozenActionExecution } from '../action/action-persistence-port.js';
import { dataUseGrantCovers, exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import { autonomyModelSelected, autonomySourceSelected } from '../user-control/autonomy-envelope.js';
import { CAPABILITY_PROTOCOL_PROMPT_VERSION, CAPABILITY_SELECTOR_VERSION } from './capability-evaluation-protocol.js';
import { type CapabilityDependencyRef, capabilityApplicabilityDescription, capabilityDigest, matchesJsonSchema } from './capability-revision.js';
import { type CapabilityActivationCommand, CapabilityActivationCommandSchema, type CapabilityActivationSubject } from './evolution-capability-contract.js';
import { EvolutionCommandConflict } from './evolution-comparison.js';
import { EvolutionDecisionSupport } from './evolution-decision-support.js';

/** Capability subjects use the original EV lifecycle and the original UC approval owner. */
export class EvolutionCapability extends EvolutionDecisionSupport {
  private automaticLearning: (() => void) | null = null;
  attachCapabilityLearning(consumer: () => void): void {
    if (this.automaticLearning !== null) throw new Error('CAPABILITY_LEARNING_ALREADY_BOUND');
    this.automaticLearning = consumer;
  }
  override scanFeedback(nowMs: number, freezeEvaluation = true) {
    const result = super.scanFeedback(nowMs, freezeEvaluation);
    if (freezeEvaluation && result.state === 'SCANNED') {
      this.automaticLearning?.();
      for (const row of this.repository.listCapabilityEvaluations(this.userId, null, 12, false)) this.activateQualifiedCapability(row.evaluationId);
    }
    return result;
  }
  override recoverExpiredClaims(nowMs: number): number {
    const recovered = super.recoverExpiredClaims(nowMs);
    this.reconcileCapabilitySlots(nowMs);
    return recovered;
  }

  override claimDue(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    this.reconcileCapabilitySlots(nowMs);
    return super.claimDue(nowMs, limit);
  }

  private reconcileCapabilitySlots(nowMs: number): void {
    this.repository.transact(() => {
      const programme = this.repository.findProgramme(this.userId),
        context = this.capabilityPolicy;
      if (programme === null || context === undefined) return;
      for (const choice of context.choices.read().choices) {
        const slot = { kind: 'TASK_CAPABILITY' as const, id: choice.capabilityId };
        const policy = this.repository.policyState(programme.programmeId, slot);
        if (policy.state === 'BASELINE' || policy.activeEvaluationId === null || this.qualifiedCapability(policy.activeEvaluationId) !== null) continue;
        const prior = policy.previousEvaluationId === null ? null : this.qualifiedCapability(policy.previousEvaluationId);
        const validPrevious =
          prior !== null &&
          prior.revision.capabilityId === choice.capabilityId &&
          prior.revision.revisionId === policy.previousCandidateId &&
          policy.previousAuthorizationId !== null &&
          this.usePermission(policy.previousAuthorizationId, prior.revision.revisionId, prior.protocol.evaluationId, prior.digest) !== null;
        const previous = validPrevious
          ? {
              candidateId: prior.revision.revisionId,
              evaluationId: prior.protocol.evaluationId,
              approvalId: policy.previousApprovalId,
              authorizationId: policy.previousAuthorizationId,
            }
          : null;
        const state = this.repository.rollbackPolicy({
          slot,
          programmeId: programme.programmeId,
          expectedEvaluationId: policy.activeEvaluationId,
          problemClass: prior?.protocol.problemClass ?? 'CHANGE_EXPLANATION_V1',
          previous,
          reasonCode: previous === null ? 'CAPABILITY_PREVIOUS_NOT_ACTIVATABLE' : 'CAPABILITY_ACTIVE_DEPENDENCY_CHANGED',
          nowMs,
        });
        if (state === 'STALE') throw new EvolutionCommandConflict();
        if (previous !== null)
          context.choices.choose(
            { ...choice, candidateId: previous.candidateId, evaluationId: previous.evaluationId, authorizationId: previous.authorizationId! },
            context.choices.read().revision,
          );
      }
    });
  }

  private qualificationCurrent(evaluationId: string, acceptedStep = false): CapabilityActivationSubject | null {
    const subject = this.repository.capabilityActivationSubject(this.userId, evaluationId);
    const context = this.capabilityPolicy;
    if (
      subject === null ||
      context === undefined ||
      (!acceptedStep &&
        (subject.protocol.runtimeDigest !== context.runtimeDigest() ||
          subject.protocol.schemaVersion !== context.schemaVersion() ||
          subject.protocol.selectorVersion !== CAPABILITY_SELECTOR_VERSION ||
          subject.protocol.promptVersion !== CAPABILITY_PROTOCOL_PROMPT_VERSION ||
          canonicalJsonScj1(subject.protocol.model) !== canonicalJsonScj1(context.modelSnapshot()) ||
          !this.repository.capabilityEpisodeDependenciesCurrent(evaluationId)))
    )
      return null;
    for (const dependency of this.repository.evaluationDependencies(evaluationId)) {
      if (
        dependency.owner === 'SE' &&
        dependency.refKind === 'SOURCE' &&
        !this.sourceEvidence.isSourceRevisionAvailable(dependency.refId, dependency.refGeneration)
      )
        return null;
    }
    return subject;
  }

  protected qualifiedCapability(evaluationId: string, acceptedStep = false): CapabilityActivationSubject | null {
    const subject = this.qualificationCurrent(evaluationId, acceptedStep);
    if (subject === null) return null;
    for (const ref of subject.revision.specification.dependencies ?? []) {
      const childId = this.repository.capabilityEvaluationForRevision(this.userId, ref.revisionId);
      const child = childId === null ? null : this.qualificationCurrent(childId, acceptedStep);
      if (
        child === null ||
        child.revision.revisionId === subject.revision.revisionId ||
        child.revision.capabilityId !== ref.capabilityId ||
        child.digest !== ref.digest ||
        (child.revision.specification.dependencies?.length ?? 0) !== 0
      )
        return null;
    }
    return subject;
  }

  taskCapabilityDependency(execution: FrozenActionExecution, ref: CapabilityDependencyRef, acceptedStep = false) {
    const parent = this.pinnedTaskCapability(execution, acceptedStep);
    if (parent === null || !parent.specification.dependencies?.some((item) => canonicalJsonScj1(item) === canonicalJsonScj1(ref))) return null;
    const evaluationId = this.repository.capabilityEvaluationForRevision(this.userId, ref.revisionId);
    const child = evaluationId === null ? null : this.qualificationCurrent(evaluationId, acceptedStep)?.revision;
    return child != null &&
      child.capabilityId === ref.capabilityId &&
      capabilityDigest(child) === ref.digest &&
      (child.specification.dependencies?.length ?? 0) === 0
      ? child
      : null;
  }

  selectTaskCapabilityCandidate(input: unknown, capabilityId?: string, problemClass?: import('../cognition/problem-thread.js').ProblemClass) {
    if (capabilityId === undefined && problemClass !== 'CHANGE_EXPLANATION_V1') return null;
    if (!(this.repository.findProgramme(this.userId)?.canUseValidated ?? false)) return null;
    this.reconcileCapabilitySlots(Date.now());
    const choices = this.capabilityPolicy?.choices.read().choices ?? [];
    const candidates = this.repository.activeCapabilityLibrary(this.userId);
    for (const item of candidates) {
      if (capabilityId !== undefined && item.capabilityId !== capabilityId) continue;
      const choice = choices.find((entry) => entry.capabilityId === item.capabilityId && entry.candidateId === item.revisionId);
      if (choice === undefined) continue;
      const subject = this.qualifiedCapability(choice.evaluationId);
      const permission = this.usePermission(choice.authorizationId, item.revisionId, choice.evaluationId, item.digest);
      const spec = subject?.revision.specification;
      if (
        subject !== null &&
        spec !== undefined &&
        permission !== null &&
        spec.problemClass === (capabilityId === undefined ? problemClass : 'CHANGE_EXPLANATION_V1') &&
        matchesJsonSchema(input, spec.inputSchema)
      )
        return {
          revision: subject.revision,
          lineageRefs: this.taskCapabilitySourceRefs(subject.revision.revisionId),
          binding: { evaluationId: choice.evaluationId, authorizationId: choice.authorizationId, ...permission },
        };
    }
    return null;
  }

  private usePermission(authorizationId: string, candidateId: string, evaluationId: string, digest: string) {
    const envelope = this.capabilityPolicy?.autonomy.readEffective().envelope;
    if (
      envelope != null &&
      (!envelope.useQualifiedCapabilities || this.taskCapabilitySourceRefs(candidateId).some((ref) => !autonomySourceSelected(envelope, ref.sourceId)))
    )
      return null;
    const permission = this.repository.capabilityUsePermission(authorizationId, candidateId, evaluationId, digest);
    const grant = permission === null ? null : this.dataLifecycle.dataUseGrant(permission.permissionId);
    if (
      grant?.state !== 'granted' ||
      grant.useKind !== 'CAPABILITY_EXECUTION' ||
      grant.userId !== this.userId ||
      grant.generation !== permission?.permissionGeneration ||
      !dataUseGrantCovers('CAPABILITY_EXECUTION', grant.scope, exactDataUseScope({ operation: authorizationId, source: digest }))
    )
      return null;
    return permission;
  }

  pinnedTaskCapability(execution: FrozenActionExecution, acceptedStep = false) {
    const binding = execution.initialCut.capabilityUse;
    if (execution.purpose !== 'TASK' || binding === undefined || execution.capabilityRevisionId === null) return null;
    const subject = this.qualifiedCapability(binding.evaluationId, acceptedStep);
    if (subject?.revision.revisionId !== execution.capabilityRevisionId || subject.digest !== execution.methodDigest) return null;
    if (
      !acceptedStep &&
      (!(this.repository.findProgramme(this.userId)?.canUseValidated ?? false) ||
        !this.capabilityPolicy?.choices.read().choices.some((item) => item.capabilityId === subject.revision.capabilityId) ||
        canonicalJsonScj1(this.usePermission(binding.authorizationId, subject.revision.revisionId, binding.evaluationId, subject.digest)) !==
          canonicalJsonScj1({ permissionId: binding.permissionId, permissionGeneration: binding.permissionGeneration }))
    )
      return null;
    return subject.revision;
  }

  taskCapabilitySourceRefs(revisionId: string) {
    const refs = new Map(this.repository.capabilitySourceRefs(revisionId).map((ref) => [ref.evidenceSpanId, ref]));
    const evaluationId = this.repository.capabilityEvaluationForRevision(this.userId, revisionId);
    const parent = evaluationId === null ? null : this.repository.capabilityActivationSubject(this.userId, evaluationId);
    for (const child of parent?.revision.specification.dependencies ?? []) {
      for (const ref of this.repository.capabilitySourceRefs(child.revisionId)) refs.set(ref.evidenceSpanId, ref);
    }
    return [...refs.values()];
  }

  capabilityActivationView(evaluationId: string) {
    const subject = this.repository.capabilityActivationSubject(this.userId, evaluationId);
    if (subject === null || this.capabilityPolicy === undefined) return null;
    const slotRevision = this.repository.capabilitySlotRevision(subject.programmeId, subject.revision.capabilityId);
    const slot = slotRevision === 0 ? null : this.repository.policyState(subject.programmeId, { kind: 'TASK_CAPABILITY', id: subject.revision.capabilityId });
    const active = slot?.state === 'ACTIVE' && slot.activeCandidateId === subject.revision.revisionId;
    const choice = this.capabilityPolicy.choices
      .read()
      .choices.find((item) => item.capabilityId === subject.revision.capabilityId && item.candidateId === subject.revision.revisionId);
    const usable =
      active &&
      choice !== undefined &&
      this.qualifiedCapability(evaluationId) !== null &&
      (this.repository.findProgramme(this.userId)?.canUseValidated ?? false) &&
      this.usePermission(choice.authorizationId, subject.revision.revisionId, evaluationId, subject.digest) !== null;
    return {
      candidateId: subject.revision.revisionId,
      capabilityId: subject.revision.capabilityId,
      evaluationId,
      title: subject.revision.specification.title,
      problemClass: subject.protocol.problemClass,
      applicability: capabilityApplicabilityDescription(subject.revision.specification.applicability),
      slotRevision,
      ucChoiceRevision: this.capabilityPolicy.choices.read().revision,
      active,
      usable,
      canActivate: !active && this.qualifiedCapability(evaluationId) !== null && (this.repository.findProgramme(this.userId)?.canUseValidated ?? false),
      validUntilMs: subject.protocol.validUntilMs,
    };
  }

  listCapabilities(after: { createdAtMs: number; evaluationId: string } | null, limit: number, activeOnly = false) {
    const rows = this.repository.listCapabilityEvaluations(this.userId, after, limit + 1, activeOnly);
    const last = rows.length > limit ? rows[limit - 1]! : null;
    return {
      items: rows.slice(0, limit).map((row) => ({ evaluationId: row.evaluationId, capability: this.capabilityActivationView(row.evaluationId) })),
      nextCursor: last === null ? null : last,
    };
  }

  override evaluationDetail(evaluationId: string, afterOrdinal: number, limit = 5) {
    const detail = super.evaluationDetail(evaluationId, afterOrdinal, limit);
    return detail === null ? null : { ...detail, capability: this.capabilityActivationView(evaluationId) };
  }

  activateCapability(candidateId: string, raw: CapabilityActivationCommand) {
    return this.activateCapabilityWithChoice(candidateId, raw);
  }

  activateQualifiedCapability(evaluationId: string): boolean {
    return this.repository.transact(() => {
      const context = this.capabilityPolicy,
        policy = context?.autonomy.readEffective(),
        subject = this.qualifiedCapability(evaluationId);
      if (
        context === undefined ||
        policy === undefined ||
        !policy.canLearn ||
        !policy.envelope?.automaticActivation ||
        !policy.envelope.capabilityLearning ||
        !policy.envelope.useQualifiedCapabilities ||
        subject === null ||
        !autonomyModelSelected(policy.envelope, subject.protocol.model.profileId, subject.protocol.model.profileGeneration, 'CAPABILITY_BUILD') ||
        this.taskCapabilitySourceRefs(subject.revision.revisionId).some((ref) => !autonomySourceSelected(policy.envelope!, ref.sourceId))
      )
        return false;
      const slotRevision = this.repository.capabilitySlotRevision(subject.programmeId, subject.revision.capabilityId);
      const slot = slotRevision === 0 ? null : this.repository.policyState(subject.programmeId, { kind: 'TASK_CAPABILITY', id: subject.revision.capabilityId });
      if (slot?.state === 'ACTIVE' && slot.activeCandidateId === subject.revision.revisionId) return false;
      try {
        this.activateCapabilityWithChoice(
          subject.revision.revisionId,
          {
            commandId: `auto:${evaluationId}:${policy.revision}`,
            evaluationId,
            expectedSlotRevision: slotRevision,
            expectedUcChoiceRevision: context.choices.read().revision,
          },
          policy.revision,
        );
        return true;
      } catch (error) {
        if (
          error instanceof EvolutionCommandConflict ||
          (error instanceof Error &&
            ['CAPABILITY_ACTIVATION_PRIMARY_CONFLICT', 'CAPABILITY_ACTIVATION_CAPACITY', 'AUTONOMY_ACTIVATION_SCOPE_CHANGED'].includes(error.message))
        )
          return false;
        throw error;
      }
    });
  }

  private activateCapabilityWithChoice(candidateId: string, raw: CapabilityActivationCommand, autonomyRevision?: number) {
    const input = CapabilityActivationCommandSchema.parse(raw);
    const fingerprint = createHash('sha256')
      .update(canonicalJsonScj1({ candidateId, ...input, ...(autonomyRevision === undefined ? {} : { autonomyRevision }) }))
      .digest('hex');
    return this.repository.transact(() => {
      const previous = this.repository.commandReceipt(input.commandId);
      if (previous !== null) {
        if (previous.kind !== 'CAPABILITY_ACTIVATE' || previous.fingerprint !== fingerprint || previous.resultRef === null)
          throw new EvolutionCommandConflict();
        return JSON.parse(previous.resultRef) as {
          candidateId: string;
          capabilityId: string;
          evaluationId: string;
          slotRevision: number;
          ucChoiceRevision: number;
        };
      }
      const subject = this.qualifiedCapability(input.evaluationId);
      const context = this.capabilityPolicy;
      const programme = this.repository.findProgramme(this.userId);
      if (
        subject === null ||
        context === undefined ||
        programme?.programmeId !== subject.programmeId ||
        !programme.canUseValidated ||
        subject.revision.revisionId !== candidateId ||
        this.repository.capabilitySlotRevision(subject.programmeId, subject.revision.capabilityId) !== input.expectedSlotRevision ||
        context.choices.read().revision !== input.expectedUcChoiceRevision
      )
        throw new EvolutionCommandConflict();
      const nowMs = Date.now(),
        authorizationId = randomUUID();
      const scope = exactDataUseScope({ operation: authorizationId, source: subject.digest });
      const permission = this.dataLifecycle.grantUse({ useKind: 'CAPABILITY_EXECUTION', userId: this.userId, scope });
      const grant = this.dataLifecycle.dataUseGrant(permission.permissionId);
      const eligible = this.dataLifecycle.checkEligibility({ useKind: 'CAPABILITY_EXECUTION', userId: this.userId, scope });
      if (
        grant?.state !== 'granted' ||
        grant.generation !== permission.generation ||
        !dataUseGrantCovers('CAPABILITY_EXECUTION', grant.scope, scope) ||
        !eligible.matchedGrants.some((item) => item.permissionId === grant.permissionId)
      )
        throw new EvolutionCommandConflict();
      if (autonomyRevision !== undefined)
        this.approvals.authorizeAutonomy({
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
            choice: input.expectedUcChoiceRevision,
            evaluation: subject.evaluationRevision,
            permissionId: grant.permissionId,
            permissionGeneration: grant.generation,
          }),
          previousRefJson: canonicalJsonScj1({ slotKind: 'TASK_CAPABILITY', slotId: subject.revision.capabilityId }),
          approvedAtMs: nowMs,
        };
        this.approvals.record(approval);
        this.approvals.authorizeManual(approval, authorizationId);
      }
      const ucChoiceRevision = context.choices.choose(
        { capabilityId: subject.revision.capabilityId, candidateId, evaluationId: input.evaluationId, authorizationId, purpose: 'TASK' },
        input.expectedUcChoiceRevision,
      );
      const slotRevision = this.repository.activatePolicy({
        programmeId: subject.programmeId,
        slot: { kind: 'TASK_CAPABILITY', id: subject.revision.capabilityId },
        problemClass: subject.protocol.problemClass,
        expectedPolicyRevision: input.expectedSlotRevision,
        candidateId,
        evaluationId: input.evaluationId,
        contextQaEvaluationId: null,
        approvalId: autonomyRevision === undefined ? authorizationId : null,
        authorizationId,
        nowMs,
      });
      const result = { candidateId, capabilityId: subject.revision.capabilityId, evaluationId: input.evaluationId, slotRevision, ucChoiceRevision };
      this.repository.recordCommand({
        commandId: input.commandId,
        programmeId: subject.programmeId,
        kind: 'CAPABILITY_ACTIVATE',
        fingerprint,
        resultRef: canonicalJsonScj1(result),
        nowMs,
      });
      return result;
    });
  }
}
