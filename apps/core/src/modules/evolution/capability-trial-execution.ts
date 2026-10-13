import { createHash, randomUUID } from 'node:crypto';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { OwnerWorkClaim } from '../../support/durable-work/owner-work-contract.js';
import { BASELINE_BUDGET, BASELINE_GRAPH, BASELINE_METHOD_DIGEST, BASELINE_METHOD_VERSION } from '../action/action-contract.js';
import type { ActionExperimentPort } from '../action/action-experiment-port.js';
import { CAPABILITY_COMPUTATION_BUDGET, TASK_METHOD_MODEL_CALL_LIMIT, TEMPORARY_METHOD_VERSION } from '../action/action-method-port.js';
import type { FrozenActionExecution } from '../action/action-persistence-port.js';
import type { ActionModelAccess } from '../action/problem-analysis-model.js';
import { type ActionModelSnapshot, PROBLEM_ANALYSIS_PROMPT_VERSION, ProblemAnalysisResultSchema } from '../action/problem-analysis-model.js';
import type { DataLifecycle } from '../data-lifecycle/data-lifecycle.js';
import { dataUseGrantCovers, exactDataUseScope } from '../data-lifecycle/data-lifecycle-contract.js';
import type { SourceEvidence } from '../source-evidence/source-evidence.js';
import {
  buildCapabilityBuildRequest,
  type CapabilityBuildAccess,
  type CapabilityBuildSnapshot,
  CapabilityBuildSnapshotSchema,
} from './capability-build-model.js';
import { capabilityCaseSourceIds, readCapabilityCaseInput } from './capability-case-evidence.js';
import {
  CAPABILITY_PROTOCOL_PROMPT_VERSION,
  CAPABILITY_SELECTOR_VERSION,
  type CapabilityArm,
  capabilityHasModelEffects,
} from './capability-evaluation-protocol.js';
import type { CapabilityLearning } from './capability-learning.js';
import type { CapabilityLearningRepository } from './capability-learning-contract.js';
import { type CapabilityDependencyRef, CapabilityRevisionSchema, capabilityDigest } from './capability-revision.js';
import type { CapabilityTrialBinding, CapabilityTrialRepository } from './capability-trial-contract.js';

interface TrialActionStore {
  accept(input: {
    purpose: 'TRAIN' | 'EVALUATE';
    methodKind?: 'TEMPORARY';
    firstNodeId?: number;
    capabilityRevisionId?: string;
    experimentPermitId: string;
    executionId: string;
    invocationId: string;
    userId: string;
    problemId: string;
    callerKey: string;
    requestId: string;
    payloadDigest: string;
    methodVersion: string;
    methodDigest: string;
    graphJson: string;
    budgetJson: string;
    inputCutJson: string;
    inputCutDigest: string;
    modelSnapshot: ActionModelSnapshot | null;
    restoreEpoch: number;
    permissionId: string;
    permissionGeneration: number;
    deletionGeneration: number;
    nowMs: number;
  }): unknown;
  reserveExperimentalEffect(claim: OwnerWorkClaim, attemptId: string, inputDigest: string): void;
  sentExperimentalEffect(claim: OwnerWorkClaim, attemptId: string): void;
  advance(claim: OwnerWorkClaim, next: number, resultRef: string | null): void;
  parkModel(claim: OwnerWorkClaim, reasonCode: string, nowMs: number): void;
  stepAttempt(claim: OwnerWorkClaim): number;
}

/** EV signs a case-scoped experiment; its generated method uses the ordinary Action executor. */
export class CapabilityTrialExecution {
  constructor(
    private readonly dependencies: {
      repository: CapabilityTrialRepository;
      sourceEvidence: SourceEvidence;
      learningStore: CapabilityLearningRepository;
      learning: CapabilityLearning;
      actions: TrialActionStore;
      dataLifecycle: DataLifecycle;
      modelSnapshot: () => CapabilityBuildSnapshot | null;
      runtimeDigest: string;
      resolveBuildModel: (snapshot: CapabilityBuildSnapshot, sourceIds: readonly string[]) => Promise<CapabilityBuildAccess>;
    },
  ) {}

  evaluationCurrent(evaluationId: string): boolean {
    const protocol = this.dependencies.repository.capabilityProtocol(evaluationId);
    const candidate = this.dependencies.repository.capabilityEvaluationCandidate(evaluationId);
    return (
      protocol !== null &&
      candidate !== null &&
      protocol.validUntilMs > Date.now() &&
      protocol.runtimeDigest === this.dependencies.runtimeDigest &&
      protocol.schemaVersion === this.dependencies.repository.capabilitySchemaVersion() &&
      protocol.selectorVersion === CAPABILITY_SELECTOR_VERSION &&
      protocol.promptVersion === CAPABILITY_PROTOCOL_PROMPT_VERSION &&
      canonicalJsonScj1(protocol.model) === canonicalJsonScj1(this.dependencies.modelSnapshot()) &&
      this.dependencies.learning.inputCurrent(candidate.learningAttemptId)
    );
  }

  issueTrial(input: { evaluationId: string; caseId: string; repeatIndex: number; arm: CapabilityArm }): string {
    const { evaluationId, caseId, repeatIndex, arm } = input;
    const { repository, learningStore, dataLifecycle } = this.dependencies;
    return repository.transact(() => {
      const candidate = repository.capabilityEvaluationCandidate(evaluationId);
      const attempt = candidate === null ? null : learningStore.find(candidate.learningAttemptId);
      const protocol = repository.capabilityProtocol(evaluationId);
      if (candidate === null || attempt === null || protocol === null || !this.evaluationCurrent(evaluationId))
        throw new Error('CAPABILITY_TRIAL_NOT_PERMITTED');
      const executionId = randomUUID();
      const trial = repository.reserveCapabilityTrial({ evaluationId, caseId, arm, repeatIndex, executionId });
      if (trial.executionId !== null) return trial.executionId;
      const revision = trial.methodRevisionId === null ? null : repository.capabilityTrialMethod(trial.methodRevisionId);
      if (trial.methodRevisionId !== null && revision === null) throw new Error('CAPABILITY_METHOD_UNAVAILABLE');
      const inputCut = { ...attempt.inputCut, refs: [] };
      const inputCutDigest = createHash('sha256')
        .update(canonicalJsonScj1({ inputCut, permitId: trial.permitId }))
        .digest('hex');
      const grant = dataLifecycle.grantUse({
        useKind: 'CAPABILITY_EXECUTION',
        userId: attempt.userId,
        scope: exactDataUseScope({ operation: executionId, source: inputCutDigest }),
      });
      this.dependencies.actions.accept({
        purpose: trial.purpose,
        ...(arm === 'B' ? { methodKind: 'TEMPORARY' as const, firstNodeId: 0 } : {}),
        ...(revision === null ? {} : { capabilityRevisionId: revision.revisionId }),
        experimentPermitId: trial.permitId,
        executionId,
        invocationId: randomUUID(),
        userId: attempt.userId,
        problemId: attempt.problemId,
        callerKey: `evolution-trial:${trial.trialId}`,
        requestId: trial.trialId,
        payloadDigest: inputCutDigest,
        methodVersion: arm === 'B' ? TEMPORARY_METHOD_VERSION : (revision?.revisionId ?? BASELINE_METHOD_VERSION),
        methodDigest:
          arm === 'B'
            ? createHash('sha256')
                .update(TEMPORARY_METHOD_VERSION + inputCutDigest)
                .digest('hex')
            : revision === null
              ? BASELINE_METHOD_DIGEST
              : capabilityDigest(revision),
        graphJson: revision === null && arm !== 'B' ? canonicalJsonScj1(BASELINE_GRAPH) : '[]',
        budgetJson: canonicalJsonScj1(revision === null && arm !== 'B' ? BASELINE_BUDGET : CAPABILITY_COMPUTATION_BUDGET),
        inputCutJson: canonicalJsonScj1(inputCut),
        inputCutDigest,
        modelSnapshot: { ...protocol.model, promptVersion: PROBLEM_ANALYSIS_PROMPT_VERSION },
        restoreEpoch: inputCut.restoreEpoch,
        permissionId: grant.permissionId,
        permissionGeneration: grant.generation,
        deletionGeneration: inputCut.deletionGeneration,
        nowMs: Date.now(),
      });
      repository.bindCapabilityTrial(trial.trialId, executionId);
      return executionId;
    });
  }

  private binding(execution: FrozenActionExecution, acceptedStep = false): CapabilityTrialBinding | null {
    if (!['TRAIN', 'EVALUATE'].includes(execution.purpose) || execution.experimentPermitId === null) return null;
    const binding = this.dependencies.repository.capabilityTrialBinding(execution.experimentPermitId, execution.executionId, execution.userId);
    if (
      binding === null ||
      binding.restoreEpoch !== execution.restoreEpoch ||
      binding.restoreEpoch !== this.dependencies.learningStore.restoreEpoch() ||
      binding.validUntilMs <= Date.now() ||
      (!acceptedStep &&
        (binding.runtimeDigest !== this.dependencies.runtimeDigest ||
          binding.schemaVersion !== this.dependencies.repository.capabilitySchemaVersion() ||
          binding.selectorVersion !== CAPABILITY_SELECTOR_VERSION ||
          binding.promptVersion !== CAPABILITY_PROTOCOL_PROMPT_VERSION)) ||
      !this.dependencies.learning.inputCurrent(binding.learningAttemptId, acceptedStep)
    )
      return null;
    const attempt = this.dependencies.learningStore.find(binding.learningAttemptId);
    if (attempt === null) return null;
    const inputCut = { ...attempt.inputCut, refs: [] };
    if (
      canonicalJsonScj1(inputCut) !== canonicalJsonScj1(execution.initialCut) ||
      execution.currentRefs.length !== 0 ||
      createHash('sha256')
        .update(canonicalJsonScj1({ inputCut, permitId: execution.experimentPermitId }))
        .digest('hex') !== execution.inputCutDigest
    )
      return null;
    let snapshot: CapabilityBuildSnapshot;
    try {
      snapshot = CapabilityBuildSnapshotSchema.parse(JSON.parse(binding.modelSnapshotJson));
    } catch {
      return null;
    }
    if (!acceptedStep && canonicalJsonScj1(snapshot) !== canonicalJsonScj1(this.dependencies.modelSnapshot())) return null;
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
    return binding;
  }

  dependency(execution: FrozenActionExecution, ref: CapabilityDependencyRef, acceptedStep = false) {
    const binding = this.binding(execution, acceptedStep);
    const protocol = binding === null ? null : this.dependencies.repository.capabilityProtocol(binding.evaluationId);
    const parent = this.methods.current(execution, acceptedStep);
    if (protocol === null || parent === null) return null;
    const libraryContains = (item: CapabilityDependencyRef) => protocol.initialLibrary.some((entry) => canonicalJsonScj1(entry) === canonicalJsonScj1(item));
    if (
      !libraryContains(ref) &&
      !(
        libraryContains({ capabilityId: parent.capabilityId, revisionId: parent.revisionId, digest: capabilityDigest(parent) }) &&
        parent.specification.dependencies?.some((item) => canonicalJsonScj1(item) === canonicalJsonScj1(ref))
      )
    )
      return null;
    const child = this.dependencies.learningStore.storedRevision(ref.revisionId);
    const attempt = child === null ? null : this.dependencies.learningStore.find(child.learningAttemptId);
    return child !== null &&
      attempt !== null &&
      child.capabilityId === ref.capabilityId &&
      capabilityDigest(child) === ref.digest &&
      (child.specification.dependencies?.length ?? 0) === 0 &&
      attempt.lineageRefs.every((source) => this.dependencies.sourceEvidence.isSourceRevisionAvailable(source.sourceId, source.sourceRevisionId))
      ? child
      : null;
  }

  private modelOptions(
    claim: OwnerWorkClaim,
    execution: FrozenActionExecution,
    access: ActionModelAccess | CapabilityBuildAccess,
    signal: AbortSignal,
    inputDigest: string,
  ): import('../cognition/cognition-model-port.js').CognitionModelCallOptions {
    const binding = this.binding(execution);
    const permit = execution.trainingPermitId === null ? null : this.dependencies.learningStore.permit(execution.trainingPermitId);
    const evaluationId = binding?.evaluationId ?? permit?.learningAttempt.evaluationId;
    if (binding === null && this.dependencies.learning.training.current(execution) === null) throw new Error('CAPABILITY_TRIAL_BINDING_INVALID');
    const attemptId = randomUUID();
    const authorized = () =>
      !signal.aborted &&
      access.isCurrent() &&
      (execution.trainingPermitId === null ? this.binding(execution) !== null : this.dependencies.learning.training.current(execution) !== null);
    return {
      signal,
      deadlineMs: Math.min(claim.deadlineMs, Date.now() + access.timeoutMs),
      attempt: {
        beforeSend: (reservation) => {
          this.dependencies.repository.transact(() => {
            if (
              execution.methodKind !== 'BUILTIN_BASELINE' &&
              execution.stepCursor > 0 &&
              evaluationId != null &&
              this.dependencies.repository.capabilityProtocol(evaluationId)?.effectEnvelope === 'DETERMINISTIC_ONLY'
            )
              throw new Error('CAPABILITY_EFFECT_ENVELOPE_EXCEEDED');
            if (evaluationId != null && !this.dependencies.repository.capabilityModelBudget(evaluationId, access.timeoutMs))
              throw new Error('CAPABILITY_PROTOCOL_BUDGET_EXHAUSTED');
            if (this.dependencies.repository.nextCapabilityModelOrdinal(execution.executionId) > TASK_METHOD_MODEL_CALL_LIMIT + (binding?.arm === 'B' ? 1 : 0))
              throw new Error('ACTION_MODEL_BUDGET_EXHAUSTED');
            this.dependencies.repository.reserveModelAttempt(
              {
                ownerKind: 'ACTION_EXECUTION',
                attemptId,
                workId: execution.executionId,
                claimToken: claim.claimToken,
                unitKey: binding?.trialId ?? execution.executionId,
                arm: 'BASELINE',
                callKind: binding?.arm === 'B' && execution.stepCursor === 0 ? 'CAPABILITY_BUILD' : 'PROBLEM_ANALYSIS',
                roundNo: 1,
                ordinal: this.dependencies.repository.nextCapabilityModelOrdinal(execution.executionId),
                profileId: access.snapshot.profileId,
                profileGeneration: access.snapshot.profileGeneration,
                permissionId: access.permissionId,
                permissionGeneration: access.permissionGeneration,
                inputPermissions: access.inputPermissions,
                destinationFingerprint: access.snapshot.destinationFingerprint,
                budgetRevision: this.dependencies.repository.currentModelBudgetRevision(),
                ...(reservation === undefined ? {} : { reservedTokens: reservation.estimatedInputTokens + reservation.maxOutputTokens }),
              },
              Date.now(),
              authorized,
            );
            this.dependencies.actions.reserveExperimentalEffect(claim, attemptId, inputDigest);
          });
          this.dependencies.repository.transact(() => {
            this.dependencies.repository.sendModelAttempt(attemptId, claim.claimToken, Date.now(), authorized);
            this.dependencies.actions.sentExperimentalEffect(claim, attemptId);
          });
        },
        settle: (usage: Parameters<NonNullable<import('../cognition/cognition-model-port.js').CognitionModelCallOptions['attempt']>['settle']>[0]) =>
          this.dependencies.repository.settleModelAttempt({ attemptId, ...usage, nowMs: Date.now() }),
      },
    };
  }

  readonly methods: ActionExperimentPort = {
    prepareModel: (claim, execution) =>
      this.dependencies.repository.transact(() => {
        if (execution.trainingPermitId === null ? this.binding(execution) === null : this.dependencies.learning.training.current(execution) === null)
          throw new Error('CAPABILITY_TRIAL_BINDING_INVALID');
        const budget = this.dependencies.repository.modelCallBudget(execution.executionId, claim.claimToken, 1, Date.now(), 'ACTION_EXECUTION');
        if (budget === 'CLAIM_STALE') throw new Error('ACTION_CLAIM_STALE');
        if (budget === 'READY') return true;
        this.dependencies.actions.parkModel(claim, budget, Date.now());
        return false;
      }),
    buildTemporary: async (claim, execution, signal) => {
      const binding = this.binding(execution);
      if (binding?.arm !== 'B' || execution.stepCursor !== 0 || binding.temporaryMethodJson !== null) throw new Error('CAPABILITY_TEMPORARY_METHOD_CONFLICT');
      if (!this.methods.prepareModel(claim, execution)) return;
      const { question, evidence } = this.methods.baselineRequest(execution);
      const snapshot = CapabilityBuildSnapshotSchema.parse(JSON.parse(binding.modelSnapshotJson));
      const library = this.dependencies.learning.availableCapabilities(binding.evaluationId, snapshot);
      const request = buildCapabilityBuildRequest({
        evidence,
        question: [
          'Temporarily solve only this input with the same bounded compute primitives.',
          'No persistent candidate, training assets or oracle are supplied.',
          question,
        ].join(' '),
        availableCapabilities: library.capabilities,
        trainingExamples: [],
        effectEnvelope: this.dependencies.repository.capabilityProtocol(binding.evaluationId)!.effectEnvelope,
      });
      const access = await this.dependencies.resolveBuildModel(snapshot, [...this.methods.modelSourceIds(execution), ...library.sourceIds]);
      const inputDigest = createHash('sha256').update(canonicalJsonScj1(request)).digest('hex');
      const result = await access.adapter.build(request, this.modelOptions(claim, execution, access, signal, inputDigest));
      this.dependencies.repository.transact(() => {
        if (signal.aborted || this.binding(execution, true) === null) throw new Error('CAPABILITY_TRIAL_BINDING_INVALID');
        if (result.kind !== 'BUILT') throw new Error('CAPABILITY_TEMPORARY_METHOD_NOT_BUILT');
        const protocol = this.dependencies.repository.capabilityProtocol(binding.evaluationId);
        const attempt = this.dependencies.learningStore.find(binding.learningAttemptId);
        if (protocol === null || attempt === null || result.specification.problemClass !== protocol.problemClass)
          throw new Error('CAPABILITY_METHOD_CLASS_INVALID');
        if (
          (result.specification.dependencies ?? []).some(
            (ref) =>
              !protocol.initialLibrary.some((item) => canonicalJsonScj1(item) === canonicalJsonScj1(ref)) ||
              (this.dependencies.learningStore.storedRevision(ref.revisionId)?.specification.dependencies?.length ?? 0) !== 0,
          )
        )
          throw new Error('CAPABILITY_DEPENDENCY_BINDING_INVALID');
        const revision = CapabilityRevisionSchema.parse({
          capabilityId: binding.trialId,
          revisionId: binding.trialId,
          parentRevisionId: null,
          role: 'TASK_METHOD',
          specification: result.specification,
          programDigests: Object.fromEntries(
            result.specification.programs.map(({ programId, sourceUtf8 }) => [programId, createHash('sha256').update(sourceUtf8).digest('hex')]),
          ),
          producerCutRef: inputDigest,
          learningAttemptId: binding.learningAttemptId,
          lineageRefs: [...new Set(attempt.lineageRefs.map(({ sourceRevisionId }) => sourceRevisionId))],
          runtimeContract: 'JSON_PURE_V1',
          digestContract: 'CANONICAL_JSON_V1',
          createdAtMs: binding.referenceTime,
        });
        if (protocol.effectEnvelope === 'DETERMINISTIC_ONLY' && capabilityHasModelEffects(revision, (id) => this.dependencies.learningStore.storedRevision(id)))
          throw new Error('CAPABILITY_EFFECT_ENVELOPE_EXCEEDED');
        this.dependencies.repository.saveTemporaryCapabilityMethod(execution.executionId, revision);
        this.dependencies.actions.advance(claim, 1, null);
      });
    },
    omitComputation: (execution, nodeId) => {
      if (execution.purpose !== 'EVALUATE') return false;
      const binding = this.binding(execution);
      if (binding?.arm !== 'ABLATION' || binding.methodRevisionId === null) return false;
      const method = this.dependencies.repository.capabilityTrialMethod(binding.methodRevisionId);
      return method?.specification.workflow.find((node) => node.kind === 'compute')?.nodeId === nodeId;
    },
    isCurrent: (execution, acceptedStep = false) => this.binding(execution, acceptedStep) !== null,
    baselineRequest: (execution) => {
      const input = JSON.parse(this.methods.input(execution)) as { evidence: { alias: string; role: string; quote: string }[] };
      return {
        question: [
          'Compare the before/after windows and per-group changes, normalize declared units, preserve incomparable inputs and unknown causality.',
          'Return the structured comparison as one claim text encoded as JSON with fields comparison:{before,after,delta},',
          'groups:[{group,before,after,delta}], support:OBSERVED_CHANGE or INCOMPARABLE, causality:UNKNOWN.',
        ].join(' '),
        context: '',
        evidence: input.evidence,
        observationAllowed: false,
      };
    },
    modelSourceIds: (execution) => {
      if (execution.trainingPermitId !== null) {
        const permit = this.dependencies.learningStore.permit(execution.trainingPermitId);
        if (permit === null || this.dependencies.learning.training.current(execution) === null) throw new Error('CAPABILITY_TRIAL_BINDING_INVALID');
        return permit.inputJson === null ? permit.learningAttempt.lineageRefs.map((ref) => ref.sourceId) : [];
      }
      const binding = this.binding(execution);
      if (binding?.inputKind === 'SYNTHETIC_PAYLOAD') return [];
      if (binding?.inputKind === 'SOURCE_EVIDENCE_REF' && binding.inputRefsJson !== null && binding.lineageRefsJson !== null)
        return capabilityCaseSourceIds(binding.inputRefsJson, binding.lineageRefsJson);
      throw new Error('CAPABILITY_CASE_INPUT_UNAVAILABLE');
    },
    modelOptions: (claim, execution, access, signal, inputDigest) => this.modelOptions(claim, execution, access, signal, inputDigest),
    commitModel: (claim, execution, result) => {
      if (this.binding(execution, true) === null) throw new Error('CAPABILITY_TRIAL_BINDING_INVALID');
      const artifactRef = this.methods.record({
        execution,
        nodeId: execution.stepCursor,
        stepAttempt: this.dependencies.actions.stepAttempt(claim),
        inputDigest: execution.inputCutDigest,
        result: { status: 'INPUT_READY', outputJson: canonicalJsonScj1(ProblemAnalysisResultSchema.parse(result)) },
      });
      this.dependencies.actions.advance(claim, 6, artifactRef);
    },
    modelResult: (execution, nodeId) => {
      const output = this.methods.output(execution, nodeId);
      return output === null ? null : ProblemAnalysisResultSchema.parse(JSON.parse(output));
    },
    current: (execution, acceptedStep = false) => {
      const binding = this.binding(execution, acceptedStep);
      if (binding?.arm === 'B' && execution.methodKind === 'TEMPORARY' && binding.temporaryMethodJson !== null) {
        try {
          const method = CapabilityRevisionSchema.parse(JSON.parse(binding.temporaryMethodJson));
          return method.revisionId === binding.trialId && method.learningAttemptId === binding.learningAttemptId ? method : null;
        } catch {
          return null;
        }
      }
      if (
        binding === null ||
        !['A', 'C', 'ABLATION'].includes(binding.arm) ||
        binding.methodRevisionId !== execution.capabilityRevisionId ||
        binding.methodRevisionId === null
      )
        return null;
      return this.dependencies.repository.capabilityTrialMethod(binding.methodRevisionId);
    },
    input: (execution) => {
      const binding = this.binding(execution);
      if (binding?.inputKind === 'SYNTHETIC_PAYLOAD' && binding.inputJson !== null) return binding.inputJson;
      if (binding?.inputKind === 'SOURCE_EVIDENCE_REF' && binding.inputRefsJson !== null && binding.lineageRefsJson !== null && binding.cutAtMs !== null)
        return readCapabilityCaseInput(this.dependencies.sourceEvidence, execution.userId, binding.inputRefsJson, binding.lineageRefsJson, binding.cutAtMs);
      throw new Error('CAPABILITY_CASE_INPUT_UNAVAILABLE');
    },
    inputReference: (execution) => canonicalJsonScj1({ kind: 'EV_CASE_PERMIT', permitId: execution.experimentPermitId }),
    referenceTime: (execution) => {
      const binding = this.binding(execution);
      if (binding === null) throw new Error('CAPABILITY_TRIAL_BINDING_INVALID');
      return binding.referenceTime;
    },
    evidenceCount: (execution) => {
      const input = JSON.parse(this.methods.input(execution)) as { evidence?: unknown[] };
      return Array.isArray(input.evidence) ? input.evidence.length : 0;
    },
    output: (execution, nodeId) =>
      this.binding(execution) === null ? null : this.dependencies.repository.capabilityTrialOutput(execution.executionId, nodeId),
    record: (input) => {
      const binding = this.binding(input.execution, input.acceptedStep === true || input.result.status !== 'INPUT_READY');
      if (binding === null) throw new Error('CAPABILITY_TRIAL_BINDING_INVALID');
      return this.dependencies.repository.recordCapabilityTrialArtifact(binding.trialId, input);
    },
    finish: (execution, artifactRef) => {
      if (this.binding(execution) === null) throw new Error('CAPABILITY_TRIAL_BINDING_INVALID');
      this.dependencies.repository.finishCapabilityTrial(execution.executionId, artifactRef);
    },
    fail: (execution, code) => this.dependencies.repository.failCapabilityTrial(execution.executionId, code),
  };
}
