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

interface ActionDependencies {
  readonly store: ActionWorkStore;
  readonly problems: ProblemExecutionPort;
  readonly sourceEvidence: SourceEvidence;
  readonly outputs: SourceCapabilityOutput;
  readonly context: Context;
  readonly transact: <T>(operation: () => T) => T;
  readonly executionCurrent: (execution: FrozenActionExecution) => boolean;
  readonly resolveModel: (snapshot: ActionModelSnapshot | null) => Promise<ActionModelAccess>;
  readonly claimLeaseMs: number;
}

/** Finite baseline graph. Each owner claim advances one node and releases its lane. */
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
        this.dependencies.transact(() =>
          this.dependencies.store.settleTerminal(claim, this.dependencies.store.sentForClaim(claim) ? 'INTERRUPTED_UNKNOWN' : 'FAILED', failure.errorCode),
        );
      },
    };
  }

  private current(claim: OwnerWorkClaim, signal: AbortSignal): FrozenActionExecution {
    const execution = this.dependencies.store.frozen(claim.workId);
    if (signal.aborted || execution === null || !this.dependencies.store.owns(claim)) throw new Error('ACTION_CLAIM_STALE');
    if (
      execution.methodVersion !== BASELINE_METHOD_VERSION ||
      execution.methodDigest !== BASELINE_METHOD_DIGEST ||
      execution.graphJson !== canonicalJsonScj1(BASELINE_GRAPH) ||
      execution.budgetJson !== canonicalJsonScj1(BASELINE_BUDGET)
    ) {
      throw new Error('ACTION_METHOD_BINDING_INVALID');
    }
    if (!this.dependencies.executionCurrent(execution)) throw new Error('ACTION_INPUT_OR_PERMISSION_INVALIDATED');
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
