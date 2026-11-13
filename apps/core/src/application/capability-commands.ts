import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { SqliteActionExecutionStore } from '../adapters/sqlite/action-execution-store.js';
import type { SqliteCognitionProblemStore } from '../adapters/sqlite/cognition-problem-store.js';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import {
  type AcceptCapabilityTask,
  AcceptCapabilityTaskSchema,
  BASELINE_BUDGET,
  BASELINE_GRAPH,
  BASELINE_METHOD_DIGEST,
  BASELINE_METHOD_VERSION,
  ContinueCapabilityTaskSchema,
  ProblemUserAnswerSchema,
  ReportProblemOutcomeSchema,
} from '../modules/action/action-contract.js';
import { readActionEvidence } from '../modules/action/action-evidence.js';
import { CAPABILITY_COMPUTATION_BUDGET, TASK_METHOD_MODEL_CALL_LIMIT } from '../modules/action/action-method-port.js';
import { interpretMethodAnalysis, readAnalysisResult } from '../modules/action/analysis-result.js';
import { methodOutputProvenance } from '../modules/action/method-output-provenance.js';
import { explicitProblemOutcome } from '../modules/cognition/explicit-problem-outcome.js';
import { type CreateProblem, CreateProblemSchema, type ProblemSourceRef } from '../modules/cognition/problem-thread.js';
import type { DataLifecycle } from '../modules/data-lifecycle/data-lifecycle.js';
import { dataUseGrantCovers, exactDataUseScope } from '../modules/data-lifecycle/data-lifecycle-contract.js';
import type { CapabilityLearningRepository } from '../modules/evolution/capability-learning-contract.js';
import { type CapabilityRevision, capabilityDigest } from '../modules/evolution/capability-revision.js';
import type { SourceEvidence } from '../modules/source-evidence/source-evidence.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { ProblemAssociations } from './problem-associations.js';

/** Shared commands from accepted USER goals to Cognition problems and Action. */
export class CapabilityCommands {
  readonly associations: ProblemAssociations;
  constructor(
    private readonly dependencies: {
      readonly db: SqliteDatabase;
      readonly problems: SqliteCognitionProblemStore;
      readonly actions: SqliteActionExecutionStore;
      readonly sourceEvidence: SourceEvidence;
      readonly dataLifecycle: DataLifecycle;
      readonly userId: () => string;
      readonly executionCurrent: (execution: import('../modules/action/action-persistence-port.js').FrozenActionExecution) => boolean;
      readonly deliveryCurrent: (execution: import('../modules/action/action-persistence-port.js').FrozenActionExecution) => boolean;
      readonly selectTaskCapabilityCandidate: (
        frame: unknown,
        capabilityId?: string,
        problemClass?: import('../modules/cognition/problem-thread.js').ProblemClass,
      ) => {
        readonly revision: CapabilityRevision;
        readonly lineageRefs: readonly ProblemSourceRef[];
        readonly binding: NonNullable<import('../modules/action/action-persistence-port.js').FrozenInputCut['capabilityUse']>;
      } | null;
      readonly storedCapabilityRevision: (revisionId: string) => CapabilityRevision | null;
      readonly historicalCapabilityRevision: CapabilityLearningRepository['historicalRevision'];
      readonly modelSnapshot: () => import('../modules/action/problem-analysis-model.js').ActionModelSnapshot | null;
    },
  ) {
    this.associations = new ProblemAssociations(dependencies);
  }

  createProblem(callerKey: string, raw: CreateProblem, acceptedGoal?: ProblemSourceRef) {
    const input = CreateProblemSchema.parse(raw);
    if (callerKey.length < 1 || callerKey.length > 128) throw new Error('PROBLEM_CALLER_INVALID');
    if (input.problemClass !== undefined && callerKey !== 'WORKSHOP') throw new Error('PROBLEM_CLASS_USER_SELECTION_REQUIRED');
    const fingerprint = createHash('sha256')
      .update(canonicalJsonScj1(acceptedGoal === undefined ? input : { ...input, goal: acceptedGoal }))
      .digest('hex');
    return this.dependencies.db.transaction(() => {
      const { problems, sourceEvidence, dataLifecycle } = this.dependencies;
      const userId = this.dependencies.userId();
      const commandId = createHash('sha256')
        .update(canonicalJsonScj1(['PROBLEM_GOAL_V1', userId, callerKey, input.requestId]))
        .digest('hex');
      const previous = sourceEvidence.runFeedback.findCommand(userId, commandId);
      if (previous !== null) {
        const problem = problems.findByCommand(commandId) ?? (acceptedGoal === undefined ? null : problems.findByGoal(userId, previous.record.evidenceSpanId));
        if (
          previous.typedKind !== 'PROBLEM_GOAL_V1' ||
          previous.fingerprint !== fingerprint ||
          previous.record.lifecycleState !== 'ACTIVE' ||
          problem?.userId !== userId ||
          problem.goalEvidenceSpanId !== previous.record.evidenceSpanId
        )
          throw new Error('PROBLEM_REQUEST_CONFLICT');
        return problem;
      }
      const exactIds = input.sourceRefs.map((ref) => ref.evidenceSpanId);
      if (new Set(exactIds).size !== exactIds.length) throw new Error('PROBLEM_SOURCE_DUPLICATE');
      const spans =
        exactIds.length === 0
          ? []
          : sourceEvidence.read({
              mode: 'EXACT_SPANS',
              purpose: 'EXPLICIT_COMMAND',
              evidenceSpanIds: exactIds,
            }).spans;
      if (spans.length !== exactIds.length) throw new Error('PROBLEM_SOURCE_UNAVAILABLE');
      const byId = new Map(spans.map((span) => [span.evidenceSpanId, span]));
      const sourceRefs = input.sourceRefs.map((ref) => {
        const span = byId.get(ref.evidenceSpanId);
        const source = sourceEvidence.inspectSource(ref.sourceId, { limit: 1 })?.source;
        if (
          span === undefined ||
          span.sourceId !== ref.sourceId ||
          span.sourceRevisionId !== ref.sourceRevisionId ||
          !span.eligibleForCognition ||
          source?.userId !== userId ||
          source.lifecycleState !== 'ACTIVE'
        )
          throw new Error('PROBLEM_SOURCE_UNAVAILABLE');
        return { ...ref, sourceGeneration: source.sourceGeneration };
      });
      let goal: ProblemSourceRef;
      if (acceptedGoal !== undefined) {
        goal = acceptedGoal;
        sourceEvidence.runFeedback.bindAcceptedProblemReference({ userId, commandId, typedKind: 'PROBLEM_GOAL_V1', ...goal, fingerprint });
      } else {
        const sourceId = sourceEvidence.runFeedback.allocateSourceId();
        const scope = exactDataUseScope({ source: sourceId, operation: commandId });
        const grant = dataLifecycle.grantUse({ useKind: 'USER_COMMAND_CAPTURE', userId, scope });
        const eligibility = dataLifecycle.checkGrantEligibility(grant.permissionId, { useKind: 'USER_COMMAND_CAPTURE', userId, scope });
        const current = dataLifecycle.dataUseGrant(grant.permissionId);
        if (
          current?.state !== 'granted' ||
          current.generation !== grant.generation ||
          !dataUseGrantCovers('USER_COMMAND_CAPTURE', current.scope, scope) ||
          eligibility.generation !== grant.generation ||
          !eligibility.matchedGrants.some((candidate) => candidate.permissionId === grant.permissionId) ||
          dataLifecycle.deletionBarrierFor('source', sourceId) !== null
        )
          throw new Error('PROBLEM_CAPTURE_DENIED');
        const captured = sourceEvidence.runFeedback.record({
          sourceId,
          userId,
          commandId,
          problemGoalCommandId: commandId,
          text: input.question,
          permissionGeneration: grant.generation,
          fingerprint,
        });
        goal = {
          sourceId: captured.record.sourceId,
          sourceRevisionId: captured.record.sourceRevisionId,
          evidenceSpanId: captured.record.evidenceSpanId,
        } satisfies ProblemSourceRef;
      }
      const exactGoal = sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'EXPLICIT_COMMAND', evidenceSpanIds: [goal.evidenceSpanId] }).spans[0];
      if (exactGoal?.role !== 'USER' || !exactGoal.eligibleForCognition || exactGoal.quote !== input.question) {
        throw new Error('PROBLEM_GOAL_STALE');
      }
      const nativeProblem = acceptedGoal === undefined ? null : problems.findByGoal(userId, goal.evidenceSpanId);
      if (nativeProblem !== null) return nativeProblem;
      return problems.create({
        userId,
        commandId,
        question: input.question,
        goal,
        sourceRefs,
        problemClass: input.problemClass ?? 'GENERAL',
        nowMs: Date.now(),
      });
    });
  }

  readProblem(problemId: string) {
    const userId = this.dependencies.userId();
    const problem = this.dependencies.problems.find(problemId, userId);
    if (problem === null) return null;
    return {
      ...problem,
      sourceRefs: this.dependencies.problems.sourceRefs(problemId),
      latestExecution: this.dependencies.actions.latestForProblem(problemId, userId),
    };
  }

  listProblems(after: { updatedAtMs: number; problemId: string } | null, limit: number) {
    return this.dependencies.problems.list(this.dependencies.userId(), after, limit);
  }

  acceptTask(callerKey: string, raw: AcceptCapabilityTask, native?: { readonly runId: string; readonly requestId: string }) {
    const input = AcceptCapabilityTaskSchema.parse(raw);
    const userId = this.dependencies.userId();
    const caller = `${userId}:${callerKey}`;
    const payloadDigest = createHash('sha256').update(canonicalJsonScj1(input)).digest('hex');
    return this.dependencies.db.transaction(() => {
      const { actions, problems, sourceEvidence, dataLifecycle, db } = this.dependencies;
      const prior = actions.findRequest(userId, caller, input.requestId);
      if (prior !== null) {
        if (prior.payloadDigest !== payloadDigest) throw new Error('CAPABILITY_TASK_REQUEST_CONFLICT');
        return prior.execution;
      }
      const problem = problems.find(input.problemId, userId);
      if (
        problem === null ||
        !['OPEN', 'PAUSED'].includes(problem.status) ||
        problem.goalEvidenceSpanId === null ||
        problem.goalSourceId === null ||
        problem.goalSourceRevisionId === null
      ) {
        throw new Error('CAPABILITY_PROBLEM_UNAVAILABLE');
      }
      if (actions.hasOpenProblem(problem.problemId)) throw new Error('CAPABILITY_PROBLEM_BUSY');
      const allowed = new Map(problems.sourceRefs(problem.problemId).map((ref) => [ref.evidenceSpanId, ref]));
      if (new Set(input.inputRefs.map((ref) => ref.evidenceSpanId)).size !== input.inputRefs.length) throw new Error('CAPABILITY_INPUT_DUPLICATE');
      for (const ref of input.inputRefs) {
        const existing = allowed.get(ref.evidenceSpanId);
        if (existing?.sourceId !== ref.sourceId || existing.sourceRevisionId !== ref.sourceRevisionId) throw new Error('CAPABILITY_INPUT_NOT_SELECTED');
      }
      const exactRefs = [
        { sourceId: problem.goalSourceId, sourceRevisionId: problem.goalSourceRevisionId, evidenceSpanId: problem.goalEvidenceSpanId },
        ...input.inputRefs,
      ];
      const spans = sourceEvidence.read({
        mode: 'EXACT_SPANS',
        purpose: 'EXPLICIT_COMMAND',
        evidenceSpanIds: exactRefs.map((ref) => ref.evidenceSpanId),
      }).spans;
      const byId = new Map(spans.map((span) => [span.evidenceSpanId, span]));
      const frozenRefs = exactRefs.map((ref) => {
        const span = byId.get(ref.evidenceSpanId);
        const source = sourceEvidence.inspectSource(ref.sourceId, { limit: 1 })?.source;
        if (
          span?.sourceId !== ref.sourceId ||
          span.sourceRevisionId !== ref.sourceRevisionId ||
          !span.eligibleForCognition ||
          source?.userId !== userId ||
          source.lifecycleState !== 'ACTIVE'
        ) {
          throw new Error('CAPABILITY_INPUT_STALE');
        }
        const atCreation = allowed.get(ref.evidenceSpanId);
        if (atCreation !== undefined && source.sourceGeneration !== atCreation.sourceGeneration) throw new Error('CAPABILITY_INPUT_STALE');
        return { ...ref, sourceGeneration: source.sourceGeneration };
      });
      const generations = dataLifecycle.ownerGenerations();
      const restoreEpoch = db.get<{ restore_epoch: number }>('SELECT restore_epoch FROM sl_schema_metadata WHERE metadata_id = 1')?.restore_epoch;
      if (restoreEpoch === undefined) throw new Error('CAPABILITY_RESTORE_EPOCH_UNAVAILABLE');
      const selected =
        input.method === 'BASELINE'
          ? null
          : this.dependencies.selectTaskCapabilityCandidate(
              { evidence: readActionEvidence(sourceEvidence, { userId, currentRefs: frozenRefs }) },
              input.method === 'AUTO' ? undefined : input.method,
              problem.problemClass,
            );
      if (input.method !== 'AUTO' && input.method !== 'BASELINE' && selected === null) throw new Error('CAPABILITY_METHOD_UNAVAILABLE');
      if (selected !== null && new Set([...selected.lineageRefs, ...frozenRefs].map((ref) => ref.evidenceSpanId)).size > 64)
        throw new Error('CAPABILITY_METHOD_LINEAGE_CAPACITY');
      const inputCut = {
        ...(selected === null ? {} : { capabilityUse: selected.binding, capabilityLineage: selected.lineageRefs }),
        ...(native === undefined ? {} : { nativeRequest: { callerKey, requestId: native.requestId } }),
        problemId: problem.problemId,
        problemRevision: problem.revision,
        refs: frozenRefs,
        deletionGeneration: generations.deletionGeneration,
        restoreEpoch,
      };
      const inputCutJson = canonicalJsonScj1(inputCut);
      const inputCutDigest = createHash('sha256').update(inputCutJson).digest('hex');
      const executionId = randomUUID();
      const scope = exactDataUseScope({ operation: executionId, source: inputCutDigest });
      const grant = dataLifecycle.grantUse({ useKind: 'CAPABILITY_EXECUTION', userId, scope });
      const eligibility = dataLifecycle.checkGrantEligibility(grant.permissionId, { useKind: 'CAPABILITY_EXECUTION', userId, scope });
      const current = dataLifecycle.dataUseGrant(grant.permissionId);
      if (
        current?.state !== 'granted' ||
        current.generation !== grant.generation ||
        !dataUseGrantCovers('CAPABILITY_EXECUTION', current.scope, scope) ||
        eligibility.generation !== grant.generation ||
        !eligibility.matchedGrants.some((candidate) => candidate.permissionId === grant.permissionId)
      )
        throw new Error('CAPABILITY_EXECUTION_DENIED');
      const acceptedAtMs = Date.now();
      const execution = actions.accept({
        purpose: 'TASK',
        originKind: native === undefined ? 'WORKSHOP' : 'AGENT_TURN',
        executionId,
        invocationId: randomUUID(),
        userId,
        problemId: problem.problemId,
        callerKey: caller,
        requestId: input.requestId,
        payloadDigest,
        ...(selected === null ? {} : { capabilityRevisionId: selected.revision.revisionId }),
        methodVersion: selected?.revision.revisionId ?? BASELINE_METHOD_VERSION,
        methodDigest: selected === null ? BASELINE_METHOD_DIGEST : capabilityDigest(selected.revision),
        graphJson: selected === null ? canonicalJsonScj1(BASELINE_GRAPH) : '[]',
        budgetJson: canonicalJsonScj1(selected === null ? BASELINE_BUDGET : { ...CAPABILITY_COMPUTATION_BUDGET, modelCalls: TASK_METHOD_MODEL_CALL_LIMIT }),
        inputCutJson,
        inputCutDigest,
        modelSnapshot:
          selected === null ||
          [
            selected.revision,
            ...(selected.revision.specification.dependencies ?? []).map((ref) => this.dependencies.storedCapabilityRevision(ref.revisionId)),
          ].some((revision) => revision === null || revision.specification.workflow.some((node) => node.kind === 'infer'))
            ? this.dependencies.modelSnapshot()
            : null,
        restoreEpoch,
        permissionId: grant.permissionId,
        permissionGeneration: grant.generation,
        deletionGeneration: generations.deletionGeneration,
        nowMs: acceptedAtMs,
      });
      problems.acceptEpisode({
        ...(native === undefined ? {} : { origin: { runId: native.runId, originKey: canonicalJsonScj1([native.runId, native.requestId]) } }),
        problemId: problem.problemId,
        expectedProblemRevision: problem.revision,
        executionId,
        inputCutDigest,
        nowMs: acceptedAtMs,
      });
      return execution;
    });
  }

  continueTask(
    callerKey: string,
    executionId: string,
    raw: z.infer<typeof ContinueCapabilityTaskSchema>,
    nativeRequest?: NonNullable<import('../modules/action/action-persistence-port.js').FrozenInputCut['nativeRequest']>,
  ) {
    const input = ContinueCapabilityTaskSchema.parse(raw);
    const fingerprint = createHash('sha256').update(canonicalJsonScj1(input)).digest('hex');
    const userId = this.dependencies.userId();
    return this.dependencies.db.transaction(() => {
      const { actions, problems, sourceEvidence, dataLifecycle } = this.dependencies;
      const execution = actions.find(executionId, userId, callerKey === 'WORKSHOP' ? undefined : `${userId}:${callerKey}`);
      if (execution === null) return null;
      const prior = actions.continuation(executionId, input.requestId);
      if (prior !== null) {
        if (prior.payload_digest !== fingerprint) throw new Error('CAPABILITY_CONTINUATION_CONFLICT');
        return execution;
      }
      const problem = problems.find(input.problemId, userId);
      const request = problems.observationRequest(input.requestRef);
      if (
        execution.problemId !== input.problemId ||
        execution.state !== 'WAITING_OBSERVATION' ||
        execution.observationRequestRef !== input.requestRef ||
        execution.revision !== input.expectedExecutionRevision ||
        problem?.revision !== input.expectedProblemRevision ||
        request?.state !== 'OPEN' ||
        request.execution_id !== executionId ||
        request.problem_id !== input.problemId
      )
        throw new Error('CAPABILITY_CONTINUATION_CONFLICT');
      const frozen = actions.frozen(executionId)!;
      const current = { ...frozen };
      if (nativeRequest !== undefined) current.nativeRequest = nativeRequest;
      else if (callerKey === 'WORKSHOP') delete current.nativeRequest;
      if (!this.dependencies.executionCurrent(current)) throw new Error('CAPABILITY_CONTINUATION_INVALIDATED');
      const requestSpan = sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'EXPLICIT_COMMAND', evidenceSpanIds: [input.requestRef] }).spans[0];
      if (requestSpan?.sourceRevisionId !== request.source_revision_id || !requestSpan.eligibleForCognition)
        throw new Error('CAPABILITY_CONTINUATION_INVALIDATED');
      const commandId = createHash('sha256')
        .update(canonicalJsonScj1(['PROBLEM_OBSERVATION_V1', userId, callerKey, executionId, input.requestId]))
        .digest('hex');
      const captured = this.captureProblemAnswer(userId, commandId, 'PROBLEM_OBSERVATION_V1', input.answer, fingerprint);
      const source = sourceEvidence.inspectSource(captured.ref.sourceId, { limit: 1 })!.source;
      const refs = [{ ...captured.ref, sourceGeneration: source.sourceGeneration }];
      const cutDigest = createHash('sha256')
        .update(
          canonicalJsonScj1({
            executionId,
            parentCutDigest: frozen.currentCutDigest,
            requestRef: input.requestRef,
            refs,
            restoreEpoch: frozen.restoreEpoch,
            ...(nativeRequest === undefined ? {} : { nativeRequest }),
          }),
        )
        .digest('hex');
      const scope = exactDataUseScope({ operation: executionId, source: cutDigest });
      const grant = dataLifecycle.grantUse({ useKind: 'CAPABILITY_EXECUTION', userId, scope });
      const eligible = dataLifecycle.checkGrantEligibility(grant.permissionId, { useKind: 'CAPABILITY_EXECUTION', userId, scope });
      if (!eligible.matchedGrants.some((candidate) => candidate.permissionId === grant.permissionId && candidate.generation === grant.generation)) {
        throw new Error('CAPABILITY_EXECUTION_DENIED');
      }
      actions.continue({
        executionId,
        requestId: input.requestId,
        requestRef: input.requestRef,
        expectedRevision: input.expectedExecutionRevision,
        sourceRefs: refs,
        cutDigest,
        parentCutDigest: frozen.currentCutDigest,
        ...(nativeRequest === undefined ? {} : { nativeRequest }),
        payloadDigest: fingerprint,
        permissionId: grant.permissionId,
        permissionGeneration: grant.generation,
        nowMs: Date.now(),
      });
      problems.answerObservation(input.problemId, input.requestRef, input.expectedProblemRevision, Date.now());
      return actions.find(executionId, userId, callerKey === 'WORKSHOP' ? undefined : `${userId}:${callerKey}`)!;
    });
  }

  reportOutcome(callerKey: string, problemId: string, raw: z.infer<typeof ReportProblemOutcomeSchema>) {
    const input = ReportProblemOutcomeSchema.parse(raw);
    const userId = this.dependencies.userId();
    const fingerprint = createHash('sha256').update(canonicalJsonScj1(input)).digest('hex');
    const commandId = createHash('sha256')
      .update(canonicalJsonScj1(['PROBLEM_OUTCOME_V1', userId, callerKey, problemId, input.requestId]))
      .digest('hex');
    return this.dependencies.db.transaction(() => {
      const { problems, actions, sourceEvidence } = this.dependencies;
      const previous = problems.outcome(commandId);
      if (previous !== null) {
        if (sourceEvidence.runFeedback.findCommand(userId, commandId)?.fingerprint !== fingerprint || previous.problem_id !== problemId) {
          throw new Error('CAPABILITY_OUTCOME_REQUEST_CONFLICT');
        }
        return outcomeView(previous);
      }
      const problem = problems.find(problemId, userId);
      const episode = problems.episode(input.episodeId, problemId);
      const execution = actions.find(input.executionId, userId, callerKey === 'WORKSHOP' ? undefined : `${userId}:${callerKey}`);
      if (problem?.revision !== input.expectedProblemRevision || episode?.execution_id !== input.executionId || execution?.state !== 'SUCCEEDED')
        throw new Error('CAPABILITY_OUTCOME_BINDING_INVALID');
      const answer = this.captureProblemAnswer(userId, commandId, 'PROBLEM_OUTCOME_V1', input.answer, fingerprint);
      const outcomeState = explicitProblemOutcome(answer.text);
      problems.recordOutcome({
        commandId,
        problemId,
        episodeId: input.episodeId,
        executionId: input.executionId,
        expectedProblemRevision: input.expectedProblemRevision,
        outcomeState,
        evidence: answer.ref,
        nowMs: Date.now(),
      });
      if (execution.problemId === problemId) actions.recordOutcome(input.executionId, outcomeState, Date.now(), answer.ref);
      return outcomeView(problems.outcome(commandId)!);
    });
  }

  private captureProblemAnswer(
    userId: string,
    commandId: string,
    kind: 'PROBLEM_OBSERVATION_V1' | 'PROBLEM_OUTCOME_V1',
    answer: z.infer<typeof ProblemUserAnswerSchema>,
    fingerprint: string,
  ) {
    const { sourceEvidence, dataLifecycle } = this.dependencies;
    if (answer.kind === 'ACCEPTED_SOURCE' || answer.kind === 'USER_SOURCE') {
      const role = answer.kind === 'USER_SOURCE' ? 'USER' : answer.role;
      const span = sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'EXPLICIT_COMMAND', evidenceSpanIds: [answer.sourceRef.evidenceSpanId] }).spans[0];
      const source = sourceEvidence.inspectSource(answer.sourceRef.sourceId, { limit: 1 })?.source;
      if (
        span?.sourceId !== answer.sourceRef.sourceId ||
        span.sourceRevisionId !== answer.sourceRef.sourceRevisionId ||
        span.role !== role ||
        !span.eligibleForCognition ||
        source?.userId !== userId ||
        source.lifecycleState !== 'ACTIVE'
      )
        throw new Error('CAPABILITY_ANSWER_SOURCE_UNAVAILABLE');
      if (kind === 'PROBLEM_OUTCOME_V1' && role !== 'USER') throw new Error('CAPABILITY_OUTCOME_USER_REQUIRED');
      if (role === 'USER') sourceEvidence.runFeedback.bindAcceptedProblemReference({ userId, commandId, typedKind: kind, ...answer.sourceRef, fingerprint });
      return { ref: answer.sourceRef, text: span.quote };
    }
    const previous = sourceEvidence.runFeedback.findCommand(userId, commandId);
    if (previous !== null) {
      if (previous.typedKind !== kind || previous.fingerprint !== fingerprint || previous.record.lifecycleState !== 'ACTIVE') {
        throw new Error('CAPABILITY_ANSWER_REQUEST_CONFLICT');
      }
      return {
        ref: { sourceId: previous.record.sourceId, sourceRevisionId: previous.record.sourceRevisionId, evidenceSpanId: previous.record.evidenceSpanId },
        text: answer.text,
      };
    }
    const sourceId = sourceEvidence.runFeedback.allocateSourceId();
    const scope = exactDataUseScope({ operation: commandId, source: sourceId });
    const grant = dataLifecycle.grantUse({ useKind: 'USER_COMMAND_CAPTURE', userId, scope });
    const eligibility = dataLifecycle.checkGrantEligibility(grant.permissionId, { useKind: 'USER_COMMAND_CAPTURE', userId, scope });
    if (
      !eligibility.matchedGrants.some((candidate) => candidate.permissionId === grant.permissionId && candidate.generation === grant.generation) ||
      dataLifecycle.deletionBarrierFor('source', sourceId) !== null
    )
      throw new Error('PROBLEM_CAPTURE_DENIED');
    const captured = sourceEvidence.runFeedback.record({
      sourceId,
      userId,
      commandId,
      text: answer.text,
      permissionGeneration: grant.generation,
      fingerprint,
      ...(kind === 'PROBLEM_OBSERVATION_V1' ? { problemObservationCommandId: commandId } : { problemOutcomeCommandId: commandId }),
    });
    return {
      ref: { sourceId: captured.record.sourceId, sourceRevisionId: captured.record.sourceRevisionId, evidenceSpanId: captured.record.evidenceSpanId },
      text: answer.text,
    };
  }

  readStatus(callerKey: string, executionId: string) {
    const userId = this.dependencies.userId();
    const read = this.dependencies.actions.findForStatus(executionId, userId, callerKey === 'WORKSHOP' ? undefined : `${userId}:${callerKey}`);
    if (read === null) return null;
    const { execution, frozen } = read;
    const deliver = this.dependencies.deliveryCurrent(frozen);
    const view = this.dependencies.actions.presentation(executionId, deliver && frozen.methodKind === 'LEARNED' && execution.state === 'SUCCEEDED');
    const generated = (ref: ProblemSourceRef | null) => {
      if (ref === null || !deliver) return null;
      const span = this.dependencies.sourceEvidence.read({ mode: 'EXACT_SPANS', purpose: 'EXPLICIT_COMMAND', evidenceSpanIds: [ref.evidenceSpanId] }).spans[0];
      if (span?.sourceId !== ref.sourceId || span.sourceRevisionId !== ref.sourceRevisionId || !span.eligibleForCognition || span.role !== 'AGENT_GENERATED')
        return null;
      return { ...ref, text: span.quote, role: 'AGENT_GENERATED' as const };
    };
    const output = execution.state === 'SUCCEEDED' ? generated(view.output) : null;
    const historical = frozen.capabilityRevisionId === null ? null : this.dependencies.historicalCapabilityRevision(frozen.capabilityRevisionId);
    const revision = historical?.revision ?? null;
    const parsed = output === null ? null : readAnalysisResult(output.text);
    const analysisResult =
      parsed !== null &&
      parsed.executionId === executionId &&
      parsed.problemId === execution.problemId &&
      (parsed.methodRef.kind === 'BUILTIN_BASELINE'
        ? frozen.methodKind === 'BUILTIN_BASELINE' && parsed.methodRef.digest === frozen.methodDigest
        : frozen.methodKind === 'LEARNED' &&
          (historical === null || historical.digest === frozen.methodDigest) &&
          parsed.methodRef.capabilityRevisionId === frozen.capabilityRevisionId)
        ? interpretMethodAnalysis(
            parsed,
            historical === null
              ? null
              : methodOutputProvenance(
                  frozen,
                  historical,
                  (nodeId) => view.methodSteps.get(nodeId) ?? null,
                  (ref) => this.dependencies.historicalCapabilityRevision(ref.revisionId),
                ),
          )
        : null;
    const stepKind = (nodeId: number) => {
      if (frozen.methodKind === 'BUILTIN_BASELINE') return BASELINE_GRAPH[nodeId - 1]!.kind.toLowerCase();
      if (nodeId <= 12) return revision?.specification.workflow[nodeId - 1]?.kind ?? 'unavailable';
      const parentNode = revision?.specification.workflow[Math.floor((nodeId - 13) / 12)];
      const child =
        parentNode?.kind === 'invoke_capability' ? (this.dependencies.historicalCapabilityRevision(parentNode.dependencyRevisionId)?.revision ?? null) : null;
      return child?.specification.workflow[(nodeId - 13) % 12]?.kind ?? 'unavailable';
    };
    const episode = this.dependencies.problems.episodeForExecution(executionId);
    return {
      ...execution,
      methodVersion: frozen.methodVersion,
      episodeId: episode?.episode_id ?? null,
      output: output === null || analysisResult === null ? null : { ...output, text: analysisResult.summary },
      analysisResult,
      observation: execution.state === 'WAITING_OBSERVATION' ? generated(view.observation) : null,
      evidenceRefs: (deliver ? frozen.currentRefs : []).map(({ sourceId, sourceRevisionId, evidenceSpanId }) => ({
        sourceId,
        sourceRevisionId,
        evidenceSpanId,
      })),
      steps: view.steps.map((step) => ({ ...step, kind: stepKind(step.nodeId) })),
    };
  }

  cancelTask(callerKey: string, executionId: string, expectedRevision: number) {
    const userId = this.dependencies.userId();
    return this.dependencies.db.transaction(() => {
      const execution = this.dependencies.actions.cancel(
        executionId,
        userId,
        callerKey === 'WORKSHOP' ? undefined : `${userId}:${callerKey}`,
        expectedRevision,
        Date.now(),
      );
      if (execution !== null) this.dependencies.problems.invalidateObservation(executionId, Date.now());
      return execution;
    });
  }
}

function outcomeView(row: {
  command_id: string;
  problem_id: string;
  episode_id: string;
  execution_id: string;
  outcome_state: 'SATISFIED' | 'UNSATISFIED' | 'UNKNOWN';
}) {
  return { commandId: row.command_id, problemId: row.problem_id, episodeId: row.episode_id, executionId: row.execution_id, outcomeState: row.outcome_state };
}
