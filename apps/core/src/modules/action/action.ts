import { createHash } from 'node:crypto';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import type { OwnerWorkClaim, OwnerWorkParticipant } from '../../support/durable-work/owner-work-contract.js';
import type { CognitionModelCallOptions } from '../cognition/cognition-model-port.js';
import type { ProblemSourceRef } from '../cognition/problem-thread.js';
import type { Context } from '../context/context.js';
import {
  type CapabilityDependencyRef,
  type CapabilityRevision,
  capabilityDigest,
  type JsonSchemaSubset,
  matchesJsonSchema,
} from '../evolution/capability-revision.js';
import { evolutionBudgetWaitReason } from '../evolution/evolution-model-attempt-persistence-contract.js';
import type { SourceCapabilityOutput } from '../source-evidence/source-capability-output.js';
import type { SourceEvidence } from '../source-evidence/source-evidence.js';
import { BASELINE_BUDGET, BASELINE_GRAPH, BASELINE_METHOD_DIGEST, BASELINE_METHOD_VERSION } from './action-contract.js';
import { readActionEvidence } from './action-evidence.js';
import type { ActionExperimentPort } from './action-experiment-port.js';
import { type ActionMethodPort, CAPABILITY_COMPUTATION_BUDGET, TEMPORARY_METHOD_VERSION } from './action-method-port.js';
import type { ActionWorkStore, FrozenActionExecution, ProblemExecutionPort } from './action-persistence-port.js';
import { baselineAnalysisResult, methodAnalysisResult, serializeAnalysisResult } from './analysis-result.js';
import {
  type ActionModelAccess,
  type ActionModelSnapshot,
  buildProblemAnalysisRequest,
  type ProblemAnalysisRequest,
  ProblemAnalysisResultSchema,
} from './problem-analysis-model.js';
import type { PureComputationPort, PureJsonExecutionResult } from './pure-computation.js';
import { resultValueAtPointer, resultViewEvidenceValid } from './result-view.js';
import { taskInferenceRequest, validateTaskInferenceResult } from './task-inference.js';

interface ActionDependencies {
  readonly store: ActionWorkStore;
  readonly problems: ProblemExecutionPort;
  readonly sourceEvidence: SourceEvidence;
  readonly outputs: SourceCapabilityOutput;
  readonly context: Context;
  readonly transact: <T>(operation: () => T) => T;
  readonly executionCurrent: (execution: FrozenActionExecution, acceptedStep?: boolean) => boolean;
  readonly resolveModel: (snapshot: ActionModelSnapshot | null, sourceIds: readonly string[]) => Promise<ActionModelAccess>;
  readonly claimLeaseMs: number;
  readonly methods?: ActionMethodPort;
  readonly capabilityDependency?: (execution: FrozenActionExecution, ref: CapabilityDependencyRef, acceptedStep?: boolean) => CapabilityRevision | null;
  readonly capabilitySourceRefs?: (revisionId: string) => readonly ProblemSourceRef[];
  readonly experiments?: ActionExperimentPort;
  readonly computation?: PureComputationPort;
}

function methodNext(
  node: { readonly next: number; readonly branch?: { readonly path: string; readonly equals: unknown; readonly next: number } | undefined },
  output: unknown,
): number {
  return node.branch !== undefined && resultValueAtPointer(output, node.branch.path) === node.branch.equals ? node.branch.next : node.next;
}

/** Finite methods share execution claims, input checks, budgets and terminal transitions. */
export class Action {
  constructor(private readonly dependencies: ActionDependencies) {}

  work(lane: 'MODEL' | 'MAINTENANCE'): OwnerWorkParticipant {
    const participantId = lane === 'MODEL' ? 'action-model' : 'action-maintenance';
    const owned = (claim: OwnerWorkClaim) => claim.ownerId === participantId;
    return {
      participantId,
      lane,
      recoverExpiredClaims: (nowMs) => this.dependencies.store.recoverExpired(nowMs),
      claimDue: (nowMs, limit) => this.dependencies.store.claimDue(lane, nowMs, limit, this.dependencies.claimLeaseMs),
      renewClaim: (claim, until) => owned(claim) && this.dependencies.store.renew(claim, until),
      executeClaim: async (claim, signal) => {
        if (!owned(claim)) throw new Error('ACTION_CLAIM_OWNER_INVALID');
        try {
          await this.execute(claim, signal);
        } catch (error) {
          if (error instanceof Error && /^[A-Z][A-Z0-9_]{1,63}$/u.test(error.message)) {
            throw Object.assign(new Error(error.message), { code: error.message });
          }
          throw error;
        }
      },
      failClaim: (claim, failure) => {
        if (!owned(claim)) return;
        this.dependencies.transact(() => {
          const execution = this.dependencies.store.frozen(claim.workId);
          const budgetWait = evolutionBudgetWaitReason(failure.errorCode);
          if (execution !== null && execution.purpose !== 'TASK' && budgetWait !== null && !this.dependencies.store.sentForClaim(claim)) {
            this.dependencies.store.parkModel(claim, budgetWait, Date.now());
            return;
          }
          this.dependencies.store.settleTerminal(claim, this.dependencies.store.sentForClaim(claim) ? 'INTERRUPTED_UNKNOWN' : 'FAILED', failure.errorCode);
          if (execution !== null && execution.purpose === 'EVALUATE') this.dependencies.experiments?.fail(execution, failure.errorCode);
          else if (execution !== null && execution.methodKind === 'LEARNED') this.dependencies.methods?.fail(execution, failure.errorCode);
        });
      },
    };
  }

  private current(claim: OwnerWorkClaim, signal: AbortSignal, acceptedStep = false): FrozenActionExecution {
    const execution = this.dependencies.store.frozen(claim.workId);
    if (signal.aborted || execution === null || !this.dependencies.store.owns(claim)) throw new Error('ACTION_CLAIM_STALE');
    if (execution.methodKind === 'TEMPORARY') {
      if (
        execution.purpose !== 'EVALUATE' ||
        execution.capabilityRevisionId !== null ||
        execution.methodVersion !== TEMPORARY_METHOD_VERSION ||
        execution.methodDigest !==
          createHash('sha256')
            .update(TEMPORARY_METHOD_VERSION + execution.inputCutDigest)
            .digest('hex') ||
        execution.graphJson !== '[]' ||
        execution.budgetJson !== canonicalJsonScj1(CAPABILITY_COMPUTATION_BUDGET) ||
        (execution.stepCursor > 0 && this.dependencies.methods?.current(execution, acceptedStep) == null)
      )
        throw new Error('ACTION_METHOD_BINDING_INVALID');
      if (execution.stepCursor > 0) {
        const revision = this.dependencies.methods!.current(execution, acceptedStep)!;
        for (const ref of revision.specification.dependencies ?? []) this.dependency(execution, revision, ref, acceptedStep);
      }
    } else if (execution.methodKind === 'LEARNED') {
      const revision = this.dependencies.methods?.current(execution, acceptedStep);
      if (
        execution.methodKind !== 'LEARNED' ||
        revision === undefined ||
        revision === null ||
        execution.capabilityRevisionId !== revision.revisionId ||
        execution.methodVersion !== revision.revisionId ||
        execution.methodDigest !== capabilityDigest(revision) ||
        execution.graphJson !== '[]' ||
        execution.budgetJson !== canonicalJsonScj1(CAPABILITY_COMPUTATION_BUDGET)
      )
        throw new Error('ACTION_METHOD_BINDING_INVALID');
      for (const ref of revision.specification.dependencies ?? []) this.dependency(execution, revision, ref, acceptedStep);
    } else if (
      execution.methodKind !== 'BUILTIN_BASELINE' ||
      execution.methodVersion !== BASELINE_METHOD_VERSION ||
      execution.methodDigest !== BASELINE_METHOD_DIGEST ||
      execution.graphJson !== canonicalJsonScj1(BASELINE_GRAPH) ||
      execution.budgetJson !== canonicalJsonScj1(BASELINE_BUDGET)
    ) {
      throw new Error('ACTION_METHOD_BINDING_INVALID');
    }
    if (!this.dependencies.executionCurrent(execution, acceptedStep)) throw new Error('ACTION_INPUT_OR_PERMISSION_INVALIDATED');
    if (execution.experimentPermitId === null) this.readEvidence(execution);
    return execution;
  }

  private readEvidence(execution: FrozenActionExecution) {
    return readActionEvidence(this.dependencies.sourceEvidence, execution);
  }

  private async execute(claim: OwnerWorkClaim, signal: AbortSignal): Promise<void> {
    const execution = this.current(claim, signal);
    if (execution.methodKind === 'TEMPORARY' && execution.stepCursor === 0) {
      if (this.dependencies.experiments === undefined) throw new Error('ACTION_EXPERIMENT_UNAVAILABLE');
      await this.dependencies.experiments.buildTemporary(claim, execution, signal);
      return;
    }
    if (execution.methodKind !== 'BUILTIN_BASELINE') {
      await this.executeMethod(claim, execution, signal);
      return;
    }
    switch (execution.stepCursor) {
      case 1: {
        if (execution.purpose === 'EVALUATE') this.dependencies.experiments?.input(execution);
        else this.readEvidence(execution);
        this.dependencies.transact(() => {
          this.current(claim, signal);
          this.dependencies.store.advance(claim, 2, execution.currentCutDigest);
        });
        return;
      }
      case 2: {
        if (execution.purpose === 'EVALUATE') {
          if (this.dependencies.experiments === undefined) throw new Error('ACTION_EXPERIMENT_UNAVAILABLE');
          this.dependencies.transact(() => {
            this.current(claim, signal);
            this.dependencies.store.advance(claim, 3, null);
          });
          return;
        }
        const problem = this.dependencies.problems.find(execution.problemId, execution.userId);
        if (problem?.question === null || problem === null || problem.goalSourceRevisionId === null || problem.goalEvidenceSpanId === null)
          throw new Error('ACTION_PROBLEM_UNAVAILABLE');
        const pack = await this.dependencies.context.prepareWorkshop({
          executionNodeId: execution.stepCursor,
          executionStepAttempt: this.dependencies.store.stepAttempt(claim),
          userId: execution.userId,
          commandId: problem.commandId,
          problemId: execution.problemId,
          executionId: execution.executionId,
          inputCutDigest: execution.inputCutDigest,
          permissionId: execution.permissionId,
          permissionGeneration: execution.permissionGeneration,
          goalSourceRevisionId: problem.goalSourceRevisionId,
          goalEvidenceSpanId: problem.goalEvidenceSpanId,
          inputEvidenceSpanIds: execution.currentRefs.map(({ evidenceSpanId }) => evidenceSpanId),
          taskText: problem.question,
          maxItems: 12,
          outputBudgetChars: 2200,
          deadlineMs: performance.now() + 5000,
          signal,
        });
        this.dependencies.transact(() => {
          this.current(claim, signal);
          this.dependencies.store.advance(claim, 3, pack.packId);
        });
        return;
      }
      case 3:
      case 5:
        await this.infer(claim, execution, signal);
        return;
      case 4: {
        const result = this.dependencies.store.modelResult(execution.executionId, 3);
        if (result?.kind !== 'NEEDS_OBSERVATION') throw new Error('ACTION_OBSERVATION_RESULT_MISSING');
        this.dependencies.transact(() => {
          this.current(claim, signal);
          const output = this.dependencies.outputs.record({
            executionId: execution.executionId,
            nodeId: 4,
            outputKind: 'OBSERVATION',
            userId: execution.userId,
            text: result.question,
            methodVersion: execution.methodVersion,
            methodDigest: execution.methodDigest,
            inputCutDigest: execution.currentCutDigest,
            inputRefs: execution.currentRefs,
            permissionGeneration: execution.permissionGeneration,
            deletionGeneration: execution.deletionGeneration,
          });
          this.dependencies.problems.requestObservation({
            problemId: execution.problemId,
            executionId: execution.executionId,
            requestRef: output.evidenceSpanId,
            sourceRevisionId: output.sourceRevisionId,
            nowMs: Date.now(),
          });
          this.dependencies.store.waitForObservation(claim, output.evidenceSpanId);
        });
        return;
      }
      case 6: {
        if (execution.purpose === 'EVALUATE') {
          const experiments = this.dependencies.experiments;
          const artifactRef = this.dependencies.store.stepRef(execution.executionId, 3);
          if (experiments === undefined || artifactRef === null || experiments.modelResult(execution, 3) === null) throw new Error('ACTION_RESULT_MISSING');
          this.dependencies.transact(() => {
            this.current(claim, signal);
            experiments.finish(execution, artifactRef);
            this.dependencies.store.succeedExperimental(claim, artifactRef);
          });
          return;
        }
        const result = this.dependencies.store.modelResult(execution.executionId, 5) ?? this.dependencies.store.modelResult(execution.executionId, 3);
        if (result === null) throw new Error('ACTION_RESULT_MISSING');
        const validated = ProblemAnalysisResultSchema.parse(result);
        this.dependencies.transact(() => {
          this.current(claim, signal);
          const output = this.dependencies.outputs.record({
            executionId: execution.executionId,
            nodeId: 6,
            userId: execution.userId,
            text: serializeAnalysisResult(baselineAnalysisResult(validated, execution), 16384),
            methodVersion: execution.methodVersion,
            methodDigest: execution.methodDigest,
            inputCutDigest: execution.currentCutDigest,
            inputRefs: execution.currentRefs,
            permissionGeneration: execution.permissionGeneration,
            deletionGeneration: execution.deletionGeneration,
          });
          this.dependencies.problems.commitEpisodeResult({
            problemId: execution.problemId,
            executionId: execution.executionId,
            inputCutDigest: execution.inputCutDigest,
            outputSourceRevisionId: output.sourceRevisionId,
            nowMs: Date.now(),
          });
          this.dependencies.store.succeed(claim, output);
        });
        return;
      }
      default:
        throw new Error('ACTION_NODE_INVALID');
    }
  }

  private async executeMethod(claim: OwnerWorkClaim, execution: FrozenActionExecution, signal: AbortSignal): Promise<void> {
    const methods = this.dependencies.methods;
    const computation = this.dependencies.computation;
    const rootRevision = methods?.current(execution);
    let revision = rootRevision;
    if (methods === undefined || computation === undefined || revision === null || revision === undefined) throw new Error('ACTION_METHOD_UNAVAILABLE');
    let offset = 0;
    let parentNode: Extract<import('../evolution/capability-revision.js').GeneratedCapabilitySpec['workflow'][number], { kind: 'invoke_capability' }> | null =
      null;
    let methodInput = () => methods.input(execution);
    if (execution.stepCursor > 12) {
      const parentIndex = Math.floor((execution.stepCursor - 13) / 12);
      const parent = rootRevision!.specification.workflow[parentIndex];
      if (parent?.kind !== 'invoke_capability') throw new Error('ACTION_DEPENDENCY_GRAPH_INVALID');
      parentNode = parent;
      const ref = rootRevision!.specification.dependencies!.find((item) => item.revisionId === parent.dependencyRevisionId);
      if (ref === undefined) throw new Error('ACTION_DEPENDENCY_GRAPH_INVALID');
      revision = this.dependency(execution, rootRevision!, ref);
      offset = 12 + parentIndex * 12;
      methodInput = () => {
        const input = parent.input.nodeId === 1 ? methods.input(execution) : methods.output(execution, parent.input.nodeId);
        if (input === null) throw new Error('ACTION_DEPENDENCY_INPUT_INVALID');
        return input;
      };
    }
    const localNode = revision.specification.workflow[execution.stepCursor - offset - 1];
    if (localNode === undefined) throw new Error('ACTION_NODE_INVALID');
    const node = {
      ...localNode,
      nodeId: localNode.nodeId + offset,
      ...('input' in localNode ? { input: { nodeId: localNode.input.nodeId + offset } } : {}),
      next: localNode.next === null ? null : localNode.next + offset,
      ...('branch' in localNode && localNode.branch !== undefined ? { branch: { ...localNode.branch, next: localNode.branch.next + offset } } : {}),
    } as typeof localNode;
    if (node.nodeId !== execution.stepCursor) throw new Error('ACTION_NODE_INVALID');
    if (node.kind === 'emit_result') {
      const artifactRef = this.dependencies.store.stepRef(execution.executionId, node.input.nodeId);
      const output = methods.output(execution, node.input.nodeId);
      if (
        artifactRef === null ||
        output === null ||
        !matchesJsonSchema(JSON.parse(output) as unknown, revision.specification.outputSchema) ||
        !resultViewEvidenceValid(JSON.parse(output) as unknown, revision.specification.view, methods.evidenceCount(execution))
      )
        throw new Error('ACTION_METHOD_OUTPUT_INVALID');
      this.dependencies.transact(() => {
        this.current(claim, signal);
        if (parentNode !== null) {
          const childResult = methods.record({
            execution,
            nodeId: node.nodeId,
            stepAttempt: this.dependencies.store.stepAttempt(claim),
            inputDigest: createHash('sha256').update(output).digest('hex'),
            result: { status: 'INPUT_READY', outputJson: output },
          });
          this.dependencies.store.advance(claim, parentNode.nodeId, childResult);
          return;
        }
        if (execution.purpose === 'TASK') {
          const sourceRefs = this.dependencies.capabilitySourceRefs;
          if (sourceRefs === undefined) throw new Error('ACTION_METHOD_LINEAGE_UNAVAILABLE');
          const outputRef = this.dependencies.outputs.record({
            executionId: execution.executionId,
            nodeId: node.nodeId,
            userId: execution.userId,
            text: serializeAnalysisResult(methodAnalysisResult(JSON.parse(output), revision, execution, node.input.nodeId), 1024 * 1024),
            methodVersion: execution.methodVersion,
            methodDigest: execution.methodDigest,
            inputCutDigest: execution.currentCutDigest,
            inputRefs: [...execution.currentRefs, ...sourceRefs(revision.revisionId)],
            permissionGeneration: execution.permissionGeneration,
            deletionGeneration: execution.deletionGeneration,
          });
          this.dependencies.problems.commitEpisodeResult({
            problemId: execution.problemId,
            executionId: execution.executionId,
            inputCutDigest: execution.inputCutDigest,
            outputSourceRevisionId: outputRef.sourceRevisionId,
            nowMs: Date.now(),
          });
          methods.finish(execution, artifactRef);
          this.dependencies.store.succeed(claim, outputRef);
        } else {
          methods.finish(execution, artifactRef);
          this.dependencies.store.succeedExperimental(claim, artifactRef);
        }
      });
      return;
    }
    const stepAttempt = this.dependencies.store.stepAttempt(claim);
    if (stepAttempt < 1 || stepAttempt > CAPABILITY_COMPUTATION_BUDGET.maxComputeAttempts) throw new Error('ACTION_COMPUTATION_ATTEMPTS_EXHAUSTED');
    if (node.kind === 'read_evidence') {
      const outputJson = methodInput();
      if (!matchesJsonSchema(JSON.parse(outputJson) as unknown, revision.specification.inputSchema)) throw new Error('ACTION_METHOD_INPUT_INVALID');
      this.dependencies.transact(() => {
        this.current(claim, signal);
        const artifactRef = methods.record({
          execution,
          nodeId: node.nodeId,
          stepAttempt,
          inputDigest: execution.inputCutDigest,
          result: {
            status: 'INPUT_READY',
            outputJson: offset === 0 ? methods.inputReference(execution) : outputJson,
          },
        });
        this.dependencies.store.advance(claim, node.next, artifactRef);
      });
      return;
    }
    const inputJson = node.input!.nodeId === offset + 1 ? methodInput() : methods.output(execution, node.input!.nodeId);
    if (inputJson === null) throw new Error('ACTION_COMPUTATION_INPUT_UNAVAILABLE');
    if (node.kind === 'select_context' || node.kind === 'request_observation' || (node.kind === 'infer' && revision.role === 'TASK_METHOD')) {
      await this.executeTaskNode(claim, execution, signal, node, inputJson, methodInput(), stepAttempt);
      return;
    }
    if (node.kind === 'infer' || node.kind === 'submit_candidate' || node.kind === 'run_training_trial') {
      const learner = methods.learner;
      if (revision.role !== 'LEARNING_METHOD' || execution.purpose !== 'TRAIN' || execution.trainingPermitId === null || learner === undefined)
        throw new Error('ACTION_LEARNER_PORT_FORBIDDEN');
      this.current(claim, signal);
      const input = { claim, execution, nodeId: node.nodeId, inputJson, signal };
      const outputJson =
        node.kind === 'infer'
          ? await learner.infer(input)
          : node.kind === 'submit_candidate'
            ? learner.submitCandidate(input)
            : learner.runTrainingTrial(input);
      if (outputJson === null) return;
      if (Buffer.byteLength(outputJson) > 1024 * 1024) throw new Error('ACTION_LEARNER_OUTPUT_LIMIT');
      const output: unknown = JSON.parse(outputJson);
      this.dependencies.transact(() => {
        this.current(claim, signal, true);
        const artifactRef = methods.record({
          execution,
          nodeId: node.nodeId,
          stepAttempt,
          ...(node.kind === 'infer' ? { acceptedStep: true as const } : {}),
          inputDigest: createHash('sha256').update(inputJson).digest('hex'),
          result: { status: 'INPUT_READY', outputJson },
        });
        this.dependencies.store.advance(claim, methodNext(node, output), artifactRef);
      });
      return;
    }
    if (node.kind === 'invoke_capability') {
      const ref = revision.specification.dependencies!.find((item) => item.revisionId === node.dependencyRevisionId)!;
      const child = this.dependency(execution, revision, ref);
      if (canonicalJsonScj1(node.outputSchema) !== canonicalJsonScj1(child.specification.outputSchema)) throw new Error('ACTION_DEPENDENCY_OUTPUT_INVALID');
      if (!matchesJsonSchema(JSON.parse(inputJson) as unknown, child.specification.inputSchema)) throw new Error('ACTION_DEPENDENCY_INPUT_INVALID');
      const childOffset = 12 + (node.nodeId - 1) * 12;
      const final = childOffset + child.specification.workflow.length;
      const outputJson = methods.output(execution, final);
      if (outputJson === null || this.dependencies.store.stepRef(execution.executionId, final) === null) {
        this.dependencies.transact(() => {
          this.current(claim, signal);
          this.dependencies.store.enterDependency(claim, childOffset + 1);
        });
        return;
      }
      this.dependencies.transact(() => {
        this.current(claim, signal);
        const artifactRef = methods.record({
          execution,
          nodeId: node.nodeId,
          stepAttempt,
          inputDigest: createHash('sha256').update(inputJson).digest('hex'),
          result: { status: 'INPUT_READY', outputJson },
        });
        this.dependencies.store.advance(claim, node.next, artifactRef);
      });
      return;
    }
    this.current(claim, signal);
    const result = await this.compute(
      claim,
      node.nodeId,
      stepAttempt,
      execution,
      revision,
      node.programId,
      node.outputSchema,
      inputJson,
      signal,
      this.dependencies.experiments?.omitComputation(execution, node.nodeId) ?? false,
    );
    const settled = result;
    this.dependencies.transact(() => {
      this.current(claim, signal, true);
      const artifactRef = methods.record({
        execution,
        nodeId: node.nodeId,
        stepAttempt,
        inputDigest: createHash('sha256').update(inputJson).digest('hex'),
        result: settled,
      });
      if (this.dependencies.store.computationElapsedMs(execution.executionId) >= CAPABILITY_COMPUTATION_BUDGET.maxComputeTotalMs) {
        this.dependencies.store.settleTerminal(claim, 'FAILED', 'ACTION_COMPUTATION_BUDGET_EXHAUSTED');
        methods.fail(execution, 'ACTION_COMPUTATION_BUDGET_EXHAUSTED');
      } else if (settled.status === 'COMPLETED') this.dependencies.store.advance(claim, methodNext(node, JSON.parse(settled.outputJson)), artifactRef);
      else if (
        stepAttempt < CAPABILITY_COMPUTATION_BUDGET.maxComputeAttempts &&
        !this.dependencies.experiments?.omitComputation(execution, node.nodeId) &&
        !['CANCELLED', 'PLATFORM_UNAVAILABLE', 'RESOURCE_LIMIT', 'RESOURCE_OBSERVATION_FAILED', 'TERMINATION_UNCONFIRMED'].includes(settled.code) &&
        this.dependencies.store.computationElapsedMs(execution.executionId) < CAPABILITY_COMPUTATION_BUDGET.maxComputeTotalMs
      ) {
        this.dependencies.store.retryPureComputation(claim, settled.code, artifactRef);
      } else {
        this.dependencies.store.settleTerminal(claim, 'FAILED', settled.code);
        methods.fail(execution, settled.code);
      }
    });
  }

  private dependency(execution: FrozenActionExecution, parent: CapabilityRevision, ref: CapabilityDependencyRef, acceptedStep = false): CapabilityRevision {
    const child = this.dependencies.capabilityDependency?.(execution, ref, acceptedStep);
    if (
      child == null ||
      child.role !== 'TASK_METHOD' ||
      child.revisionId === parent.revisionId ||
      child.capabilityId !== ref.capabilityId ||
      child.revisionId !== ref.revisionId ||
      capabilityDigest(child) !== ref.digest ||
      (child.specification.dependencies?.length ?? 0) !== 0
    )
      throw new Error('ACTION_DEPENDENCY_BINDING_INVALID');
    return child;
  }

  private async compute(
    claim: OwnerWorkClaim,
    nodeId: number,
    attemptNo: number,
    execution: FrozenActionExecution,
    revision: CapabilityRevision,
    programId: string,
    outputSchema: JsonSchemaSubset,
    inputJson: string,
    signal: AbortSignal,
    omitted = false,
  ): Promise<PureJsonExecutionResult> {
    const methods = this.dependencies.methods!,
      computation = this.dependencies.computation!;
    const program = revision.specification.programs.find((item) => item.programId === programId);
    if (program === undefined) throw new Error('ACTION_COMPUTATION_INPUT_UNAVAILABLE');
    let remaining = CAPABILITY_COMPUTATION_BUDGET.maxComputeTotalMs - this.dependencies.store.computationElapsedMs(execution.executionId);
    if (remaining < 1) throw new Error('ACTION_COMPUTATION_BUDGET_EXHAUSTED');
    if (!omitted) remaining = this.dependencies.store.reserveComputation(claim, nodeId, attemptNo, remaining, Date.now());
    const result: PureJsonExecutionResult = omitted
      ? {
          status: 'COMPLETED',
          outputJson: inputJson,
          elapsedMs: 0,
          resources: { sampleIntervalMs: 100, peakRssBytes: 0, samples: 0, terminationLatencyMs: null },
        }
      : await computation.execute({
          executionId: execution.executionId,
          sourceUtf8: program.sourceUtf8,
          inputJson,
          referenceTime: methods.referenceTime(execution),
          seed: Number.parseInt(createHash('sha256').update(inputJson).digest('hex').slice(0, 8), 16),
          signal,
          deadlineMs: Date.now() + remaining,
        });
    if (!omitted) this.dependencies.store.settleComputation(claim, nodeId, attemptNo, result.elapsedMs);
    if (this.dependencies.store.computationElapsedMs(execution.executionId) >= CAPABILITY_COMPUTATION_BUDGET.maxComputeTotalMs)
      throw new Error('ACTION_COMPUTATION_BUDGET_EXHAUSTED');
    return result.status === 'COMPLETED' && !matchesJsonSchema(JSON.parse(result.outputJson) as unknown, outputSchema)
      ? { status: 'FAILED', code: 'INVALID_OUTPUT', elapsedMs: result.elapsedMs, resources: result.resources }
      : result;
  }

  private async executeTaskNode(
    claim: OwnerWorkClaim,
    execution: FrozenActionExecution,
    signal: AbortSignal,
    node: {
      kind: string;
      nodeId: number;
      next: number | null;
      instruction?: string;
      outputSchema?: JsonSchemaSubset;
      questionPath?: string;
      branch?: { path: string; equals: unknown; next: number } | undefined;
    },
    inputJson: string,
    evidenceJson: string,
    stepAttempt: number,
  ): Promise<void> {
    const methods = this.dependencies.methods!;
    let outputJson: string;
    let accepted = false;
    let taskAttemptId: string | null = null;
    if (node.kind === 'infer') {
      if (node.instruction === undefined || node.outputSchema === undefined) throw new Error('ACTION_INFERENCE_INPUT_INVALID');
      if (execution.purpose !== 'TASK' && !this.dependencies.experiments!.prepareModel(claim, execution)) return;
      const request = taskInferenceRequest(node.instruction, inputJson, node.outputSchema);
      const sourceIds =
        execution.purpose === 'TASK' ? execution.currentRefs.map((ref) => ref.sourceId) : this.dependencies.experiments!.modelSourceIds(execution);
      const access = await this.dependencies.resolveModel(execution.modelSnapshot, sourceIds);
      if (access.adapter.inferTask === undefined) throw new Error('ACTION_INFERENCE_UNAVAILABLE');
      const inputDigest = createHash('sha256').update(canonicalJsonScj1(request)).digest('hex');
      let attemptId: string | null = null;
      const options =
        execution.purpose !== 'TASK'
          ? this.dependencies.experiments!.modelOptions(claim, execution, access, signal, inputDigest)
          : {
              signal,
              deadlineMs: Math.min(claim.deadlineMs, Date.now() + access.timeoutMs),
              attempt: {
                beforeSend: () =>
                  this.dependencies.transact(() => {
                    this.current(claim, signal);
                    if (!access.isCurrent()) throw new Error('PROBLEM_ANALYSIS_ACCESS_CHANGED');
                    attemptId = this.dependencies.store.reserveModel(claim, {
                      nodeId: node.nodeId,
                      inputDigest,
                      profileId: access.snapshot.profileId,
                      profileGeneration: access.snapshot.profileGeneration,
                      permissionId: access.permissionId,
                      permissionGeneration: access.permissionGeneration,
                    });
                    this.dependencies.store.sent(claim, attemptId);
                  }),
                settle: (usage: unknown) => {
                  if (attemptId === null) throw new Error('ACTION_MODEL_ATTEMPT_MISSING');
                  this.dependencies.store.recordUsage(attemptId, usage);
                },
              },
            };
      const result = await access.adapter.inferTask(request, options);
      outputJson = validateTaskInferenceResult(result, node.outputSchema);
      taskAttemptId = attemptId;
      accepted = true;
    } else if (node.kind === 'select_context') {
      // Experiment arms have an empty production cognition cut: no production lookup, pack or exposure is created.
      let content = '';
      if (execution.purpose === 'TASK') {
        const problem = this.dependencies.problems.find(execution.problemId, execution.userId);
        if (problem?.question == null || problem.goalSourceRevisionId === null || problem.goalEvidenceSpanId === null)
          throw new Error('ACTION_PROBLEM_UNAVAILABLE');
        const pack = await this.dependencies.context.prepareWorkshop({
          executionNodeId: execution.stepCursor,
          executionStepAttempt: this.dependencies.store.stepAttempt(claim),
          userId: execution.userId,
          commandId: problem.commandId,
          problemId: execution.problemId,
          executionId: execution.executionId,
          inputCutDigest: execution.inputCutDigest,
          permissionId: execution.permissionId,
          permissionGeneration: execution.permissionGeneration,
          goalSourceRevisionId: problem.goalSourceRevisionId,
          goalEvidenceSpanId: problem.goalEvidenceSpanId,
          inputEvidenceSpanIds: execution.currentRefs.map((ref) => ref.evidenceSpanId),
          taskText: problem.question,
          maxItems: 12,
          outputBudgetChars: 2200,
          deadlineMs: performance.now() + 5000,
          signal,
        });
        this.current(claim, signal);
        const prepared = this.dependencies.context.workshopContent(pack.packId, execution.executionId);
        if (prepared === null) throw new Error('ACTION_CONTEXT_UNAVAILABLE');
        content = prepared;
      }
      outputJson = canonicalJsonScj1({ context: content });
    } else {
      if (node.kind !== 'request_observation' || node.questionPath === undefined) throw new Error('ACTION_NODE_INVALID');
      const question = resultValueAtPointer(JSON.parse(inputJson), node.questionPath);
      if (typeof question !== 'string' || question.trim().length === 0 || question.length > 2000) throw new Error('ACTION_OBSERVATION_QUESTION_INVALID');
      if (execution.purpose === 'TASK' && !this.dependencies.store.observationAnswered(execution.executionId, node.nodeId)) {
        this.dependencies.transact(() => {
          this.current(claim, signal);
          const output = this.dependencies.outputs.record({
            executionId: execution.executionId,
            nodeId: node.nodeId,
            outputKind: 'OBSERVATION',
            userId: execution.userId,
            text: question,
            methodVersion: execution.methodVersion,
            methodDigest: execution.methodDigest,
            inputCutDigest: execution.currentCutDigest,
            inputRefs: execution.currentRefs,
            permissionGeneration: execution.permissionGeneration,
            deletionGeneration: execution.deletionGeneration,
          });
          this.dependencies.problems.requestObservation({
            problemId: execution.problemId,
            executionId: execution.executionId,
            requestRef: output.evidenceSpanId,
            sourceRevisionId: output.sourceRevisionId,
            nowMs: Date.now(),
          });
          this.dependencies.store.waitForObservation(claim, output.evidenceSpanId, node.nodeId);
        });
        return;
      }
      const evidence = execution.purpose === 'TASK' ? this.readEvidence(execution) : (JSON.parse(evidenceJson) as { evidence: unknown }).evidence;
      outputJson = canonicalJsonScj1({ evidence, observation: execution.purpose === 'TASK' ? 'AVAILABLE' : 'UNAVAILABLE' });
    }
    this.dependencies.transact(() => {
      this.current(claim, signal, accepted);
      if (accepted && execution.purpose === 'TASK') {
        if (taskAttemptId === null) throw new Error('ACTION_MODEL_ATTEMPT_MISSING');
        this.dependencies.store.commitTaskInference(claim, taskAttemptId, outputJson);
      }
      const artifact = methods.record({
        execution,
        nodeId: node.nodeId,
        stepAttempt,
        inputDigest: createHash('sha256').update(inputJson).digest('hex'),
        ...(accepted ? { acceptedStep: true as const } : {}),
        result: { status: 'INPUT_READY', outputJson },
      });
      if (node.next === null) throw new Error('ACTION_NODE_INVALID');
      this.dependencies.store.advance(claim, methodNext({ ...node, next: node.next }, JSON.parse(outputJson)), artifact);
    });
  }

  private async infer(claim: OwnerWorkClaim, execution: FrozenActionExecution, signal: AbortSignal): Promise<void> {
    if (execution.purpose === 'EVALUATE' && !this.dependencies.experiments!.prepareModel(claim, execution)) return;
    let request: ProblemAnalysisRequest;
    if (execution.purpose === 'EVALUATE') {
      const experiments = this.dependencies.experiments;
      if (experiments === undefined) throw new Error('ACTION_EXPERIMENT_UNAVAILABLE');
      request = buildProblemAnalysisRequest(experiments.baselineRequest(execution));
    } else {
      const evidence = this.readEvidence(execution);
      const problem = this.dependencies.problems.find(execution.problemId, execution.userId);
      if (problem?.question === null || problem === null) throw new Error('ACTION_PROBLEM_UNAVAILABLE');
      const packId = this.dependencies.store.stepRef(execution.executionId, 2);
      const context = packId === null ? null : this.dependencies.context.workshopContent(packId, execution.executionId);
      if (context === null) throw new Error('ACTION_CONTEXT_UNAVAILABLE');
      request = buildProblemAnalysisRequest({
        question: problem.question,
        context,
        evidence,
        observationAllowed: execution.stepCursor === 3,
      });
    }
    const sourceIds =
      execution.purpose === 'EVALUATE' ? this.dependencies.experiments!.modelSourceIds(execution) : execution.currentRefs.map((ref) => ref.sourceId);
    const access = await this.dependencies.resolveModel(execution.modelSnapshot, sourceIds);
    const inputDigest = createHash('sha256').update(canonicalJsonScj1(request)).digest('hex');
    const nodeId = execution.stepCursor as 3 | 5;
    let attemptId: string | null = null;
    let options: CognitionModelCallOptions;
    if (execution.purpose === 'EVALUATE') {
      options = this.dependencies.experiments!.modelOptions(claim, execution, access, signal, inputDigest);
    } else {
      attemptId = this.dependencies.transact(() => {
        this.current(claim, signal);
        return this.dependencies.store.reserveModel(claim, {
          nodeId,
          inputDigest,
          profileId: access.snapshot.profileId,
          profileGeneration: access.snapshot.profileGeneration,
          permissionId: access.permissionId,
          permissionGeneration: access.permissionGeneration,
        });
      });
      options = {
        signal,
        deadlineMs: Math.min(claim.deadlineMs, Date.now() + access.timeoutMs),
        attempt: {
          beforeSend: () =>
            this.dependencies.transact(() => {
              this.current(claim, signal);
              if (!access.isCurrent()) throw new Error('PROBLEM_ANALYSIS_ACCESS_CHANGED');
              if (attemptId === null) throw new Error('ACTION_MODEL_ATTEMPT_MISSING');
              this.dependencies.store.sent(claim, attemptId);
            }),
          settle: (usage) => {
            if (attemptId === null) throw new Error('ACTION_MODEL_ATTEMPT_MISSING');
            this.dependencies.store.recordUsage(attemptId, usage);
          },
        },
      };
    }
    const result = await access.adapter.analyze(request, options);
    this.dependencies.transact(() => {
      this.current(claim, signal, true);
      if (execution.purpose === 'EVALUATE') this.dependencies.experiments!.commitModel(claim, execution, ProblemAnalysisResultSchema.parse(result));
      else {
        this.readEvidence(execution);
        if (attemptId === null) throw new Error('ACTION_MODEL_ATTEMPT_MISSING');
        this.dependencies.store.commitModel(claim, attemptId, ProblemAnalysisResultSchema.parse(result));
      }
    });
  }
}
