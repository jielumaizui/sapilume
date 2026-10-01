import { resultViewEvidenceValid } from './result-view.js';
import { createHash } from 'node:crypto';
import type { ActionWorkStore, FrozenActionExecution, ProblemExecutionPort } from './action-persistence-port.js';
import type { OwnerWorkClaim, OwnerWorkParticipant } from '../../support/durable-work/owner-work-contract.js';
import type { Context } from '../context/context.js';
import type { SourceEvidence } from '../source-evidence/source-evidence.js';
import type { SourceCapabilityOutput } from '../source-evidence/source-capability-output.js';
import { BASELINE_GRAPH, BASELINE_METHOD_DIGEST, BASELINE_METHOD_VERSION, BASELINE_BUDGET } from './action-contract.js';
import {
  buildProblemAnalysisRequest,
  ProblemAnalysisResultSchema,
  type ActionModelAccess,
  type ActionModelSnapshot,
  type ProblemAnalysisResult,
  type ProblemAnalysisRequest,
} from './problem-analysis-model.js';
import { canonicalJsonScj1 } from '../../support/canonical-json.js';
import { capabilityDigest, matchesJsonSchema } from '../evolution/capability-revision.js';
import { TRAINING_COMPUTATION_BUDGET, type ActionTrainingPort } from './action-training-port.js';
import type { PureComputationPort, PureJsonExecutionResult } from './pure-computation.js';

interface ActionDependencies {
  readonly store: ActionWorkStore;
  readonly problems: ProblemExecutionPort;
  readonly sourceEvidence: SourceEvidence;
  readonly outputs: SourceCapabilityOutput;
  readonly context: Context;
  readonly transact: <T>(operation: () => T) => T;
  readonly executionCurrent: (execution: FrozenActionExecution, acceptedStep?: boolean) => boolean;
  readonly resolveModel: (snapshot: ActionModelSnapshot | null) => Promise<ActionModelAccess>;
  readonly claimLeaseMs: number;
  readonly training?: ActionTrainingPort;
  readonly computation?: PureComputationPort;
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
          this.dependencies.store.settleTerminal(claim, this.dependencies.store.sentForClaim(claim) ? 'INTERRUPTED_UNKNOWN' : 'FAILED', failure.errorCode);
          if (execution?.purpose === 'TRAIN') this.dependencies.training?.fail(execution, failure.errorCode);
        });
      },
    };
  }

  private current(claim: OwnerWorkClaim, signal: AbortSignal, acceptedStep = false): FrozenActionExecution {
    const execution = this.dependencies.store.frozen(claim.workId);
    if (signal.aborted || execution === null || !this.dependencies.store.owns(claim)) throw new Error('ACTION_CLAIM_STALE');
    if (execution.purpose === 'TRAIN') {
      const revision = this.dependencies.training?.current(execution, acceptedStep);
      if (
        execution.methodKind !== 'LEARNED' ||
        revision === undefined ||
        revision === null ||
        execution.capabilityRevisionId !== revision.revisionId ||
        execution.methodVersion !== revision.revisionId ||
        execution.methodDigest !== capabilityDigest(revision) ||
        execution.graphJson !== '[]' ||
        execution.budgetJson !== canonicalJsonScj1(TRAINING_COMPUTATION_BUDGET)
      )
        throw new Error('ACTION_TRAINING_BINDING_INVALID');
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
    this.readEvidence(execution);
    return execution;
  }

  private readEvidence(execution: FrozenActionExecution) {
    const spans = this.dependencies.sourceEvidence.read({
      mode: 'EXACT_SPANS',
      purpose: 'EXPLICIT_COMMAND',
      evidenceSpanIds: execution.currentRefs.map(({ evidenceSpanId }) => evidenceSpanId),
    }).spans;
    const byId = new Map(spans.map((span) => [span.evidenceSpanId, span]));
    return execution.currentRefs.map((ref, index) => {
      const span = byId.get(ref.evidenceSpanId);
      const source = this.dependencies.sourceEvidence.inspectSource(ref.sourceId, { limit: 1 })?.source;
      if (
        span?.sourceId !== ref.sourceId ||
        span.sourceRevisionId !== ref.sourceRevisionId ||
        !span.eligibleForCognition ||
        source?.userId !== execution.userId ||
        source.sourceGeneration !== ref.sourceGeneration ||
        source.lifecycleState !== 'ACTIVE'
      ) {
        throw new Error('ACTION_INPUT_INVALIDATED');
      }
      return { alias: `e${index}`, role: span.role, quote: span.quote };
    });
  }

  private async execute(claim: OwnerWorkClaim, signal: AbortSignal): Promise<void> {
    const execution = this.current(claim, signal);
    if (execution.purpose === 'TRAIN') {
      await this.executeTraining(claim, execution, signal);
      return;
    }
    switch (execution.stepCursor) {
      case 1: {
        this.readEvidence(execution);
        this.dependencies.transact(() => {
          this.current(claim, signal);
          this.dependencies.store.advance(claim, 2, execution.currentCutDigest);
        });
        return;
      }
      case 2: {
        const problem = this.dependencies.problems.find(execution.problemId, execution.userId);
        if (problem?.question === null || problem === null || problem.goalSourceRevisionId === null || problem.goalEvidenceSpanId === null)
          throw new Error('ACTION_PROBLEM_UNAVAILABLE');
        const pack = await this.dependencies.context.prepareWorkshop({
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
        const result = this.dependencies.store.modelResult(execution.executionId, 5) ?? this.dependencies.store.modelResult(execution.executionId, 3);
        if (result === null) throw new Error('ACTION_RESULT_MISSING');
        const validated = ProblemAnalysisResultSchema.parse(result);
        this.dependencies.transact(() => {
          this.current(claim, signal);
          const output = this.dependencies.outputs.record({
            executionId: execution.executionId,
            nodeId: 6,
            userId: execution.userId,
            text: this.renderResult(validated, execution),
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

  private async executeTraining(claim: OwnerWorkClaim, execution: FrozenActionExecution, signal: AbortSignal): Promise<void> {
    const training = this.dependencies.training;
    const computation = this.dependencies.computation;
    const revision = training?.current(execution);
    if (training === undefined || computation === undefined || revision === null || revision === undefined) throw new Error('ACTION_TRAINING_UNAVAILABLE');
    const node = revision.specification.workflow[execution.stepCursor - 1];
    if (node?.nodeId !== execution.stepCursor) throw new Error('ACTION_NODE_INVALID');
    if (node.kind === 'emit_result') {
      const artifactRef = this.dependencies.store.stepRef(execution.executionId, node.input.nodeId);
      const output = training.output(execution, node.input.nodeId);
      if (
        artifactRef === null ||
        output === null ||
        !matchesJsonSchema(JSON.parse(output) as unknown, revision.specification.outputSchema) ||
        !resultViewEvidenceValid(JSON.parse(output) as unknown, revision.specification.view, execution.currentRefs.length)
      )
        throw new Error('ACTION_TRAINING_OUTPUT_INVALID');
      this.dependencies.transact(() => {
        this.current(claim, signal);
        training.finish(execution, artifactRef);
        this.dependencies.store.succeedTraining(claim, artifactRef);
      });
      return;
    }
    const stepAttempt = this.dependencies.store.stepAttempt(claim);
    if (stepAttempt < 1 || stepAttempt > TRAINING_COMPUTATION_BUDGET.maxComputeAttempts) throw new Error('ACTION_COMPUTATION_ATTEMPTS_EXHAUSTED');
    if (node.kind === 'read_evidence') {
      const outputJson = canonicalJsonScj1({ evidence: this.readEvidence(execution) });
      if (!matchesJsonSchema(JSON.parse(outputJson) as unknown, revision.specification.inputSchema)) throw new Error('ACTION_TRAINING_INPUT_INVALID');
      this.dependencies.transact(() => {
        this.current(claim, signal);
        const artifactRef = training.record({
          execution,
          nodeId: node.nodeId,
          stepAttempt,
          inputDigest: execution.inputCutDigest,
          result: {
            status: 'INPUT_READY',
            outputJson: canonicalJsonScj1({ kind: 'SOURCE_EVIDENCE_REF', inputCutDigest: execution.inputCutDigest, refs: execution.currentRefs }),
          },
        });
        this.dependencies.store.advance(claim, node.next, artifactRef);
      });
      return;
    }
    const inputJson = node.input.nodeId === 1 ? canonicalJsonScj1({ evidence: this.readEvidence(execution) }) : training.output(execution, node.input.nodeId);
    const program = revision.specification.programs.find(({ programId }) => programId === node.programId);
    if (inputJson === null || program === undefined) throw new Error('ACTION_COMPUTATION_INPUT_UNAVAILABLE');
    if (training.elapsedMs(execution.executionId) >= TRAINING_COMPUTATION_BUDGET.maxComputeTotalMs) throw new Error('ACTION_COMPUTATION_BUDGET_EXHAUSTED');
    this.current(claim, signal);
    let result: PureJsonExecutionResult = await computation.execute({
      executionId: execution.executionId,
      sourceUtf8: program.sourceUtf8,
      inputJson,
      referenceTime: execution.createdAtMs,
      seed: Number.parseInt(execution.inputCutDigest.slice(0, 8), 16),
      signal,
      deadlineMs: Date.now() + TRAINING_COMPUTATION_BUDGET.maxComputeTotalMs - training.elapsedMs(execution.executionId),
    });
    if (result.status === 'COMPLETED' && !matchesJsonSchema(JSON.parse(result.outputJson) as unknown, node.outputSchema)) {
      result = { status: 'FAILED', code: 'INVALID_OUTPUT', elapsedMs: result.elapsedMs, resources: result.resources };
    }
    const settled = result;
    this.dependencies.transact(() => {
      this.current(claim, signal, true);
      const artifactRef = training.record({
        execution,
        nodeId: node.nodeId,
        stepAttempt,
        inputDigest: createHash('sha256').update(inputJson).digest('hex'),
        result: settled,
      });
      if (training.elapsedMs(execution.executionId) >= TRAINING_COMPUTATION_BUDGET.maxComputeTotalMs) {
        this.dependencies.store.settleTerminal(claim, 'FAILED', 'ACTION_COMPUTATION_BUDGET_EXHAUSTED');
        training.fail(execution, 'ACTION_COMPUTATION_BUDGET_EXHAUSTED');
      } else if (settled.status === 'COMPLETED') this.dependencies.store.advance(claim, node.next, artifactRef);
      else if (
        stepAttempt < TRAINING_COMPUTATION_BUDGET.maxComputeAttempts &&
        !['CANCELLED', 'PLATFORM_UNAVAILABLE', 'RESOURCE_LIMIT', 'RESOURCE_OBSERVATION_FAILED', 'TERMINATION_UNCONFIRMED'].includes(settled.code) &&
        training.elapsedMs(execution.executionId) < TRAINING_COMPUTATION_BUDGET.maxComputeTotalMs
      ) {
        this.dependencies.store.retryPureComputation(claim, settled.code, artifactRef);
      } else {
        this.dependencies.store.settleTerminal(claim, 'FAILED', settled.code);
        training.fail(execution, settled.code);
      }
    });
  }

  private async infer(claim: OwnerWorkClaim, execution: FrozenActionExecution, signal: AbortSignal): Promise<void> {
    const access = await this.dependencies.resolveModel(execution.modelSnapshot);
    const evidence = this.readEvidence(execution);
    const problem = this.dependencies.problems.find(execution.problemId, execution.userId);
    if (problem?.question === null || problem === null) throw new Error('ACTION_PROBLEM_UNAVAILABLE');
    const packId = this.dependencies.store.stepRef(execution.executionId, 2);
    const context = packId === null ? null : this.dependencies.context.workshopContent(packId, execution.executionId);
    if (context === null) throw new Error('ACTION_CONTEXT_UNAVAILABLE');
    const request: ProblemAnalysisRequest = buildProblemAnalysisRequest({
      question: problem.question,
      context,
      evidence,
      observationAllowed: execution.stepCursor === 3,
    });
    const inputDigest = createHash('sha256').update(canonicalJsonScj1(request)).digest('hex');
    const nodeId = execution.stepCursor as 3 | 5;
    const attemptId = this.dependencies.transact(() => {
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
    const result = await access.adapter.analyze(request, {
      signal,
      deadlineMs: Math.min(claim.deadlineMs, Date.now() + access.timeoutMs),
      attempt: {
        beforeSend: () =>
          this.dependencies.transact(() => {
            this.current(claim, signal);
            if (!access.isCurrent()) throw new Error('PROBLEM_ANALYSIS_ACCESS_CHANGED');
            this.dependencies.store.sent(claim, attemptId);
          }),
        settle: (usage) => this.dependencies.store.recordUsage(attemptId, usage),
      },
    });
    this.dependencies.transact(() => {
      this.current(claim, signal);
      this.readEvidence(execution);
      this.dependencies.store.commitModel(claim, attemptId, ProblemAnalysisResultSchema.parse(result));
    });
  }

  private renderResult(result: ProblemAnalysisResult, execution: FrozenActionExecution): string {
    const claims = result.claims.map(({ text, evidenceAliases }) => {
      if (evidenceAliases.some((alias) => execution.currentRefs[Number(alias.slice(1))] === undefined)) throw new Error('ACTION_RESULT_EVIDENCE_INVALID');
      return `${text} [${evidenceAliases.join(', ')}]`;
    });
    const citations = execution.currentRefs.map((ref, index) => `e${index}: evidence:${ref.evidenceSpanId}`);
    const text = [
      'Generated analysis — outcome unknown',
      result.summary,
      ...claims,
      ...result.hypotheses.map((text) => `Hypothesis: ${text}`),
      ...result.unknowns.map((text) => `Unknown: ${text}`),
      'Evidence references',
      ...citations,
    ].join('\n\n');
    if (Buffer.byteLength(text, 'utf8') > 16384) throw new Error('ACTION_RESULT_BUDGET_EXCEEDED');
    return text;
  }
}
