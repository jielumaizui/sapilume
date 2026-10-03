import { createHash, randomUUID } from 'node:crypto';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { OwnerWorkClaim, OwnerWorkParticipant } from '../../support/durable-work/owner-work-contract.js';
import type { ActionMethodPort } from '../action/action-method-port.js';
import type { FrozenActionExecution } from '../action/action-persistence-port.js';
import type { ProblemSourceRef, ProblemThread } from '../cognition/problem-thread.js';
import type { DataLifecycle } from '../data-lifecycle/data-lifecycle.js';
import { dataUseGrantCovers, exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import type { SourceEvidence } from '../source-evidence/source-evidence.js';
import { autonomyModelSelected, autonomySourceSelected } from '../user-control/autonomy-envelope.js';
import type { AutonomyPolicy } from '../user-control/autonomy-policy.js';
import { CapabilityCandidateProducer } from './capability-candidate-producer.js';
import { LearningMethodExecution } from './learning-method-execution.js';
import type { CapabilityEvaluation } from './capability-evaluation.js';
import type { CapabilityGap } from './capability-gap.js';
import type { CapabilityBuildAccess, CapabilityBuildSnapshot } from './capability-build-model.js';
import {
  type CapabilityLearningCommand,
  CapabilityLearningCommandSchema,
  capabilityLearningFailureCode,
  type CapabilityLearningRepository,
  type LearningAttempt,
} from './capability-learning-contract.js';
import { type CapabilityDependencyRef, type CapabilityRevision, capabilityDigest } from './capability-revision.js';
import { evolutionBudgetWaitReason } from './evolution-model-attempt-persistence-contract.js';
import { isCurrentBuiltinLearner } from './learning-method-ref.js';
import type { LearningMethodRef } from './learning-method-contract.js';
import type { LearningMethodEvaluation } from './learning-method-evaluation.js';
import { validateLearningMethodFacts } from './learning-method-facts.js';
import { learningMethodSequence, type LearningMethodProtocol } from './learning-method-protocol.js';
import { type ProductChangeContinuation, ProductChangeContinuationSchema } from './product-change-proposal.js';

export interface CapabilityLearningDependencies {
  readonly repository: CapabilityLearningRepository;
  readonly evaluation: CapabilityEvaluation;
  readonly learningMethods: LearningMethodEvaluation;
  readonly currentMethod: () => LearningMethodRef;
  readonly sourceEvidence: SourceEvidence;
  readonly dataLifecycle: DataLifecycle;
  readonly userId: () => string;
  readonly cancelExecution: (executionId: string) => void;
  readonly learningEnabled: () => boolean;
  readonly autonomy: AutonomyPolicy;
  readonly findProblem: (id: string, userId: string) => ProblemThread | null;
  readonly problemRefs: (id: string) => readonly (ProblemSourceRef & { readonly sourceGeneration: number })[];
  readonly modelSnapshot: () => CapabilityBuildSnapshot | null;
  readonly resolveModel: (snapshot: CapabilityBuildSnapshot, sourceIds: readonly string[]) => Promise<CapabilityBuildAccess>;
  readonly modelSourcesAllowed: (snapshot: CapabilityBuildSnapshot, sourceIds: readonly string[]) => boolean;
}

/** Explicit requests build unqualified EV revisions; their training permit never grants production activation. */
export class CapabilityLearning implements OwnerWorkParticipant {
  readonly participantId = 'evolution-capability-build';
  readonly lane = 'MODEL' as const;
  private readonly producer: CapabilityCandidateProducer;
  readonly learner: LearningMethodExecution;
  constructor(private readonly dependencies: CapabilityLearningDependencies) {
    this.producer = new CapabilityCandidateProducer({
      ...dependencies,
      evidence: (attempt, accepted) => this.evidence(attempt, accepted),
      availableCapabilities: (id, snapshot) => this.availableCapabilities(id, snapshot),
      revise: (id, code) => this.revise(id, code),
    });
    this.learner = new LearningMethodExecution({ ...dependencies, producer: this.producer, current: (execution) => this.currentTraining(execution) });
  }

  startAutomatic(gap: CapabilityGap | null): void {
    const { repository, autonomy } = this.dependencies,
      policy = autonomy.readEffective();
    if (
      gap === null ||
      gap.state !== 'READY' ||
      gap.nextStep !== 'BUILD_METHOD' ||
      gap.candidateCount !== 0 ||
      !policy.canLearn ||
      !policy.envelope?.capabilityLearning ||
      repository.hasActiveLearning(this.dependencies.userId())
    )
      return;
    const refs = [...gap.goalEvidenceRefs, ...gap.episodes.flatMap((episode) => episode.evidenceRefs)];
    const model = this.dependencies.modelSnapshot();
    if (
      model === null ||
      !autonomyModelSelected(policy.envelope, model.profileId, model.profileGeneration, 'CAPABILITY_BUILD') ||
      refs.some(
        (ref) =>
          !autonomySourceSelected(policy.envelope!, ref.sourceId) ||
          !this.dependencies.dataLifecycle.checkEligibility({
            useKind: 'EVOLUTION_ANALYSIS',
            userId: gap.userId,
            scope: exactDataUseScope({ operation: gap.programmeId, source: ref.sourceId }),
          }).eligible,
      )
    )
      return;
    this.accept('AUTONOMY', {
      requestId: `gap:${gap.gapId}:${gap.generation}`,
      evaluationWindowDays: 30,
      target: { kind: 'GAP_REF', gapId: gap.gapId, expectedRevision: gap.revision },
    });
  }

  private learningFacts() {
    return this.dependencies.repository.learningMethodFacts(this.dependencies.userId()).filter((fact) => {
      const attempt = this.dependencies.repository.find(fact.learningAttemptId);
      if (
        attempt === null ||
        !this.dependencies.modelSourcesAllowed(
          attempt.modelSnapshot,
          fact.sourceRefs.map((ref) => ref.sourceId),
        )
      )
        return false;
      try {
        this.evidence(attempt, true, false);
        return true;
      } catch {
        return false;
      }
    });
  }

  learningMethodOpportunity() {
    const settledAttempts = this.learningFacts().length,
      canLearn = this.dependencies.learningEnabled(),
      modelConfigured = this.dependencies.modelSnapshot() !== null,
      busy = this.dependencies.repository.hasActiveLearning(this.dependencies.userId());
    return {
      settledAttempts,
      requiredAttempts: 3 as const,
      canLearn,
      modelConfigured,
      busy,
      ready: settledAttempts >= 3 && canLearn && modelConfigured && !busy,
    };
  }

  accept(callerKey: string, raw: CapabilityLearningCommand): LearningAttempt {
    const input = CapabilityLearningCommandSchema.parse(raw);
    if (callerKey.length < 1 || callerKey.length > 128) throw new Error('CAPABILITY_LEARNING_CALLER_INVALID');
    const { repository, sourceEvidence, dataLifecycle } = this.dependencies;
    const userId = this.dependencies.userId();
    const payloadDigest = createHash('sha256').update(canonicalJsonScj1(input)).digest('hex');
    return repository.transact(() => {
      const previous = repository.findRequest(userId, callerKey, input.requestId);
      if (previous !== null) {
        if (previous.payloadDigest !== payloadDigest) throw new Error('CAPABILITY_LEARNING_REQUEST_CONFLICT');
        return previous;
      }
      if (!this.dependencies.learningEnabled()) throw new Error('CAPABILITY_LEARNING_PAUSED');
      const diagnosed = input.target.kind === 'GAP_REF' ? this.dependencies.evaluation.gapTarget(userId, input.target) : null;
      const target = input.target.kind !== 'GAP_REF' ? input.target : diagnosed!;
      const facts = input.target.kind === 'LEARNING_METHOD' ? this.learningFacts() : null;
      if (facts !== null) validateLearningMethodFacts(facts);
      const problem = this.dependencies.findProblem(target.problemId, userId);
      if (
        problem?.question === null ||
        problem === null ||
        problem.goalSourceId === null ||
        problem.goalSourceRevisionId === null ||
        problem.goalEvidenceSpanId === null ||
        ['PAUSED', 'CLOSED'].includes(problem.status)
      )
        throw new Error('CAPABILITY_LEARNING_PROBLEM_UNAVAILABLE');
      const goal = { sourceId: problem.goalSourceId, sourceRevisionId: problem.goalSourceRevisionId, evidenceSpanId: problem.goalEvidenceSpanId };
      if (target.goalEvidenceRefs.length !== 1 || canonicalJsonScj1(target.goalEvidenceRefs[0]) !== canonicalJsonScj1(goal))
        throw new Error('CAPABILITY_LEARNING_GOAL_BINDING_INVALID');
      const exactRefs = [goal, ...this.dependencies.problemRefs(problem.problemId)];
      const spans = sourceEvidence.read({
        mode: 'EXACT_SPANS',
        purpose: 'EXPLICIT_COMMAND',
        evidenceSpanIds: exactRefs.map(({ evidenceSpanId }) => evidenceSpanId),
      }).spans;
      const byId = new Map(spans.map((span) => [span.evidenceSpanId, span]));
      if (byId.get(goal.evidenceSpanId)?.role !== 'USER') throw new Error('CAPABILITY_LEARNING_USER_GOAL_REQUIRED');
      const refs = exactRefs.map((ref) => {
        const span = byId.get(ref.evidenceSpanId);
        const source = sourceEvidence.inspectSource(ref.sourceId, { limit: 1 })?.source;
        if (
          span?.sourceId !== ref.sourceId ||
          span.sourceRevisionId !== ref.sourceRevisionId ||
          !span.eligibleForCognition ||
          source?.userId !== userId ||
          source.lifecycleState !== 'ACTIVE' ||
          ('sourceGeneration' in ref && ref.sourceGeneration !== source.sourceGeneration)
        )
          throw new Error('CAPABILITY_LEARNING_INPUT_INVALID');
        return {
          sourceId: ref.sourceId,
          sourceRevisionId: ref.sourceRevisionId,
          evidenceSpanId: ref.evidenceSpanId,
          sourceGeneration: source.sourceGeneration,
        };
      });
      if (new Set(refs.map(({ evidenceSpanId }) => evidenceSpanId)).size !== refs.length || refs.length > 22)
        throw new Error('CAPABILITY_LEARNING_INPUT_INVALID');
      const lineage = new Map(refs.map((ref) => [ref.evidenceSpanId, ref]));
      for (const ref of [...refs, ...(diagnosed?.supportRefs ?? [])])
        for (const ancestor of sourceEvidence.capabilityOutputInputRefs(ref.sourceId)) {
          const source = sourceEvidence.inspectSource(ancestor.sourceId, { limit: 1 })?.source;
          if (
            source?.userId !== userId ||
            source.lifecycleState !== 'ACTIVE' ||
            !sourceEvidence.isSourceRevisionAvailable(ancestor.sourceId, ancestor.sourceRevisionId)
          )
            throw new Error('CAPABILITY_LEARNING_INPUT_INVALID');
          lineage.set(ancestor.evidenceSpanId, { ...ancestor, sourceGeneration: source.sourceGeneration });
        }
      for (const ref of diagnosed?.supportRefs ?? []) {
        const source = sourceEvidence.inspectSource(ref.sourceId, { limit: 1 })?.source;
        if (source?.userId !== userId || source.lifecycleState !== 'ACTIVE' || !sourceEvidence.isSourceRevisionAvailable(ref.sourceId, ref.sourceRevisionId))
          throw new Error('CAPABILITY_LEARNING_INPUT_INVALID');
        lineage.set(ref.evidenceSpanId, { ...ref, sourceGeneration: source.sourceGeneration });
      }
      for (const ref of facts?.flatMap((fact) => fact.sourceRefs) ?? []) {
        const source = sourceEvidence.inspectSource(ref.sourceId, { limit: 1 })?.source;
        if (
          source?.userId !== userId ||
          source.lifecycleState !== 'ACTIVE' ||
          source.sourceGeneration !== ref.sourceGeneration ||
          !sourceEvidence.isSourceRevisionAvailable(ref.sourceId, ref.sourceRevisionId)
        )
          throw new Error('CAPABILITY_LEARNING_INPUT_INVALID');
        lineage.set(ref.evidenceSpanId, ref);
      }
      const methodRef = this.dependencies.currentMethod();
      if (methodRef.kind === 'LEARNED') {
        const method = repository.storedRevision(methodRef.capabilityRevisionId);
        const origin = method === null ? null : repository.find(method.learningAttemptId);
        if (method?.role !== 'LEARNING_METHOD' || capabilityDigest(method) !== methodRef.digest || origin === null)
          throw new Error('CAPABILITY_LEARNER_BINDING_INVALID');
        for (const ref of origin.lineageRefs) {
          const source = sourceEvidence.inspectSource(ref.sourceId, { limit: 1 })?.source;
          if (
            source?.userId !== userId ||
            source.lifecycleState !== 'ACTIVE' ||
            source.sourceGeneration !== ref.sourceGeneration ||
            !sourceEvidence.isSourceRevisionAvailable(ref.sourceId, ref.sourceRevisionId)
          )
            throw new Error('CAPABILITY_LEARNING_INPUT_INVALID');
          lineage.set(ref.evidenceSpanId, ref);
        }
      }
      if (lineage.size > 64) throw new Error('CAPABILITY_LEARNING_INPUT_INVALID');
      const modelSnapshot = this.dependencies.modelSnapshot();
      if (modelSnapshot === null) throw new Error('CAPABILITY_BUILD_PROFILE_REQUIRED');
      const envelope = this.dependencies.autonomy.readEffective().envelope;
      if (
        envelope !== null &&
        (!envelope.capabilityLearning ||
          !autonomyModelSelected(envelope, modelSnapshot.profileId, modelSnapshot.profileGeneration, 'CAPABILITY_BUILD') ||
          [...lineage.values()].some((ref) => !autonomySourceSelected(envelope, ref.sourceId)))
      )
        throw new Error('CAPABILITY_LEARNING_SCOPE_REQUIRED');
      const learningAttemptId = randomUUID();
      const inputCut = {
        problemId: problem.problemId,
        problemRevision: problem.revision,
        refs,
        deletionGeneration: dataLifecycle.ownerGenerations().deletionGeneration,
        restoreEpoch: repository.restoreEpoch(),
      };
      const inputCutDigest = createHash('sha256').update(canonicalJsonScj1(inputCut)).digest('hex');
      const grant = dataLifecycle.grantUse({
        useKind: 'EVOLUTION_ANALYSIS',
        userId,
        scope: exactDataUseScope({ operation: learningAttemptId, source: inputCutDigest }),
      });
      const programmeId = repository.programme(userId);
      const evaluation =
        facts !== null
          ? this.dependencies.learningMethods.prepare({
              userId,
              programmeId,
              learningAttemptId,
              model: modelSnapshot,
              facts,
              validUntilMs: Date.now() + input.evaluationWindowDays * 86_400_000,
            })
          : this.dependencies.evaluation.prepare({
              programmeId,
              userId,
              problemId: problem.problemId,
              goalRef: goal,
              model: modelSnapshot,
              evaluationWindowDays: input.evaluationWindowDays,
              ...(input.target.kind === 'GAP_REF' ? { gapRef: input.target } : {}),
            });
      return repository.accept({
        learningAttemptId,
        rootLearningAttemptId: learningAttemptId,
        authorizationOperationId: learningAttemptId,
        retryOfLearningAttemptId: null,
        programmeId,
        ...evaluation,
        userId,
        problemId: problem.problemId,
        callerKey,
        requestId: input.requestId,
        payloadDigest,
        lineageRefs: [...lineage.values()],
        inputCut,
        inputCutDigest,
        modelSnapshot,
        methodRef,
        outputRole: facts === null ? 'TASK_METHOD' : 'LEARNING_METHOD',
        permissionId: grant.permissionId,
        permissionGeneration: grant.generation,
        createdAtMs: Date.now(),
      });
    });
  }

  readonly participantName = 'EVOLUTION_CAPABILITY';
  acceptComparison(protocol: LearningMethodProtocol, phase: 'TRAINING' | 'VERIFICATION', ordinal: number, candidateId: string): void {
    const { repository, dataLifecycle } = this.dependencies;
    repository.transact(() => {
      const outer = repository.find(protocol.learningAttemptId),
        step = learningMethodSequence(protocol, phase)[ordinal];
      if (
        outer?.outputRole !== 'LEARNING_METHOD' ||
        outer.state !== 'TRAINING' ||
        outer.evaluationId !== protocol.evaluationId ||
        outer.candidateId !== candidateId ||
        step === undefined ||
        !repository.protocolCurrent(protocol.evaluationId, Date.now())
      )
        throw new Error('LEARNING_METHOD_COMPARISON_SCOPE_INVALID');
      this.evidence(outer);
      const method = repository.storedRevision(candidateId);
      if (method?.role !== 'LEARNING_METHOD') throw new Error('LEARNING_METHOD_COMPARISON_SCOPE_INVALID');
      const learningAttemptId = randomUUID();
      const { sourceId, sourceRevisionId, evidenceSpanId } = outer.inputCut.refs[0]!;
      const goal = { sourceId, sourceRevisionId, evidenceSpanId };
      const evaluation = this.dependencies.evaluation.prepare({
        programmeId: outer.programmeId,
        userId: outer.userId,
        problemId: outer.problemId,
        goalRef: goal,
        model: protocol.model,
        evaluationWindowDays: Math.max(1, (protocol.validUntilMs - Date.now()) / 86400000),
        comparison: {
          outerEvaluationId: protocol.evaluationId,
          phase,
          ordinal,
          family: step.family,
          goal: step.goal,
          generatorSeed: step.seed,
          validUntilMs: protocol.validUntilMs,
        },
      });
      const grant = dataLifecycle.grantUse({
        useKind: 'EVOLUTION_ANALYSIS',
        userId: outer.userId,
        scope: exactDataUseScope({ operation: learningAttemptId, source: outer.inputCutDigest }),
      });
      repository.accept({
        ...outer,
        ...evaluation,
        learningAttemptId,
        rootLearningAttemptId: learningAttemptId,
        authorizationOperationId: learningAttemptId,
        retryOfLearningAttemptId: null,
        outputRole: 'TASK_METHOD',
        orchestratorEvaluationId: protocol.evaluationId,
        comparison: { phase, ordinal },
        callerKey: 'L3_EVALUATOR',
        requestId: learningAttemptId,
        payloadDigest: createHash('sha256')
          .update(canonicalJsonScj1({ outer: protocol.evaluationId, phase, ordinal }))
          .digest('hex'),
        methodRef: step.arm === 'OLD' ? protocol.oldMethod : { kind: 'LEARNED', capabilityRevisionId: candidateId, digest: capabilityDigest(method) },
        permissionId: grant.permissionId,
        permissionGeneration: grant.generation,
        createdAtMs: Date.now(),
      });
    });
  }
  applySourceDeletion(operation: { readonly sourceId: string }): boolean {
    const result = this.dependencies.repository.applySourceDeletion(operation);
    for (const executionId of result.executionIds) this.dependencies.cancelExecution(executionId);
    return result.done;
  }

  cancel(id: string, expectedRevision: number) {
    const latest = this.dependencies.repository.findLatest(id);
    const result = latest === null ? null : this.dependencies.repository.cancel(latest.learningAttemptId, this.dependencies.userId(), expectedRevision);
    if (result !== null) for (const executionId of result.executionIds) this.dependencies.cancelExecution(executionId);
    return result === null ? null : this.read(id);
  }

  read(id: string) {
    const attempt = this.dependencies.repository.findLatest(id);
    if (attempt === null || attempt.userId !== this.dependencies.userId() || !['WORKSHOP', 'AUTONOMY'].includes(attempt.callerKey)) return null;
    let available = true;
    try {
      this.evidence(attempt, true);
    } catch (error) {
      if (!(error instanceof Error) || !['CAPABILITY_LEARNING_RESTORED', 'CAPABILITY_LEARNING_INPUT_INVALID'].includes(error.message)) throw error;
      available = false;
    }
    const stored = available ? this.dependencies.repository.preview(attempt.learningAttemptId) : null;
    const preview =
      stored === null
        ? null
        : {
            capabilityRevisionId: stored.revision.revisionId,
            title: stored.revision.specification.title,
            changeExplanation: stored.revision.specification.changeExplanation,
            view: stored.revision.specification.view,
            output: JSON.parse(stored.outputJson) as unknown,
            evidenceRefs: attempt.inputCut.refs,
          };
    return {
      learningAttemptId: attempt.learningAttemptId,
      problemId: attempt.problemId,
      state: attempt.state,
      revision: attempt.revision,
      reasonCode: attempt.reasonCode,
      explanation: available ? attempt.explanation : null,
      createdAtMs: attempt.createdAtMs,
      updatedAtMs: attempt.updatedAtMs,
      preview,
      productChange: available ? this.dependencies.repository.productChanges.read(attempt) : null,
      outputRole: attempt.outputRole,
      methodRef: attempt.methodRef,
      learningMethod:
        attempt.outputRole === 'LEARNING_METHOD' && attempt.evaluationId !== null
          ? this.dependencies.learningMethods.read(attempt.evaluationId, available)
          : null,
      qualification: 'UNQUALIFIED' as const,
    };
  }

  linkProductChange(id: string, raw: ProductChangeContinuation) {
    const input = ProductChangeContinuationSchema.parse(raw),
      { repository, sourceEvidence } = this.dependencies;
    return repository.transact(() => {
      const attempt = repository.findLatest(id);
      if (attempt === null || attempt.userId !== this.dependencies.userId() || !['WORKSHOP', 'AUTONOMY'].includes(attempt.callerKey)) return null;
      this.evidence(attempt, true);
      const refs = input.validationRefs.map((ref) => {
        const span = sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'EXPLICIT_COMMAND', evidenceSpanIds: [ref.evidenceSpanId] }).spans[0];
        const source = sourceEvidence.inspectSource(ref.sourceId, { limit: 1 })?.source;
        if (
          span?.sourceId !== ref.sourceId ||
          span.sourceRevisionId !== ref.sourceRevisionId ||
          !span.eligibleForCognition ||
          source?.userId !== attempt.userId ||
          source.lifecycleState !== 'ACTIVE'
        )
          throw new Error('CAPABILITY_PRODUCT_CHANGE_EVIDENCE_INVALID');
        return { ...ref, sourceGeneration: source.sourceGeneration };
      });
      repository.productChanges.link(attempt, input, refs);
      return this.read(id);
    });
  }

  private evidence(attempt: LearningAttempt, acceptedStep = false, requireProtocol = true) {
    const { repository, dataLifecycle, sourceEvidence } = this.dependencies;
    if (attempt.lineageRefs.length === 0) throw new Error('CAPABILITY_LEARNING_INPUT_INVALID');
    if (repository.restoreEpoch() !== attempt.inputCut.restoreEpoch) throw new Error('CAPABILITY_LEARNING_RESTORED');
    if (!acceptedStep) {
      if (!this.dependencies.learningEnabled()) throw new Error('CAPABILITY_LEARNING_PAUSED');
      const envelope = this.dependencies.autonomy.readEffective().envelope;
      if (
        envelope !== null &&
        (!envelope.capabilityLearning ||
          !autonomyModelSelected(envelope, attempt.modelSnapshot.profileId, attempt.modelSnapshot.profileGeneration, 'CAPABILITY_BUILD') ||
          attempt.lineageRefs.some((ref) => !autonomySourceSelected(envelope, ref.sourceId)))
      )
        throw new Error('CAPABILITY_LEARNING_SCOPE_REQUIRED');
      if (this.dependencies.findProblem(attempt.problemId, attempt.userId)?.revision !== attempt.inputCut.problemRevision)
        throw new Error('CAPABILITY_LEARNING_PROBLEM_CHANGED');
      const grant = dataLifecycle.dataUseGrant(attempt.permissionId);
      if (
        grant?.state !== 'granted' ||
        grant.userId !== attempt.userId ||
        grant.generation !== attempt.permissionGeneration ||
        !dataUseGrantCovers(
          'EVOLUTION_ANALYSIS',
          grant.scope,
          exactDataUseScope({ operation: attempt.authorizationOperationId, source: attempt.inputCutDigest }),
        )
      )
        throw new Error('CAPABILITY_LEARNING_PERMISSION_REQUIRED');
      if (requireProtocol && !repository.protocolCurrent(attempt.evaluationId, Date.now())) throw new Error('CAPABILITY_PROTOCOL_UNAVAILABLE');
    }
    const spans = sourceEvidence.read({
      mode: 'EXACT_SPANS',
      purpose: 'EXPLICIT_COMMAND',
      evidenceSpanIds: attempt.lineageRefs.map(({ evidenceSpanId }) => evidenceSpanId),
    }).spans;
    const byId = new Map(spans.map((span) => [span.evidenceSpanId, span]));
    const evidence = new Map(
      attempt.lineageRefs.map((ref) => {
        const span = byId.get(ref.evidenceSpanId);
        const source = sourceEvidence.inspectSource(ref.sourceId, { limit: 1 })?.source;
        if (
          span?.sourceId !== ref.sourceId ||
          span.sourceRevisionId !== ref.sourceRevisionId ||
          !span.eligibleForCognition ||
          source?.userId !== attempt.userId ||
          source.sourceGeneration !== ref.sourceGeneration ||
          source.lifecycleState !== 'ACTIVE'
        )
          throw new Error('CAPABILITY_LEARNING_INPUT_INVALID');
        return [ref.evidenceSpanId, span] as const;
      }),
    );
    return attempt.inputCut.refs.map((ref, index) => ({
      alias: `e${index}`,
      role: evidence.get(ref.evidenceSpanId)!.role,
      quote: evidence.get(ref.evidenceSpanId)!.quote,
    }));
  }

  inputCurrent(learningAttemptId: string, acceptedStep = false): boolean {
    const attempt = this.dependencies.repository.find(learningAttemptId);
    if (attempt === null) return false;
    try {
      this.evidence(attempt, acceptedStep);
      return true;
    } catch {
      return false;
    }
  }

  recoverExpiredClaims(nowMs: number): number {
    return this.dependencies.repository.recoverExpired(nowMs);
  }
  claimDue(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    if (limit < 1) return [];
    this.dependencies.repository.reclaimExpiredHistory(nowMs);
    const claim = !this.dependencies.learningEnabled() ? null : this.dependencies.repository.claim(nowMs);
    return claim === null ? [] : [claim];
  }
  renewClaim(claim: OwnerWorkClaim, untilMs: number): boolean {
    return claim.ownerId === this.participantId && this.dependencies.repository.renew(claim, untilMs);
  }
  failClaim(claim: OwnerWorkClaim, failure: { readonly errorCode: string }): void {
    if (claim.ownerId !== this.participantId) return;
    const errorCode = capabilityLearningFailureCode(failure.errorCode);
    this.dependencies.repository.transact(() => {
      const attempt = this.dependencies.repository.forClaim(claim);
      this.dependencies.repository.failClaim(claim, errorCode);
      if (attempt?.evaluationId != null && evolutionBudgetWaitReason(errorCode) === null) this.revise(attempt.evaluationId, errorCode);
    });
  }

  /** One finite successor is queued by the original EV owner; no retry executes inside this transaction. */
  revise(evaluationId: string, failureCode: string): void {
    const { repository, evaluation } = this.dependencies;
    repository.transact(() => {
      const attempt = repository.findForEvaluation(evaluationId);
      if (
        attempt === null ||
        attempt.gapId === null ||
        attempt.state !== 'FAILED' ||
        attempt.reasonCode !== failureCode ||
        attempt.methodRef === null ||
        repository.findLatest(attempt.learningAttemptId)?.learningAttemptId !== attempt.learningAttemptId ||
        !repository.buildUsageKnown(attempt.learningAttemptId)
      )
        return;
      if (
        !['TRAINING_FAILED', 'MODEL_OUTPUT_INVALID', 'PROGRAM_ERROR', 'INVALID_PROGRAM', 'INVALID_OUTPUT', 'CAPABILITY_PROBLEM_CLASS_MISMATCH'].includes(
          failureCode,
        )
      ) {
        evaluation.hold(attempt.userId, attempt.gapId, 'BLOCKED');
        return;
      }
      try {
        this.evidence(attempt, false, false);
      } catch {
        return;
      }
      if (canonicalJsonScj1(this.dependencies.modelSnapshot()) !== canonicalJsonScj1(attempt.modelSnapshot)) return;
      const next = evaluation.prepareRetry({ userId: attempt.userId, evaluationId });
      if (next === null) return;
      const id = randomUUID();
      repository.accept({
        ...attempt,
        methodRef: attempt.methodRef,
        ...next,
        learningAttemptId: id,
        retryOfLearningAttemptId: attempt.learningAttemptId,
        requestId: id,
        createdAtMs: Date.now(),
      });
    });
  }

  holdEvaluation(evaluationId: string): void {
    const attempt = this.dependencies.repository.findForEvaluation(evaluationId);
    if (attempt?.gapId != null) this.dependencies.evaluation.hold(attempt.userId, attempt.gapId, 'EXHAUSTED');
  }

  availableCapabilities(evaluationId: string | null, snapshot: CapabilityBuildSnapshot) {
    const sourceIds: string[] = [];
    const capabilities = this.dependencies.evaluation.initialLibrary(evaluationId).flatMap((ref) => {
      const revision = this.dependencies.repository.storedRevision(ref.revisionId);
      if (revision?.role !== 'TASK_METHOD' || capabilityDigest(revision) !== ref.digest) return [];
      const attempt = this.dependencies.repository.find(revision.learningAttemptId);
      const lineage = revision.lineageRefs.map((id) => attempt?.lineageRefs.find((source) => source.sourceRevisionId === id));
      if (
        lineage.some((source) => source === undefined || !this.dependencies.sourceEvidence.isSourceRevisionAvailable(source.sourceId, source.sourceRevisionId))
      )
        return [];
      const sources = lineage.map((source) => source!.sourceId);
      if (!this.dependencies.modelSourcesAllowed(snapshot, sources)) return [];
      sourceIds.push(...sources);
      return [
        {
          ...ref,
          title: revision.specification.title,
          inputSchema: revision.specification.inputSchema,
          outputSchema: revision.specification.outputSchema,
          applicability: revision.specification.applicability,
          dependencyLayers: (revision.specification.dependencies?.length ?? 0) === 0 ? 1 : 2,
        },
      ];
    });
    return { capabilities, sourceIds: [...new Set(sourceIds)] };
  }

  trainingDependency(execution: FrozenActionExecution, ref: CapabilityDependencyRef, acceptedStep = false) {
    const parent = this.currentTraining(execution, acceptedStep);
    const evaluationId = this.dependencies.repository.permit(execution.trainingPermitId!)?.learningAttempt.evaluationId;
    if (
      parent === null ||
      evaluationId == null ||
      !this.dependencies.evaluation.initialLibrary(evaluationId).some((item) => canonicalJsonScj1(item) === canonicalJsonScj1(ref))
    )
      return null;
    const child = this.dependencies.repository.storedRevision(ref.revisionId);
    return child !== null &&
      child.capabilityId === ref.capabilityId &&
      capabilityDigest(child) === ref.digest &&
      (child.specification.dependencies?.length ?? 0) === 0 &&
      child.lineageRefs.every((revisionId) => {
        const attempt = this.dependencies.repository.find(child.learningAttemptId);
        const source = attempt?.lineageRefs.find((item) => item.sourceRevisionId === revisionId);
        return source !== undefined && this.dependencies.sourceEvidence.isSourceRevisionAvailable(source.sourceId, source.sourceRevisionId);
      })
      ? child
      : null;
  }

  async executeClaim(claim: OwnerWorkClaim, signal: AbortSignal): Promise<void> {
    const attempt = this.dependencies.repository.forClaim(claim);
    if (attempt === null || claim.ownerId !== this.participantId || signal.aborted) throw new Error('CAPABILITY_BUILD_CLAIM_STALE');
    if (attempt.outputRole === 'LEARNING_METHOD') {
      await this.producer.executeLearningMethod(claim, signal);
      return;
    }
    if (isCurrentBuiltinLearner(attempt.methodRef)) {
      await this.producer.executeBuiltin(claim, signal);
      return;
    }
    const revision = attempt.methodRef?.kind === 'LEARNED' ? this.dependencies.repository.storedRevision(attempt.methodRef.capabilityRevisionId) : null;
    if (revision?.role !== 'LEARNING_METHOD' || attempt.methodRef?.kind !== 'LEARNED' || capabilityDigest(revision) !== attempt.methodRef.digest)
      throw new Error('CAPABILITY_LEARNER_BINDING_INVALID');
    this.dependencies.repository.transact(() => {
      this.evidence(attempt);
      const executionId = randomUUID();
      const grant = this.dependencies.dataLifecycle.grantUse({
        useKind: 'CAPABILITY_EXECUTION',
        userId: attempt.userId,
        scope: exactDataUseScope({ operation: executionId, source: attempt.inputCutDigest }),
      });
      this.dependencies.repository.startLearner(claim, revision, grant, executionId);
    });
  }

  readonly training: ActionMethodPort = {
    current: (execution, acceptedStep = false) => this.currentTraining(execution, acceptedStep),
    input: (execution) => {
      if (this.currentTraining(execution) === null) throw new Error('ACTION_TRAINING_INPUT_INVALIDATED');
      const permit = this.dependencies.repository.permit(execution.trainingPermitId!)!;
      return permit.inputJson ?? canonicalJsonScj1({ evidence: this.evidence(permit.learningAttempt) });
    },
    inputReference: (execution) => canonicalJsonScj1({ kind: 'SOURCE_EVIDENCE_REF', inputCutDigest: execution.inputCutDigest, refs: execution.currentRefs }),
    referenceTime: (execution) => execution.createdAtMs,
    evidenceCount: (execution) => {
      const permit = this.dependencies.repository.permit(execution.trainingPermitId!);
      const input: unknown = permit?.inputJson == null ? null : JSON.parse(permit.inputJson);
      return input !== null && typeof input === 'object' && 'evidence' in input && Array.isArray(input.evidence)
        ? input.evidence.length
        : execution.currentRefs.length;
    },
    output: (execution, nodeId) =>
      this.currentTraining(execution) === null ? null : this.dependencies.repository.artifactOutput(execution.executionId, nodeId),
    record: (input) => {
      if (this.currentTraining(input.execution, input.acceptedStep === true || input.result.status !== 'INPUT_READY') === null)
        throw new Error('ACTION_TRAINING_INPUT_INVALIDATED');
      return this.dependencies.repository.recordArtifact(input);
    },
    finish: (execution, artifactRef) => {
      if (this.currentTraining(execution) === null) throw new Error('ACTION_TRAINING_INPUT_INVALIDATED');
      if (this.dependencies.repository.permit(execution.trainingPermitId!)!.kind === 'LEARNER') this.learner.finish(execution, artifactRef);
      else this.dependencies.repository.finishTraining(execution.executionId);
    },
    fail: (execution, code) => {
      for (const executionId of this.dependencies.repository.failTraining(execution.executionId, code)) this.dependencies.cancelExecution(executionId);
      const permit = this.dependencies.repository.permit(execution.trainingPermitId!);
      if (permit?.parentExecutionId === null && permit.learningAttempt.evaluationId != null && permit.kind !== 'LEARNER')
        this.revise(permit.learningAttempt.evaluationId, code);
    },
  };

  private currentTraining(execution: FrozenActionExecution, acceptedStep = false): CapabilityRevision | null {
    if (execution.purpose !== 'TRAIN' || execution.trainingPermitId === null) return null;
    const permit = this.dependencies.repository.permit(execution.trainingPermitId);
    if (
      permit === null ||
      permit.learningAttempt.state !== 'TRAINING' ||
      permit.revision === null ||
      permit.executionId !== execution.executionId ||
      permit.capabilityRevisionId !== execution.capabilityRevisionId ||
      permit.inputCutDigest !== execution.inputCutDigest ||
      permit.restoreEpoch !== execution.restoreEpoch ||
      permit.learningAttempt.userId !== execution.userId ||
      permit.learningAttempt.inputCutDigest !== execution.inputCutDigest ||
      permit.revision.revisionId !== permit.capabilityRevisionId ||
      canonicalJsonScj1(execution.initialCut) !== canonicalJsonScj1(permit.learningAttempt.inputCut) ||
      canonicalJsonScj1(execution.currentRefs) !== canonicalJsonScj1(permit.learningAttempt.inputCut.refs) ||
      permit.digest !== execution.methodDigest ||
      capabilityDigest(permit.revision) !== execution.methodDigest
    )
      return null;
    if (permit.kind === 'LEARNER') {
      if (
        permit.revision.role !== 'LEARNING_METHOD' ||
        permit.learningAttempt.executionId !== execution.executionId ||
        permit.learningAttempt.methodRef?.kind !== 'LEARNED' ||
        permit.learningAttempt.methodRef.capabilityRevisionId !== permit.revision.revisionId ||
        permit.learningAttempt.methodRef.digest !== permit.digest ||
        permit.revision.lineageRefs.some((id) => !permit.learningAttempt.lineageRefs.some((ref) => ref.sourceRevisionId === id))
      )
        return null;
    } else {
      if (
        permit.revision.role !== 'TASK_METHOD' ||
        permit.revision.capabilityId !==
          (this.dependencies.repository.protocolCapabilityId(permit.learningAttempt.evaluationId) ?? permit.learningAttempt.learningAttemptId) ||
        (permit.parentExecutionId === null &&
          (permit.learningAttempt.executionId !== execution.executionId || permit.learningAttempt.candidateId !== permit.revision.revisionId)) ||
        (permit.parentExecutionId !== null && permit.learningAttempt.executionId !== permit.parentExecutionId) ||
        permit.revision.learningAttemptId !== permit.learningAttempt.learningAttemptId ||
        permit.revision.producerCutRef !== permit.inputCutDigest ||
        canonicalJsonScj1(permit.revision.lineageRefs) !==
          canonicalJsonScj1([...new Set(permit.learningAttempt.lineageRefs.map(({ sourceRevisionId }) => sourceRevisionId))])
      )
        return null;
      if (
        permit.parentExecutionId !== null &&
        !this.dependencies.evaluation
          .trainingCases(permit.learningAttempt.evaluationId!)
          .some((item) => item.caseId === permit.caseId && item.inputJson === permit.inputJson)
      )
        return null;
    }
    try {
      this.evidence(permit.learningAttempt, acceptedStep);
      if (!acceptedStep) {
        const grant = this.dependencies.dataLifecycle.dataUseGrant(execution.permissionId);
        if (
          grant?.state !== 'granted' ||
          grant.userId !== execution.userId ||
          grant.generation !== execution.permissionGeneration ||
          !dataUseGrantCovers('CAPABILITY_EXECUTION', grant.scope, exactDataUseScope({ operation: execution.executionId, source: execution.inputCutDigest }))
        )
          return null;
      }
      return permit.revision;
    } catch {
      return null;
    }
  }
}
