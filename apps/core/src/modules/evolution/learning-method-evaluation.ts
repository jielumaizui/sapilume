import { randomInt, randomUUID } from 'node:crypto';
import type { SqliteEvolutionRepository } from '../../adapters/sqlite/evolution-repository.js';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import type { CapabilityBuildSnapshot } from './capability-build-model.js';
import {
  CAPABILITY_DETERMINISTIC_MAX_MODEL_CALLS,
  CAPABILITY_EVALUATION_MAX_MODEL_CALLS,
  CAPABILITY_PROTOCOL_PROMPT_VERSION,
  CAPABILITY_SELECTOR_VERSION,
} from './capability-evaluation-protocol.js';
import type { CapabilityLearningRepository } from './capability-learning-contract.js';
import type { LearningMethodRef } from './learning-method-contract.js';
import { LEARNER_TRAINING_FAMILIES, type LearningMethodFact, validateLearningMethodFacts } from './learning-method-facts.js';
import { LEARNING_METHOD_BUILD_VERSION } from './learning-method-model.js';
import {
  assessLearningMethodProtocol,
  type LearningMethodProtocol,
  LearningMethodProtocolSchema,
  learningMethodContractCurrent,
  learningMethodSequence,
} from './learning-method-protocol.js';
import { type LearningMethodActivationView, LearningMethodComparisonViewSchema } from './learning-method-view.js';

/** The fixed outer evaluator owns selection; the generated learner has no reference to this port. */
export class LearningMethodEvaluation {
  constructor(
    private readonly dependencies: {
      repository: SqliteEvolutionRepository;
      learning: CapabilityLearningRepository;
      currentMethod: () => LearningMethodRef;
      runtimeDigest: string;
      modelSnapshot: () => CapabilityBuildSnapshot | null;
      dailyModelCalls: () => number;
      modelTokenLimit: (model: CapabilityBuildSnapshot) => number;
      inputCurrent: (id: string) => boolean;
      startLeaf: (protocol: LearningMethodProtocol, phase: 'TRAINING' | 'VERIFICATION', ordinal: number, candidateId: string) => void;
      remainingRetries: (evaluationId: string, failureCode: string) => number;
      retryLeaf: (evaluationId: string, failureCode: string) => 'CREATED' | 'DEFERRED' | 'NONE';
      onQualified: (evaluationId: string) => void;
      activationView: (evaluationId: string) => LearningMethodActivationView | null;
      stopChildren: (evaluationId: string, reasonCode: string) => void;
    },
  ) {}

  deferRetry(evaluationId: string): boolean {
    return this.dependencies.repository.deferLearningMethodRetry(evaluationId);
  }

  read(evaluationId: string, available: boolean) {
    const { repository, learning } = this.dependencies,
      protocol = repository.learningMethodProtocol(evaluationId),
      outcome = repository.learningMethodOutcome(evaluationId);
    if (outcome === null) return null;
    const result = outcome.resultJson === null ? null : (JSON.parse(outcome.resultJson) as { state?: string }),
      training = repository.learningMethodLeaves(evaluationId, 'TRAINING'),
      verification = repository.learningMethodLeaves(evaluationId, 'VERIFICATION'),
      ended = (state: string) => !['BUILDING', 'TRAINING', 'PROPOSING', 'QUEUED', 'RUNNING', 'AWAITING_JUDGMENT'].includes(state),
      revision = available ? (learning.historicalRevision(repository.learningMethodCandidate(evaluationId))?.revision ?? null) : null,
      usage = repository.learningMethodUsage(evaluationId);
    return LearningMethodComparisonViewSchema.parse({
      state: !available
        ? 'INVALIDATED'
        : ['INVALIDATED', 'CANCELLED'].includes(outcome.state)
          ? outcome.state
          : (result?.state ??
            (outcome.state === 'INSUFFICIENT'
              ? 'INCONCLUSIVE'
              : ['FAIL', 'NO_CANDIDATE'].includes(outcome.state)
                ? 'REJECTED'
                : verification.length > 0
                  ? 'COMPARING'
                  : training.length > 0
                    ? 'TRAINING'
                    : 'NOT_STARTED')),
      title: revision?.specification.title ?? null,
      completedTrainingAttempts: training.filter((row) => ended(row.state)).length,
      completedAttempts: verification.filter((row) => ended(row.state)).length,
      requiredAttempts: 24,
      minimumDays: protocol?.budget.minimumDays ?? null,
      validUntilMs: outcome.validUntilMs,
      budgetWait: repository.learningMethodWaiting(evaluationId),
      modelCalls: usage.modelCalls,
      tokens: usage.tokens,
      activation: available ? this.dependencies.activationView(evaluationId) : null,
    });
  }

  prepare(input: {
    userId: string;
    programmeId: string;
    learningAttemptId: string;
    model: CapabilityBuildSnapshot;
    facts: readonly LearningMethodFact[];
    validUntilMs: number;
  }) {
    validateLearningMethodFacts(input.facts);
    const now = Date.now(),
      daily = this.dependencies.dailyModelCalls(),
      modelEnvelopeCalls = 1 + 6 * 3 + 24 * 3 * CAPABILITY_EVALUATION_MAX_MODEL_CALLS,
      effectEnvelope = daily > 0 && Math.ceil(modelEnvelopeCalls / daily) <= (input.validUntilMs - now) / 86400000 ? 'BOUNDED_MODEL' : 'DETERMINISTIC_ONLY',
      maxModelCalls = effectEnvelope === 'BOUNDED_MODEL' ? modelEnvelopeCalls : 1 + 6 * 3 + 24 * 3 * CAPABILITY_DETERMINISTIC_MAX_MODEL_CALLS,
      availableEvaluationSlots = this.dependencies.repository.availableEvaluationSlots(),
      minimumDays = daily === 0 ? null : Math.ceil(maxModelCalls / daily),
      seeds = new Set<number>(),
      seed = () => {
        const start = randomInt(1, 0x100000000);
        for (let offset = 0; offset <= seeds.size + 1; offset++) {
          const value = (start + offset) >>> 0;
          if (value !== 0 && !seeds.has(value)) {
            seeds.add(value);
            return value;
          }
        }
        throw new Error('LEARNING_METHOD_SEED_CAPACITY');
      };
    const families = ['TIME_ALIGNMENT', 'UNIT_CONVERSION', 'GROUP_MIXTURE'] as const;
    const goals = {
      TIME_ALIGNMENT: 'Compare change within exact time windows; ignore boundary and out-of-window events.',
      UNIT_CONVERSION: 'Compare change after normalizing heterogeneous units; unknown conversions must remain incomparable.',
      GROUP_MIXTURE: 'Compare group changes separately and the aggregate; preserve distinct cohorts and do not infer causality.',
    };
    const protocol = LearningMethodProtocolSchema.parse({
      generatorVersion: 'CHANGE_ANALYSIS_COMPARISON_CASES_V2',
      selectorVersion: CAPABILITY_SELECTOR_VERSION,
      promptVersion: CAPABILITY_PROTOCOL_PROMPT_VERSION,
      learnerPromptVersion: LEARNING_METHOD_BUILD_VERSION,
      version: 'LEARNING_METHOD_PROTOCOL_V1',
      effectEnvelope,
      evaluationId: randomUUID(),
      learningAttemptId: input.learningAttemptId,
      facts: input.facts,
      trainingFamilies: LEARNER_TRAINING_FAMILIES,
      trainingSeeds: Array.from({ length: 6 }, seed),
      trainingGapIds: Array.from({ length: 3 }, () => randomUUID()),
      gaps: Array.from({ length: 6 }, (_, index) => ({
        gapId: randomUUID(),
        family: families[Math.floor(index / 2)]!,
        goal: goals[families[Math.floor(index / 2)]!],
        seeds: Array.from({ length: 4 }, seed),
      })),
      oldMethod: this.dependencies.currentMethod(),
      model: input.model,
      runtimeDigest: this.dependencies.runtimeDigest,
      schemaVersion: this.dependencies.repository.capabilitySchemaVersion(),
      initialLibrary: this.dependencies.repository.activeCapabilityLibrary(input.userId),
      bootstrapSeed: seed(),
      candidateLimit: 1,
      budget: {
        maxModelCalls,
        maxTokens: maxModelCalls * this.dependencies.modelTokenLimit(input.model),
        maxTokensPerCall: this.dependencies.modelTokenLimit(input.model),
        maxElapsedMs: 90 * 15 * 60_000,
        dailyModelCalls: daily,
        minimumDays,
        requiredEvaluationSlots: 91,
        availableEvaluationSlots,
        evidenceAvailability:
          availableEvaluationSlots < 91 || minimumDays === null || minimumDays > (input.validUntilMs - now) / 86400000 ? 'EVIDENCE_UNAVAILABLE' : 'AVAILABLE',
      },
      createdAtMs: now,
      validUntilMs: input.validUntilMs,
    });
    this.dependencies.repository.freezeLearningMethodProtocol(input.programmeId, protocol);
    return { gapId: null, evaluationId: protocol.evaluationId, gapGeneration: 1 };
  }

  execute(claim: OwnerWorkClaim, signal: AbortSignal): void {
    const { repository, learning } = this.dependencies;
    const id = repository.capabilityEvaluationForClaim(claim),
      protocol = id === null ? null : repository.learningMethodProtocol(id),
      candidateId = id === null ? null : repository.learningMethodCandidate(id);
    if (signal.aborted || id === null || protocol === null || candidateId === null) throw new Error('LEARNING_METHOD_EVALUATION_CLAIM_STALE');
    const settle = (state: 'PASS' | 'FAIL' | 'INSUFFICIENT' | 'INVALIDATED', result: unknown) => {
      repository.settleCapabilityProtocol(claim, state, result);
      if (state === 'PASS') this.dependencies.onQualified(id);
      else this.dependencies.stopChildren(id, `LEARNING_METHOD_OUTER_${state}`);
    };
    if (
      !learningMethodContractCurrent(protocol) ||
      protocol.runtimeDigest !== this.dependencies.runtimeDigest ||
      protocol.validUntilMs <= Date.now() ||
      protocol.schemaVersion !== repository.capabilitySchemaVersion() ||
      canonicalJsonScj1(protocol.model) !== canonicalJsonScj1(this.dependencies.modelSnapshot()) ||
      !this.dependencies.inputCurrent(protocol.learningAttemptId)
    ) {
      settle('INVALIDATED', { state: 'INVALIDATED', reasonCode: 'LEARNING_METHOD_DEPENDENCY_CHANGED' });
      return;
    }
    const usage = repository.learningMethodUsage(id);
    if (
      usage.tokens === null ||
      usage.modelCalls > protocol.budget.maxModelCalls ||
      usage.reservedTokens > protocol.budget.maxTokens ||
      usage.elapsedMs > protocol.budget.maxElapsedMs
    ) {
      settle(usage.tokens === null ? 'INSUFFICIENT' : 'FAIL', {
        state: 'INCONCLUSIVE',
        reasonCode: usage.tokens === null ? 'UNKNOWN_USAGE' : 'PROTOCOL_BUDGET_EXCEEDED',
        usage,
      });
      return;
    }
    const training = repository.learningMethodLeaves(id, 'TRAINING'),
      rows = repository.learningMethodLeaves(id, 'VERIFICATION'),
      leaves = [...training, ...rows];
    if (leaves.some((row) => row.state === 'INTERRUPTED_UNKNOWN')) {
      settle('INSUFFICIENT', { state: 'INCONCLUSIVE', reasonCode: 'UNKNOWN_LEARNING_ATTEMPT', completedAttempts: 0 });
      return;
    }
    if (leaves.some((row) => ['BUILDING', 'TRAINING', 'PROPOSING', 'QUEUED', 'RUNNING', 'AWAITING_JUDGMENT'].includes(row.state))) {
      repository.releaseCapabilityEvaluation(claim);
      return;
    }
    const retries = leaves.flatMap((row) => {
      const attempt = learning.find(row.learningAttemptId);
      if (row.evaluationId === null || attempt?.reasonCode == null) return [];
      const count = this.dependencies.remainingRetries(row.evaluationId, attempt.reasonCode);
      return count === 0 ? [] : [{ evaluationId: row.evaluationId, failureCode: attempt.reasonCode, count, phase: attempt.comparison!.phase }];
    });
    const resourcesReady = () => {
      const trainingCandidates = 3 * (6 - training.length) + retries.filter((row) => row.phase === 'TRAINING').reduce((sum, row) => sum + row.count, 0),
        verificationCandidates = 3 * (24 - rows.length) + retries.filter((row) => row.phase === 'VERIFICATION').reduce((sum, row) => sum + row.count, 0),
        callWeight = protocol.effectEnvelope === 'BOUNDED_MODEL' ? CAPABILITY_EVALUATION_MAX_MODEL_CALLS : CAPABILITY_DETERMINISTIC_MAX_MODEL_CALLS;
      if (!repository.learningMethodBudget(id, 0) || usage.elapsedMs >= protocol.budget.maxElapsedMs) {
        if (protocol.validUntilMs <= Date.now()) settle('INVALIDATED', { state: 'INVALIDATED', reasonCode: 'LEARNING_METHOD_DEPENDENCY_CHANGED' });
        else settle('FAIL', { state: 'INCONCLUSIVE', reasonCode: 'PROTOCOL_BUDGET_EXHAUSTED', usage });
        return false;
      }
      // Preserve the protocol's planning weights; completed roots no longer need their unused retries.
      const estimatedCalls = Math.min(protocol.budget.maxModelCalls - usage.modelCalls, trainingCandidates + verificationCandidates * callWeight),
        wait = repository.learningMethodResourceWait(protocol, trainingCandidates + verificationCandidates, estimatedCalls);
      if (wait === null) return true;
      repository.releaseCapabilityEvaluation(claim, wait);
      return false;
    };
    const retry = retries[0];
    if (retry !== undefined) {
      if (!resourcesReady()) return;
      const result = this.dependencies.retryLeaf(retry.evaluationId, retry.failureCode);
      repository.releaseCapabilityEvaluation(
        claim,
        result === 'DEFERRED' ? { reason: 'BUDGET_CONFIGURATION_REQUIRED', nextDueAtMs: Math.min(Date.now() + 60_000, protocol.validUntilMs) } : undefined,
      );
      return;
    }
    if (training.length < 6) {
      if (!resourcesReady()) return;
      this.dependencies.startLeaf(protocol, 'TRAINING', training.length, candidateId);
      repository.releaseCapabilityEvaluation(claim);
      return;
    }
    if (training.some((row) => row.success === null)) {
      settle('INSUFFICIENT', { state: 'INCONCLUSIVE', reasonCode: 'UNAVAILABLE_TRAINING_ATTEMPT', trainingAttempts: 6 });
      return;
    }
    const trainingSequence = learningMethodSequence(protocol, 'TRAINING'),
      means = (arm: 'OLD' | 'NEW') =>
        trainingSequence
          .filter((item) => item.arm === arm)
          .reduce((sum, item) => sum + (training.find((row) => row.ordinal === item.ordinal)?.success ?? 0), 0) / 3;
    if (training.some((row) => row.criticalFailure === 1) || means('NEW') < 0.8 || means('NEW') < means('OLD')) {
      settle('FAIL', { state: 'REJECTED', reasonCode: 'LEARNING_METHOD_TRAINING_FAILED', trainingAttempts: 6 });
      return;
    }
    if (rows.length < 24) {
      if (!resourcesReady()) return;
      this.dependencies.startLeaf(protocol, 'VERIFICATION', rows.length, candidateId);
      repository.releaseCapabilityEvaluation(claim);
      return;
    }
    const result = assessLearningMethodProtocol(
      protocol,
      rows.map((row) => {
        const attempt = learning.find(row.learningAttemptId)!;
        const cost = learning.learningRootUsage(attempt.rootLearningAttemptId);
        return {
          ordinal: row.ordinal,
          success: row.success,
          tokens: cost.tokens,
          elapsedMs: cost.elapsedMs,
          rework: repository.learningMethodRework(attempt.rootLearningAttemptId),
          criticalFailure: row.criticalFailure === 1,
        };
      }),
    );
    settle(result.state === 'QUALIFIED' ? 'PASS' : result.state === 'REJECTED' ? 'FAIL' : 'INSUFFICIENT', { ...result, usage });
  }
}
