import { createHash, randomUUID } from 'node:crypto';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import type { CognitionModelCallOptions } from '../cognition/cognition-model-port.js';
import type { DataLifecycle } from '../data-lifecycle/data-lifecycle.js';
import { exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import {
  buildCapabilityBuildRequest,
  type CapabilityBuildAccess,
  type CapabilityBuildModelPort,
  type CapabilityBuildRequest,
  type CapabilityBuildSnapshot,
} from './capability-build-model.js';
import type { CapabilityEvaluation } from './capability-evaluation.js';
import { capabilityHasModelEffects } from './capability-evaluation-protocol.js';
import type { CapabilityLearningRepository, LearningAttempt } from './capability-learning-contract.js';
import { type CapabilityRevision, GeneratedCapabilitySpecSchema, GeneratedLearningMethodSpecSchema } from './capability-revision.js';
import type { EvolutionAttemptIdentity } from './evolution-model-attempt-persistence-contract.js';
import { buildLearningMethodRequest } from './learning-method-model.js';

interface ProducerDependencies {
  readonly repository: CapabilityLearningRepository;
  readonly evaluation: CapabilityEvaluation;
  readonly dataLifecycle: DataLifecycle;
  readonly resolveModel: (snapshot: CapabilityBuildSnapshot, sourceIds: readonly string[]) => Promise<CapabilityBuildAccess>;
  evidence(attempt: LearningAttempt, acceptedStep?: boolean): { alias: string; role: string; quote: string }[];
  availableCapabilities(
    evaluationId: string | null,
    snapshot: CapabilityBuildSnapshot,
  ): { capabilities: NonNullable<CapabilityBuildRequest['availableCapabilities']>; sourceIds: string[] };
  revise(evaluationId: string, code: string): void;
}
/** All learner variants share the exact builder cuts, model transport and physical fee owner. */
export class CapabilityCandidateProducer {
  constructor(private readonly dependencies: ProducerDependencies) {}
  async build(
    attempt: LearningAttempt,
    claim: OwnerWorkClaim,
    signal: AbortSignal,
    ownerKind: EvolutionAttemptIdentity['ownerKind'],
    nodeId = 1,
    producerInputJson?: string,
  ) {
    const { repository } = this.dependencies;
    const evidence = this.dependencies.evidence(attempt);
    const previous = attempt.retryOfLearningAttemptId === null ? null : repository.find(attempt.retryOfLearningAttemptId);
    const previousRevision = repository.storedRevision(previous?.candidateId ?? null);
    const library = this.dependencies.availableCapabilities(attempt.evaluationId, attempt.modelSnapshot);
    const trainingSources = () => [
      ...this.dependencies.evaluation.trainingSourceIds(attempt.evaluationId),
      ...this.dependencies.evaluation.trainingSourceIds(previous?.evaluationId ?? null),
    ];
    const revisionFeedback =
      previous === null
        ? undefined
        : {
            failureCode: previous.reasonCode!,
            previousSpecification: previousRevision?.role === 'TASK_METHOD' ? previousRevision.specification : null,
            trainingResults: previous.evaluationId === null ? [] : this.dependencies.evaluation.trainingFeedback(previous.evaluationId),
          };
    const request = buildCapabilityBuildRequest({
      effectEnvelope: this.dependencies.evaluation.effectEnvelope(attempt.evaluationId),
      question: this.dependencies.evaluation.comparisonGoal(attempt.evaluationId) ?? evidence[0]!.quote,
      evidence,
      availableCapabilities: library.capabilities,
      ...(producerInputJson === undefined ? {} : { producerInputJson }),
      trainingExamples:
        attempt.evaluationId === null || (revisionFeedback?.trainingResults.length ?? 0) >= 8
          ? []
          : this.dependencies.evaluation.trainingExamples(attempt.evaluationId),
      ...(revisionFeedback === undefined ? {} : { revisionFeedback }),
    });
    const sourceIds = [...attempt.lineageRefs.map((ref) => ref.sourceId), ...library.sourceIds, ...trainingSources()];
    return this.send(
      attempt,
      claim,
      signal,
      ownerKind,
      nodeId,
      sourceIds,
      request,
      () => {
        trainingSources();
        return canonicalJsonScj1(this.dependencies.availableCapabilities(attempt.evaluationId, attempt.modelSnapshot)) === canonicalJsonScj1(library);
      },
      (adapter, options) => adapter.build(request, options),
    );
  }

  private async send<T>(
    attempt: LearningAttempt,
    claim: OwnerWorkClaim,
    signal: AbortSignal,
    ownerKind: EvolutionAttemptIdentity['ownerKind'],
    nodeId: number,
    sourceIds: readonly string[],
    request: unknown,
    inputCurrent: () => boolean,
    call: (adapter: CapabilityBuildModelPort, options: CognitionModelCallOptions) => Promise<T>,
  ): Promise<T> {
    const { repository } = this.dependencies;
    const current = () => (ownerKind === 'EV_WORK' ? repository.forClaim(claim) !== null : repository.learnerClaimCurrent(claim, attempt.learningAttemptId));
    const access = await this.dependencies.resolveModel(attempt.modelSnapshot, sourceIds);
    if (!repository.protocolModelBudget(attempt.evaluationId, access.timeoutMs)) {
      throw new Error('CAPABILITY_PROTOCOL_BUDGET_EXHAUSTED');
    }
    const attemptId = randomUUID();
    const authorized = (): boolean => {
      if (signal.aborted || !current() || !access.isCurrent()) return false;
      try {
        this.dependencies.evidence(attempt);
        return inputCurrent();
      } catch {
        return false;
      }
    };
    const result = await call(access.adapter, {
      signal,
      deadlineMs: Math.min(claim.deadlineMs, Date.now() + access.timeoutMs),
      attempt: {
        beforeSend: (reservation) =>
          repository.transact(() => {
            repository.modelAttempts.reserveModelAttempt(
              {
                attemptId,
                workId: claim.workId,
                claimToken: claim.claimToken,
                unitKey: attempt.learningAttemptId,
                arm: 'PROPOSAL',
                ownerKind,
                callKind: 'CAPABILITY_BUILD',
                roundNo: 1,
                ordinal: ownerKind === 'EV_WORK' ? repository.nextBuildOrdinal(claim.workId) : nodeId,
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
            if (ownerKind === 'ACTION_EXECUTION')
              repository.reserveLearnerEffect(claim, attemptId, createHash('sha256').update(canonicalJsonScj1(request)).digest('hex'));
            repository.modelAttempts.sendModelAttempt(attemptId, claim.claimToken, Date.now(), authorized);
            if (ownerKind === 'ACTION_EXECUTION') repository.sendLearnerEffect(claim, attemptId);
          }),
        settle: (usage) => repository.modelAttempts.settleModelAttempt({ attemptId, ...usage, nowMs: Date.now() }),
      },
    });
    return result;
  }

  async executeLearningMethod(claim: OwnerWorkClaim, signal: AbortSignal): Promise<void> {
    const { repository } = this.dependencies,
      attempt = repository.forClaim(claim);
    const protocol = attempt?.evaluationId == null ? null : repository.learningMethodProtocol(attempt.evaluationId);
    if (attempt?.outputRole !== 'LEARNING_METHOD' || protocol === null) throw new Error('LEARNING_METHOD_BUILD_CLAIM_INVALID');
    const question = this.dependencies.evidence(attempt)[0]!.quote;
    const request = buildLearningMethodRequest(question, protocol.facts);
    const result = await this.send(
      attempt,
      claim,
      signal,
      'EV_WORK',
      1,
      attempt.lineageRefs.map((ref) => ref.sourceId),
      request,
      () => repository.protocolCurrent(attempt.evaluationId, Date.now()),
      (adapter, options) => adapter.buildLearningMethod(request, options),
    );
    repository.transact(() => {
      if (repository.forClaim(claim) === null || signal.aborted) throw new Error('CAPABILITY_BUILD_CLAIM_STALE');
      this.dependencies.evidence(attempt, true);
      if (result.kind !== 'BUILT') {
        repository.settleBuild(claim, 'REJECTED', result.kind, result.kind === 'INSUFFICIENT_INPUT' ? `${result.reason}\n${result.question}` : result.reason);
        return;
      }
      const specification = GeneratedLearningMethodSpecSchema.parse(result.specification);
      const previous = protocol.oldMethod.kind === 'LEARNED' ? repository.storedRevision(protocol.oldMethod.capabilityRevisionId) : null;
      const executable = (revision: CapabilityRevision) =>
        canonicalJsonScj1({ workflow: revision.specification.workflow, programs: revision.specification.programs });
      if (
        !specification.workflow.some((node) => node.kind === 'compute' || ('branch' in node && node.branch !== undefined)) ||
        (previous !== null && executable(previous) === canonicalJsonScj1({ workflow: specification.workflow, programs: specification.programs }))
      ) {
        repository.settleBuild(claim, 'REJECTED', 'LEARNING_METHOD_EXECUTABLE_CHANGE_REQUIRED', null);
        return;
      }
      const revision: Extract<CapabilityRevision, { role: 'LEARNING_METHOD' }> = {
        capabilityId: previous?.capabilityId ?? attempt.learningAttemptId,
        revisionId: randomUUID(),
        parentRevisionId: previous?.revisionId ?? null,
        role: 'LEARNING_METHOD',
        specification,
        programDigests: Object.fromEntries(
          specification.programs.map(({ programId, sourceUtf8 }) => [programId, createHash('sha256').update(sourceUtf8).digest('hex')]),
        ),
        producerCutRef: attempt.inputCutDigest,
        learningAttemptId: attempt.learningAttemptId,
        lineageRefs: [...new Set(attempt.lineageRefs.map((ref) => ref.sourceRevisionId))],
        runtimeContract: 'JSON_PURE_V1',
        digestContract: 'CANONICAL_JSON_V1',
        createdAtMs: Date.now(),
      };
      repository.publishRevision(claim, revision);
      try {
        this.dependencies.evidence(attempt);
      } catch (error) {
        repository.settleBuild(claim, 'FAILED', error instanceof Error ? error.message : 'CAPABILITY_LEARNING_PERMISSION_REQUIRED', null);
        return;
      }
      repository.queueLearningMethod(claim, revision.revisionId);
    });
  }

  createRevision(attempt: LearningAttempt, raw: unknown): Extract<CapabilityRevision, { role: 'TASK_METHOD' }> {
    const { repository } = this.dependencies;
    const specification = GeneratedCapabilitySpecSchema.parse(raw);
    const library = this.dependencies.evaluation.initialLibrary(attempt.evaluationId);
    if (
      (specification.dependencies ?? []).some(
        (ref) =>
          !library.some((item) => canonicalJsonScj1(item) === canonicalJsonScj1(ref)) ||
          repository.storedRevision(ref.revisionId)?.role !== 'TASK_METHOD' ||
          (repository.storedRevision(ref.revisionId)?.specification.dependencies?.length ?? 0) !== 0,
      )
    )
      throw new Error('CAPABILITY_DEPENDENCY_BINDING_INVALID');
    const expectedClass = repository.protocolProblemClass(attempt.evaluationId);
    if (expectedClass !== null && specification.problemClass !== expectedClass) throw new Error('CAPABILITY_PROBLEM_CLASS_MISMATCH');
    const previous = attempt.retryOfLearningAttemptId === null ? null : repository.find(attempt.retryOfLearningAttemptId);
    const capabilityId = repository.protocolCapabilityId(attempt.evaluationId) ?? attempt.learningAttemptId;
    const revision: Extract<CapabilityRevision, { role: 'TASK_METHOD' }> = {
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
    if (
      this.dependencies.evaluation.effectEnvelope(attempt.evaluationId) === 'DETERMINISTIC_ONLY' &&
      capabilityHasModelEffects(revision, (id) => repository.storedRevision(id))
    )
      throw new Error('CAPABILITY_EFFECT_ENVELOPE_EXCEEDED');
    return revision;
  }

  async executeBuiltin(claim: OwnerWorkClaim, signal: AbortSignal): Promise<void> {
    const { repository, dataLifecycle } = this.dependencies;
    const attempt = repository.forClaim(claim);
    if (attempt === null || claim.ownerId !== 'evolution-capability-build' || signal.aborted) throw new Error('CAPABILITY_BUILD_CLAIM_STALE');
    const result = await this.build(attempt, claim, signal, 'EV_WORK');
    repository.transact(() => {
      if (signal.aborted || repository.forClaim(claim) === null) throw new Error('CAPABILITY_BUILD_CLAIM_STALE');
      this.dependencies.evidence(attempt, true);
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
      let revision: Extract<CapabilityRevision, { role: 'TASK_METHOD' }>;
      try {
        revision = this.createRevision(attempt, result.specification);
      } catch (error) {
        const code = error instanceof Error && /^[A-Z][A-Z0-9_]{1,63}$/u.test(error.message) ? error.message : 'MODEL_OUTPUT_INVALID';
        repository.settleBuild(claim, 'FAILED', code, null);
        if (attempt.evaluationId !== null) this.dependencies.revise(attempt.evaluationId, code);
        return;
      }
      repository.publishRevision(claim, revision);
      try {
        this.dependencies.evidence(attempt);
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
}
