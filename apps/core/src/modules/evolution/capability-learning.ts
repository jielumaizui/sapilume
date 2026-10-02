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
import { buildCapabilityBuildRequest } from './capability-build-model.js';
import type { CapabilityEvaluation } from './capability-evaluation.js';
import type { CapabilityGap } from './capability-gap.js';
import {
  type CapabilityBuildAccess,
  type CapabilityBuildSnapshot,
  type CapabilityLearningCommand,
  CapabilityLearningCommandSchema,
  type CapabilityLearningRepository,
  type LearningAttempt,
} from './capability-learning-contract.js';
import { type CapabilityDependencyRef, type CapabilityRevision, capabilityDigest, GeneratedCapabilitySpecSchema } from './capability-revision.js';
import { evolutionBudgetWaitReason } from './evolution-model-attempt-persistence-contract.js';
import { type ProductChangeContinuation, ProductChangeContinuationSchema } from './product-change-proposal.js';

interface CapabilityLearningDependencies {
  readonly repository: CapabilityLearningRepository;
  readonly evaluation: CapabilityEvaluation;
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
  constructor(private readonly dependencies: CapabilityLearningDependencies) {}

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
      const target = input.target.kind === 'USER_REQUEST' ? input.target : diagnosed!;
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
      const evaluation = this.dependencies.evaluation.prepare({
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
        permissionId: grant.permissionId,
        permissionGeneration: grant.generation,
        createdAtMs: Date.now(),
      });
    });
  }

  readonly participantName = 'EVOLUTION_CAPABILITY';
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
    this.dependencies.repository.transact(() => {
      const attempt = this.dependencies.repository.forClaim(claim);
      this.dependencies.repository.failClaim(claim, failure.errorCode);
      if (attempt?.evaluationId != null && evolutionBudgetWaitReason(failure.errorCode) === null) this.revise(attempt.evaluationId, failure.errorCode);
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
      if (revision === null || capabilityDigest(revision) !== ref.digest) return [];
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
    const { repository, dataLifecycle } = this.dependencies;
    const attempt = repository.forClaim(claim);
    if (attempt === null || claim.ownerId !== this.participantId || signal.aborted) throw new Error('CAPABILITY_BUILD_CLAIM_STALE');
    const evidence = this.evidence(attempt);
    const previous = attempt.retryOfLearningAttemptId === null ? null : repository.find(attempt.retryOfLearningAttemptId);
    const library = this.availableCapabilities(attempt.evaluationId, attempt.modelSnapshot);
    const trainingSources = () => [
      ...this.dependencies.evaluation.trainingSourceIds(attempt.evaluationId),
      ...this.dependencies.evaluation.trainingSourceIds(previous?.evaluationId ?? null),
    ];
    const request = buildCapabilityBuildRequest({
      question: evidence[0]!.quote,
      evidence,
      availableCapabilities: library.capabilities,
      trainingExamples: attempt.evaluationId === null ? [] : this.dependencies.evaluation.trainingExamples(attempt.evaluationId),
      ...(previous === null
        ? {}
        : {
            revisionFeedback: {
              failureCode: previous.reasonCode!,
              previousSpecification: repository.storedRevision(previous.candidateId)?.specification ?? null,
              trainingResults: previous.evaluationId === null ? [] : this.dependencies.evaluation.trainingFeedback(previous.evaluationId),
            },
          }),
    });
    const sourceIds = [...attempt.lineageRefs.map((ref) => ref.sourceId), ...library.sourceIds, ...trainingSources()];
    const access = await this.dependencies.resolveModel(attempt.modelSnapshot, sourceIds);
    if (!repository.protocolModelBudget(attempt.evaluationId, access.timeoutMs)) {
      repository.settleBuild(claim, 'FAILED', 'CAPABILITY_PROTOCOL_BUDGET_EXHAUSTED', null);
      if (attempt.gapId !== null) this.dependencies.evaluation.hold(attempt.userId, attempt.gapId, 'BLOCKED');
      return;
    }
    const attemptId = randomUUID();
    const authorized = (): boolean => {
      if (signal.aborted || repository.forClaim(claim) === null || !access.isCurrent()) return false;
      try {
        this.evidence(attempt);
        trainingSources();
        return canonicalJsonScj1(this.availableCapabilities(attempt.evaluationId, attempt.modelSnapshot)) === canonicalJsonScj1(library);
      } catch {
        return false;
      }
    };
    const result = await access.adapter.build(request, {
      signal,
      deadlineMs: Math.min(claim.deadlineMs, Date.now() + access.timeoutMs),
      attempt: {
        beforeSend: (reservation) => {
          repository.modelAttempts.reserveModelAttempt(
            {
              attemptId,
              workId: claim.workId,
              claimToken: claim.claimToken,
              unitKey: attempt.learningAttemptId,
              arm: 'PROPOSAL',
              ownerKind: 'EV_WORK' as const,
              callKind: 'CAPABILITY_BUILD',
              roundNo: 1,
              ordinal: repository.nextBuildOrdinal(claim.workId),
              profileId: access.snapshot.profileId,
              profileGeneration: access.snapshot.profileGeneration,
              permissionId: access.permissionId,
              permissionGeneration: access.permissionGeneration,
              inputPermissions: access.inputPermissions,
              destinationFingerprint: access.snapshot.destinationFingerprint,
              budgetRevision: repository.modelAttempts.currentModelBudgetRevision(),
              ...(reservation === undefined ? {} : { reservedTokens: reservation.estimatedInputTokens + reservation.maxOutputTokens }),
            },
            Date.now(),
            authorized,
          );
          repository.modelAttempts.sendModelAttempt(attemptId, claim.claimToken, Date.now(), authorized);
        },
        settle: (usage) => repository.modelAttempts.settleModelAttempt({ attemptId, ...usage, nowMs: Date.now() }),
      },
    });
    repository.transact(() => {
      if (signal.aborted || repository.forClaim(claim) === null) throw new Error('CAPABILITY_BUILD_CLAIM_STALE');
      this.evidence(attempt, true);
      if (result.kind === 'REQUIRES_PRODUCT_CHANGE') {
        repository.productChanges.publish(attempt, result.proposal);
        repository.settleBuild(claim, 'REJECTED', 'REQUIRES_PRODUCT_CHANGE', result.proposal.problemSummary);
        if (attempt.gapId !== null) this.dependencies.evaluation.hold(attempt.userId, attempt.gapId, 'EXHAUSTED');
        return;
      }
      if (result.kind !== 'BUILT') {
        repository.settleBuild(claim, 'REJECTED', result.kind, result.kind === 'INSUFFICIENT_INPUT' ? `${result.reason}\n${result.question}` : result.reason);
        if (attempt.gapId !== null)
          this.dependencies.evaluation.hold(attempt.userId, attempt.gapId, result.kind === 'NO_NEW_CAPABILITY' ? 'EXHAUSTED' : 'BLOCKED');
        return;
      }
      const specification = GeneratedCapabilitySpecSchema.parse(result.specification);
      const library = this.dependencies.evaluation.initialLibrary(attempt.evaluationId);
      if (
        (specification.dependencies ?? []).some(
          (ref) =>
            !library.some((item) => canonicalJsonScj1(item) === canonicalJsonScj1(ref)) ||
            (repository.storedRevision(ref.revisionId)?.specification.dependencies?.length ?? 0) !== 0,
        )
      ) {
        repository.settleBuild(claim, 'FAILED', 'CAPABILITY_DEPENDENCY_BINDING_INVALID', null);
        if (attempt.evaluationId !== null) this.revise(attempt.evaluationId, 'CAPABILITY_DEPENDENCY_BINDING_INVALID');
        return;
      }
      const expectedClass = repository.protocolProblemClass(attempt.evaluationId);
      if (expectedClass !== null && specification.problemClass !== expectedClass) {
        repository.settleBuild(claim, 'FAILED', 'CAPABILITY_PROBLEM_CLASS_MISMATCH', null);
        if (attempt.evaluationId !== null) this.revise(attempt.evaluationId, 'CAPABILITY_PROBLEM_CLASS_MISMATCH');
        return;
      }
      const capabilityId = repository.protocolCapabilityId(attempt.evaluationId) ?? attempt.learningAttemptId;
      const revision: CapabilityRevision = {
        capabilityId,
        revisionId: randomUUID(),
        parentRevisionId: previous?.candidateId ?? library.find((item) => item.capabilityId === capabilityId)?.revisionId ?? null,
        role: 'TASK_METHOD',
        specification,
        programDigests: Object.fromEntries(
          specification.programs.map(({ programId, sourceUtf8 }) => [programId, createHash('sha256').update(sourceUtf8).digest('hex')]),
        ),
        producerCutRef: attempt.inputCutDigest,
        learningAttemptId: attempt.learningAttemptId,
        lineageRefs: [...new Set(attempt.lineageRefs.map(({ sourceRevisionId }) => sourceRevisionId))],
        runtimeContract: 'JSON_PURE_V1',
        digestContract: 'CANONICAL_JSON_V1',
        createdAtMs: Date.now(),
      };
      repository.publishRevision(claim, revision);
      try {
        this.evidence(attempt);
      } catch (error) {
        repository.settleBuild(claim, 'FAILED', error instanceof Error ? error.message : 'CAPABILITY_LEARNING_PERMISSION_REQUIRED', null);
        return;
      }
      const executionId = randomUUID();
      const grant = dataLifecycle.grantUse({
        useKind: 'CAPABILITY_EXECUTION',
        userId: attempt.userId,
        scope: exactDataUseScope({ operation: executionId, source: attempt.inputCutDigest }),
      });
      repository.issueTraining({
        learningAttempt: attempt,
        revision,
        executionId,
        permitId: randomUUID(),
        permissionId: grant.permissionId,
        permissionGeneration: grant.generation,
      });
    });
  }

  readonly training: ActionMethodPort = {
    current: (execution, acceptedStep = false) => this.currentTraining(execution, acceptedStep),
    input: (execution) => canonicalJsonScj1({ evidence: this.evidence(this.dependencies.repository.permit(execution.trainingPermitId!)!.learningAttempt) }),
    inputReference: (execution) => canonicalJsonScj1({ kind: 'SOURCE_EVIDENCE_REF', inputCutDigest: execution.inputCutDigest, refs: execution.currentRefs }),
    referenceTime: (execution) => execution.createdAtMs,
    evidenceCount: (execution) => execution.currentRefs.length,
    output: (execution, nodeId) =>
      this.currentTraining(execution) === null ? null : this.dependencies.repository.artifactOutput(execution.executionId, nodeId),
    record: (input) => {
      if (this.currentTraining(input.execution, input.result.status !== 'INPUT_READY') === null) throw new Error('ACTION_TRAINING_INPUT_INVALIDATED');
      return this.dependencies.repository.recordArtifact(input);
    },
    finish: (execution) => {
      if (this.currentTraining(execution) === null) throw new Error('ACTION_TRAINING_INPUT_INVALIDATED');
      this.dependencies.repository.finishTraining(execution.executionId);
    },
    fail: (execution, code) => {
      this.dependencies.repository.failTraining(execution.executionId, code);
      const attempt = this.dependencies.repository.permit(execution.trainingPermitId!)?.learningAttempt;
      if (attempt?.evaluationId != null) this.revise(attempt.evaluationId, code);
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
      permit.revision.capabilityId !==
        (this.dependencies.repository.protocolCapabilityId(permit.learningAttempt.evaluationId) ?? permit.learningAttempt.learningAttemptId) ||
      permit.learningAttempt.executionId !== execution.executionId ||
      permit.learningAttempt.candidateId !== permit.revision.revisionId ||
      permit.revision.learningAttemptId !== permit.learningAttempt.learningAttemptId ||
      permit.revision.producerCutRef !== permit.inputCutDigest ||
      canonicalJsonScj1(permit.revision.lineageRefs) !==
        canonicalJsonScj1([...new Set(permit.learningAttempt.lineageRefs.map(({ sourceRevisionId }) => sourceRevisionId))]) ||
      canonicalJsonScj1(execution.initialCut) !== canonicalJsonScj1(permit.learningAttempt.inputCut) ||
      canonicalJsonScj1(execution.currentRefs) !== canonicalJsonScj1(permit.learningAttempt.inputCut.refs) ||
      permit.digest !== execution.methodDigest ||
      capabilityDigest(permit.revision) !== execution.methodDigest
    )
      return null;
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
