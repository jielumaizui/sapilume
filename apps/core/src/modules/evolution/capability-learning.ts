import { createHash, randomUUID } from 'node:crypto';
import type { OwnerWorkClaim, OwnerWorkParticipant } from '../../support/durable-work/owner-work-contract.js';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { SourceEvidence } from '../source-evidence/source-evidence.js';
import type { DataLifecycle } from '../data-lifecycle/data-lifecycle.js';
import { dataUseGrantCovers, exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import type { ProblemThread, ProblemSourceRef } from '../cognition/problem-thread.js';
import {
  CapabilityLearningCommandSchema,
  type CapabilityLearningCommand,
  type CapabilityLearningRepository,
  type CapabilityBuildSnapshot,
  type CapabilityBuildAccess,
  type LearningAttempt,
} from './capability-learning-contract.js';
import { buildCapabilityBuildRequest } from './capability-build-model.js';
import { capabilityDigest, GeneratedCapabilitySpecSchema, type CapabilityRevision } from './capability-revision.js';
import type { ActionTrainingPort } from '../action/action-training-port.js';
import type { FrozenActionExecution } from '../action/action-persistence-port.js';

interface CapabilityLearningDependencies {
  readonly repository: CapabilityLearningRepository;
  readonly sourceEvidence: SourceEvidence;
  readonly dataLifecycle: DataLifecycle;
  readonly userId: () => string;
  readonly cancelExecution: (executionId: string) => void;
  readonly learningEnabled: () => boolean;
  readonly findProblem: (id: string, userId: string) => ProblemThread | null;
  readonly problemRefs: (id: string) => readonly (ProblemSourceRef & { readonly sourceGeneration: number })[];
  readonly modelSnapshot: () => CapabilityBuildSnapshot | null;
  readonly resolveModel: (snapshot: CapabilityBuildSnapshot) => Promise<CapabilityBuildAccess>;
}

/** Explicit requests build unqualified EV revisions; their training permit never grants production activation. */
export class CapabilityLearning implements OwnerWorkParticipant {
  readonly participantId = 'evolution-capability-build';
  readonly lane = 'MODEL' as const;
  constructor(private readonly dependencies: CapabilityLearningDependencies) {}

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
      const problem = this.dependencies.findProblem(input.target.problemId, userId);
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
      if (input.target.goalEvidenceRefs.length !== 1 || canonicalJsonScj1(input.target.goalEvidenceRefs[0]) !== canonicalJsonScj1(goal))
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
      for (const ref of refs)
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
      if (lineage.size > 64) throw new Error('CAPABILITY_LEARNING_INPUT_INVALID');
      const modelSnapshot = this.dependencies.modelSnapshot();
      if (modelSnapshot === null) throw new Error('CAPABILITY_BUILD_PROFILE_REQUIRED');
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
      return repository.accept({
        learningAttemptId,
        programmeId: repository.programme(userId),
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
    const result = this.dependencies.repository.cancel(id, this.dependencies.userId(), expectedRevision);
    if (result?.executionId != null) this.dependencies.cancelExecution(result.executionId);
    return result === null ? null : this.read(id);
  }

  read(id: string) {
    const attempt = this.dependencies.repository.find(id);
    if (attempt === null || attempt.userId !== this.dependencies.userId() || attempt.callerKey !== 'WORKSHOP') return null;
    let available = true;
    try {
      this.evidence(attempt, true);
    } catch (error) {
      if (!(error instanceof Error) || !['CAPABILITY_LEARNING_RESTORED', 'CAPABILITY_LEARNING_INPUT_INVALID'].includes(error.message)) throw error;
      available = false;
    }
    const stored = available ? this.dependencies.repository.preview(id) : null;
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
      learningAttemptId: id,
      problemId: attempt.problemId,
      state: attempt.state,
      revision: attempt.revision,
      reasonCode: attempt.reasonCode,
      explanation: available ? attempt.explanation : null,
      createdAtMs: attempt.createdAtMs,
      updatedAtMs: attempt.updatedAtMs,
      preview,
      qualification: 'UNQUALIFIED' as const,
    };
  }

  private evidence(attempt: LearningAttempt, acceptedStep = false) {
    const { repository, dataLifecycle, sourceEvidence } = this.dependencies;
    if (attempt.lineageRefs.length === 0) throw new Error('CAPABILITY_LEARNING_INPUT_INVALID');
    if (repository.restoreEpoch() !== attempt.inputCut.restoreEpoch) throw new Error('CAPABILITY_LEARNING_RESTORED');
    if (!acceptedStep) {
      if (!this.dependencies.learningEnabled()) throw new Error('CAPABILITY_LEARNING_PAUSED');
      if (this.dependencies.findProblem(attempt.problemId, attempt.userId)?.revision !== attempt.inputCut.problemRevision)
        throw new Error('CAPABILITY_LEARNING_PROBLEM_CHANGED');
      const grant = dataLifecycle.dataUseGrant(attempt.permissionId);
      if (
        grant?.state !== 'granted' ||
        grant.userId !== attempt.userId ||
        grant.generation !== attempt.permissionGeneration ||
        !dataUseGrantCovers('EVOLUTION_ANALYSIS', grant.scope, exactDataUseScope({ operation: attempt.learningAttemptId, source: attempt.inputCutDigest }))
      )
        throw new Error('CAPABILITY_LEARNING_PERMISSION_REQUIRED');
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
    if (claim.ownerId === this.participantId) this.dependencies.repository.failClaim(claim, failure.errorCode);
  }

  async executeClaim(claim: OwnerWorkClaim, signal: AbortSignal): Promise<void> {
    const { repository, dataLifecycle } = this.dependencies;
    const attempt = repository.forClaim(claim);
    if (attempt === null || claim.ownerId !== this.participantId || signal.aborted) throw new Error('CAPABILITY_BUILD_CLAIM_STALE');
    const evidence = this.evidence(attempt);
    const request = buildCapabilityBuildRequest({ question: evidence[0]!.quote, evidence });
    const access = await this.dependencies.resolveModel(attempt.modelSnapshot);
    const attemptId = randomUUID();
    const authorized = (): boolean => {
      if (signal.aborted || repository.forClaim(claim) === null || !access.isCurrent()) return false;
      try {
        this.evidence(attempt);
        return true;
      } catch {
        return false;
      }
    };
    repository.modelAttempts.reserveModelAttempt(
      {
        attemptId,
        workId: claim.workId,
        claimToken: claim.claimToken,
        unitKey: attempt.learningAttemptId,
        arm: 'PROPOSAL',
        callKind: 'CAPABILITY_BUILD',
        roundNo: 1,
        ordinal: repository.nextBuildOrdinal(claim.workId),
        profileId: access.snapshot.profileId,
        profileGeneration: access.snapshot.profileGeneration,
        permissionId: access.permissionId,
        permissionGeneration: access.permissionGeneration,
        destinationFingerprint: access.snapshot.destinationFingerprint,
        budgetRevision: repository.modelAttempts.currentModelBudgetRevision(),
      },
      Date.now(),
      authorized,
    );
    const result = await access.adapter.build(request, {
      signal,
      deadlineMs: Math.min(claim.deadlineMs, Date.now() + access.timeoutMs),
      attempt: {
        beforeSend: () => repository.modelAttempts.sendModelAttempt(attemptId, claim.claimToken, Date.now(), authorized),
        settle: (usage) => repository.modelAttempts.settleModelAttempt({ attemptId, ...usage, nowMs: Date.now() }),
      },
    });
    repository.transact(() => {
      if (signal.aborted || repository.forClaim(claim) === null) throw new Error('CAPABILITY_BUILD_CLAIM_STALE');
      this.evidence(attempt, true);
      if (result.kind !== 'BUILT') {
        repository.settleBuild(claim, 'REJECTED', result.kind, result.kind === 'INSUFFICIENT_INPUT' ? `${result.reason}\n${result.question}` : result.reason);
        return;
      }
      const specification = GeneratedCapabilitySpecSchema.parse(result.specification);
      const revision: CapabilityRevision = {
        capabilityId: attempt.learningAttemptId,
        revisionId: randomUUID(),
        parentRevisionId: null,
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

  readonly training: ActionTrainingPort = {
    current: (execution, acceptedStep = false) => this.currentTraining(execution, acceptedStep),
    output: (execution, nodeId) =>
      this.currentTraining(execution) === null ? null : this.dependencies.repository.artifactOutput(execution.executionId, nodeId),
    elapsedMs: (executionId) => this.dependencies.repository.computationElapsedMs(executionId),
    record: (input) => {
      if (this.currentTraining(input.execution, input.result.status !== 'INPUT_READY') === null) throw new Error('ACTION_TRAINING_INPUT_INVALIDATED');
      return this.dependencies.repository.recordArtifact(input);
    },
    finish: (execution) => {
      if (this.currentTraining(execution) === null) throw new Error('ACTION_TRAINING_INPUT_INVALIDATED');
      this.dependencies.repository.finishTraining(execution.executionId);
    },
    fail: (execution, code) => this.dependencies.repository.failTraining(execution.executionId, code),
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
      permit.revision.capabilityId !== permit.learningAttempt.learningAttemptId ||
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
