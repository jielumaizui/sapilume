import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AgentRuntimeRunUnknown } from '../../modules/agent-runtime/agent-runtime.js';
import { RunFeedbackRunDeleted, RunFeedbackRunUnknown, RunFeedbackTargetMismatch } from '../../application/run-feedback-command.js';
import { RunFeedbackConflict, RunFeedbackInvalid } from '../../modules/source-evidence/source-run-feedback.js';
import type { ContextExposureRecord, RunCoordinationRecord } from '../../modules/agent-runtime/agent-runtime-contract.js';
import { recordActivityAfterCommit } from '../../support/activity-log-support.js';
import {
  AgentRunDeleteCommandSchema,
  AgentRunDeleteResponseSchema,
  AgentRunDeletionPreviewCommandSchema,
  AgentRunDeletionPreviewResponseSchema,
  AgentRunDetailResponseSchema,
  AgentRunEndCoordinationCommandSchema,
  AgentRunEndCoordinationResponseSchema,
  AgentRunFactsResponseSchema,
  AgentRunFeedbackCommandSchema,
  AgentRunFeedbackResponseSchema,
  AgentRunSuggestionDismissalParamsSchema,
  AgentRunSuggestionDismissalResponseSchema,
  AgentRunStopCommandSchema,
  AgentRunStopResponseSchema,
  AgentRunsResponseSchema,
} from './contracts/agent-runtime.js';
import type { VerticalRouteContext } from './route-context.js';

type AgentRuntimeRouteContext = VerticalRouteContext<
  'activityLog' | 'agentRuntime' | 'runFeedback' | 'context' | 'dataLifecycle' | 'needsAttention' | 'transaction' | 'userControl' | 'agentGateway',
  'requireWebSession'
>;

const RunCursorSchema = z.tuple([z.literal(1), z.number().int().nonnegative(), z.string().min(1)]);
const FactCursorSchema = z.tuple([z.literal(1), z.number().int().nonnegative(), z.string().min(1)]);

function encodeCursor(value: readonly [1, number, string]): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string | undefined, schema: typeof RunCursorSchema): { readonly createdAtMs: number; readonly id: string } | null {
  if (cursor === undefined) return null;
  if (!/^[A-Za-z0-9_-]+$/u.test(cursor)) throw new Error('invalid cursor');
  const parsed = schema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
  if (encodeCursor(parsed) !== cursor) throw new Error('non-canonical cursor');
  return { createdAtMs: parsed[1], id: parsed[2] };
}

function runSummary(run: RunCoordinationRecord, latest: ContextExposureRecord | null, feedbackCount: number) {
  return {
    runId: run.runId,
    agentRegistrationId: run.agentRegistrationId,
    revision: run.revision,
    fidelity: run.fidelity,
    initialContextEligible: run.initialContextEligible,
    observability: run.observability,
    state: run.state,
    closeReason: run.closeReason,
    runStopResult: run.runStopResult === 'UNSUPPORTED_BY_CONNECTOR' ? run.runStopResult : null,
    dismissedReasons: run.dismissedReasons,
    createdAtMs: run.createdAtMs,
    lastObservedAtMs: run.lastObservedAtMs,
    closedAtMs: run.closedAtMs,
    feedbackCount,
    latestContext: latest === null ? null : { exposureId: latest.exposureId, status: latest.status, outcome: latest.outcome, handoff: latest.handoff },
  };
}

function currentSuggestion(
  context: AgentRuntimeRouteContext,
  inspection: NonNullable<ReturnType<AgentRuntimeRouteContext['options']['agentRuntime']['inspectRun']>>,
) {
  const { options } = context;
  if (inspection.run.state !== 'OPEN' || !inspection.run.initialContextEligible) return null;
  const connection = options.userControl.getAgentConnection(inspection.run.agentRegistrationId);
  const connectionAvailable = connection?.preference === 'enabled' && inspection.run.observability === 'OBSERVABLE';
  const deliveryAccessAvailable = options.dataLifecycle
    .listCurrentGrantedGrants('CONTEXT_DELIVERY', options.userControl.getState().userId)
    .some((grant) => grant.scope.agent.mode === 'EXACT' && grant.scope.agent.value === inspection.run.agentRegistrationId);
  const latestSettled = [...inspection.exposures].reverse().find((exposure) => exposure.status === 'SETTLED') ?? null;
  const evidenceIssue =
    latestSettled?.contextPackIdentity === null || latestSettled === null
      ? null
      : options.context.suggestionEvidenceIssue({
          runId: inspection.run.runId,
          nativeTurnId: inspection.run.nativeTurnId,
          packIdentity: latestSettled.contextPackIdentity,
        });
  const suggestion = options.agentRuntime.controls.suggestion({
    run: inspection.run,
    latestExposure: latestSettled,
    deliveryAccessAvailable,
    connectionAvailable,
    evidenceIssueDetailCode: evidenceIssue?.detailCode ?? null,
  });
  if (suggestion === null) return null;
  const explicitRefreshes = inspection.exposures.filter((exposure) => exposure.requestKind === 'EXPLICIT_REFRESH').length;
  return {
    ...suggestion,
    targetPackId: suggestion.reason === 'EVIDENCE_GAP_OR_CONFLICT' ? (evidenceIssue?.packId ?? null) : null,
    canRequestExplicitContext:
      suggestion.reason === 'CONTEXT_ATTEMPT_FAILED' &&
      connection !== null &&
      options.agentGateway.contextRefreshSurface(connection.agentType) === 'EXPLICIT_MCP_TOOL' &&
      connectionAvailable &&
      deliveryAccessAvailable &&
      latestSettled !== null &&
      explicitRefreshes < inspection.run.refreshLimit,
  };
}

function factView(fact: NonNullable<ReturnType<AgentRuntimeRouteContext['options']['agentRuntime']['listRunFacts']>>['facts'][number]) {
  const { runId: _runId, ...view } = fact;
  return view;
}

function operationId(commandId: string): string {
  return `agent-run-delete:${createHash('sha256').update(commandId, 'utf8').digest('hex')}`;
}

function deletionFingerprint(runId: string, revision: number, generation: number): string {
  return createHash('sha256')
    .update(JSON.stringify([runId, revision, generation]), 'utf8')
    .digest('hex');
}

function deletionOperationView(operation: {
  readonly operationId: string;
  readonly runId: string;
  readonly deletionGeneration: number;
  readonly status: 'WAITING' | 'PARTIAL' | 'FAILED' | 'COMPLETED';
}) {
  return {
    operationId: operation.operationId,
    runId: operation.runId,
    deletionGeneration: operation.deletionGeneration,
    status: operation.status === 'COMPLETED' ? 'COMPLETED' : operation.status === 'FAILED' ? 'FAILED' : 'PENDING',
  };
}

function deletionResponseStatus(status: 'WAITING' | 'PARTIAL' | 'FAILED' | 'COMPLETED'): 200 | 202 {
  return status === 'WAITING' || status === 'PARTIAL' ? 202 : 200;
}

function deletedStatus(context: AgentRuntimeRouteContext, runId: string): 404 | 410 {
  return context.options.dataLifecycle.agentRunDeletionByRunId(runId) === null ? 404 : 410;
}

class AgentRunMutationConflict extends Error {
  constructor(readonly code: 'AGENT_RUN_REVISION_CONFLICT' | 'AGENT_RUN_DELETION_GENERATION_CONFLICT') {
    super(code);
    this.name = 'AgentRunMutationConflict';
  }
}

export function registerAgentRuntimeRoutes(context: AgentRuntimeRouteContext): void {
  const { app, options, requireWebSession, sendError } = context;

  app.get('/api/v1/agent-runs', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z
      .object({
        agentRegistrationId: z.string().min(1).optional(),
        state: z.enum(['OPEN', 'ENDED']).optional(),
        cursor: z.string().min(1).max(1_024).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(50),
      })
      .strict()
      .safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'AGENT_RUN_QUERY_INVALID');
    let after: { createdAtMs: number; runId: string } | null;
    try {
      const decoded = decodeCursor(parsed.data.cursor, RunCursorSchema);
      after = decoded === null ? null : { createdAtMs: decoded.createdAtMs, runId: decoded.id };
    } catch {
      return sendError(reply, 400, 'AGENT_RUN_CURSOR_INVALID');
    }
    const page = options.agentRuntime.listRuns({
      agentRegistrationId: parsed.data.agentRegistrationId ?? null,
      state: parsed.data.state ?? null,
      after,
      limit: parsed.data.limit,
    });
    const latestExposures = options.agentRuntime.latestExposuresForRuns(page.runs.map((run) => run.runId));
    const feedbackCounts = options.agentRuntime.feedbackCountsForRuns(page.runs.map((run) => run.runId));
    return AgentRunsResponseSchema.parse({
      items: page.runs.map((run) => runSummary(run, latestExposures.get(run.runId) ?? null, feedbackCounts.get(run.runId) ?? 0)),
      nextCursor: page.nextCursor === null ? null : encodeCursor([1, page.nextCursor.createdAtMs, page.nextCursor.runId]),
    });
  });

  app.get('/api/v1/agent-runs/:runId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({ runId: z.string().min(1) })
      .strict()
      .safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'AGENT_RUN_ID_INVALID');
    const response = options.transaction(() => {
      const inspection = options.agentRuntime.inspectRun(params.data.runId, 50);
      if (inspection === null) return null;
      const feedbackCount = options.agentRuntime.feedbackCountsForRuns([inspection.run.runId]).get(inspection.run.runId) ?? 0;
      return AgentRunDetailResponseSchema.parse({
        run: runSummary(inspection.run, inspection.exposures.at(-1) ?? null, feedbackCount),
        exposures: inspection.exposures.map(({ runId: _runId, requestId: _requestId, ...exposure }) => ({
          ...exposure,
          contextPackId: options.agentRuntime.explanationSummary(inspection.run, exposure)?.packId ?? null,
        })),
        facts: inspection.facts.map(factView),
        nextFactCursor: inspection.nextFactCursor === null ? null : encodeCursor([1, inspection.nextFactCursor.createdAtMs, inspection.nextFactCursor.linkId]),
        suggestion: currentSuggestion(context, inspection),
      });
    });
    if (response === null) return sendError(reply, deletedStatus(context, params.data.runId), 'AGENT_RUN_NOT_FOUND');
    return response;
  });

  app.get('/api/v1/agent-runs/:runId/facts', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({ runId: z.string().min(1) })
      .strict()
      .safeParse(request.params);
    const query = z
      .object({ cursor: z.string().min(1).max(1_024).optional(), limit: z.coerce.number().int().min(1).max(100).default(50) })
      .strict()
      .safeParse(request.query);
    if (!params.success || !query.success) return sendError(reply, 400, 'AGENT_RUN_FACT_QUERY_INVALID');
    let after: { createdAtMs: number; linkId: string } | null;
    try {
      const decoded = decodeCursor(query.data.cursor, FactCursorSchema);
      after = decoded === null ? null : { createdAtMs: decoded.createdAtMs, linkId: decoded.id };
    } catch {
      return sendError(reply, 400, 'AGENT_RUN_FACT_CURSOR_INVALID');
    }
    const page = options.agentRuntime.listRunFacts({ runId: params.data.runId, after, limit: query.data.limit });
    if (page === null) return sendError(reply, deletedStatus(context, params.data.runId), 'AGENT_RUN_NOT_FOUND');
    return AgentRunFactsResponseSchema.parse({
      facts: page.facts.map(factView),
      nextCursor: page.nextCursor === null ? null : encodeCursor([1, page.nextCursor.createdAtMs, page.nextCursor.linkId]),
    });
  });

  app.post('/api/v1/agent-runs/:runId/feedback', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({ runId: z.string().min(1) })
      .strict()
      .safeParse(request.params);
    const body = AgentRunFeedbackCommandSchema.safeParse(request.body);
    if (!params.success || !body.success) return sendError(reply, 400, 'RUN_FEEDBACK_INVALID');
    try {
      const result = options.runFeedback.record({
        userId: options.userControl.getState().userId,
        runId: params.data.runId,
        ...body.data,
      });
      if (result.created) {
        await recordActivityAfterCommit(options, 'RUN_FEEDBACK_RECORDED', 'agent_run', result.runId, `Feedback saved to Source ${result.sourceId}`);
      }
      reply.code(result.created ? 201 : 200);
      return AgentRunFeedbackResponseSchema.parse(result);
    } catch (error) {
      if (error instanceof RunFeedbackRunDeleted) return sendError(reply, 410, error.code);
      if (error instanceof RunFeedbackRunUnknown) return sendError(reply, 404, error.code);
      if (error instanceof RunFeedbackTargetMismatch) return sendError(reply, 422, error.code);
      if (error instanceof RunFeedbackConflict) return sendError(reply, 409, error.code);
      if (error instanceof RunFeedbackInvalid) return sendError(reply, 400, error.code);
      throw error;
    }
  });

  app.post('/api/v1/agent-runs/:runId/stop', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({ runId: z.string().min(1) })
      .strict()
      .safeParse(request.params);
    const body = AgentRunStopCommandSchema.safeParse(request.body);
    if (!params.success || !body.success) return sendError(reply, 400, 'AGENT_RUN_STOP_INVALID');
    try {
      const result = options.agentRuntime.requestRunStop(params.data.runId);
      await recordActivityAfterCommit(options, 'RUN_STOP_REQUESTED', 'agent_run', params.data.runId, result.outcome);
      return AgentRunStopResponseSchema.parse({ runId: params.data.runId, ...result });
    } catch (error) {
      if (error instanceof AgentRuntimeRunUnknown) return sendError(reply, deletedStatus(context, params.data.runId), error.code);
      throw error;
    }
  });

  app.post('/api/v1/agent-runs/:runId/end-coordination', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({ runId: z.string().min(1) })
      .strict()
      .safeParse(request.params);
    const body = AgentRunEndCoordinationCommandSchema.safeParse(request.body);
    if (!params.success || !body.success) return sendError(reply, 400, 'AGENT_RUN_END_INVALID');
    const result = options.agentRuntime.controls.end({
      runId: params.data.runId,
      commandId: body.data.commandId,
      expectedRevision: body.data.expectedRevision,
      endedAtMs: Date.now(),
    });
    if (result === 'RUN_NOT_FOUND') return sendError(reply, deletedStatus(context, params.data.runId), 'AGENT_RUN_NOT_FOUND');
    if (result === 'REVISION_CONFLICT') return sendError(reply, 409, 'AGENT_RUN_REVISION_CONFLICT');
    if (result === 'COMMAND_CONFLICT') return sendError(reply, 409, 'IDEMPOTENCY_CONFLICT');
    if (result.record.closeReason === null) throw new Error('ended Run is missing close reason');
    if (result.changed) {
      await recordActivityAfterCommit(options, 'RUN_COORDINATION_ENDED', 'agent_run', result.record.runId, result.record.closeReason);
    }
    return AgentRunEndCoordinationResponseSchema.parse({
      runId: result.record.runId,
      runRevision: result.record.revision,
      outcome: result.outcome,
      changed: result.changed,
      closeReason: result.record.closeReason,
    });
  });

  app.put('/api/v1/agent-runs/:runId/suggestion-dismissals/:reason', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = AgentRunSuggestionDismissalParamsSchema.safeParse(request.params);
    if (!params.success || request.body !== undefined) return sendError(reply, 400, 'AGENT_RUN_SUGGESTION_DISMISSAL_INVALID');
    const result = options.agentRuntime.controls.dismiss(params.data);
    if (result === 'RUN_NOT_FOUND') return sendError(reply, deletedStatus(context, params.data.runId), 'AGENT_RUN_NOT_FOUND');
    if (result === 'RUN_NOT_OPEN') return sendError(reply, 409, 'AGENT_RUN_NOT_OPEN');
    if (result.changed) {
      await recordActivityAfterCommit(options, 'RUN_SUGGESTION_DISMISSED', 'agent_run', result.record.runId, params.data.reason);
    }
    return AgentRunSuggestionDismissalResponseSchema.parse({
      runId: result.record.runId,
      runRevision: result.record.revision,
      changed: result.changed,
      dismissedReasons: result.record.dismissedReasons,
    });
  });

  app.post('/api/v1/agent-runs/:runId/deletion-previews', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({ runId: z.string().min(1) })
      .strict()
      .safeParse(request.params);
    const body = AgentRunDeletionPreviewCommandSchema.safeParse(request.body);
    if (!params.success || !body.success) return sendError(reply, 400, 'AGENT_RUN_DELETION_PREVIEW_INVALID');
    const run = options.agentRuntime.findRun(params.data.runId);
    if (run === null) return sendError(reply, deletedStatus(context, params.data.runId), 'AGENT_RUN_NOT_FOUND');
    if (run.revision !== body.data.expectedRunRevision) return sendError(reply, 409, 'AGENT_RUN_REVISION_CONFLICT');
    const impact = options.agentRuntime.deletionImpact(run.runId);
    if (impact === null) return sendError(reply, 409, 'AGENT_RUN_REVISION_CONFLICT');
    return AgentRunDeletionPreviewResponseSchema.parse({
      runId: run.runId,
      runRevision: run.revision,
      deletionGeneration: options.dataLifecycle.currentAgentRunDeletionGeneration(run.runKey),
      deleteExposureCount: impact.exposureCount,
      deletePackCount: options.context.countPacksForRun(run.runId),
      deleteFactLinkCount: impact.factLinkCount,
      retainedSourceCount: impact.retainedSourceCount,
    });
  });

  app.delete('/api/v1/agent-runs/:runId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({ runId: z.string().min(1) })
      .strict()
      .safeParse(request.params);
    const body = AgentRunDeleteCommandSchema.safeParse(request.body);
    if (!params.success || !body.success) return sendError(reply, 400, 'AGENT_RUN_DELETE_INVALID');
    const id = operationId(body.data.commandId);
    const fingerprint = deletionFingerprint(params.data.runId, body.data.expectedRunRevision, body.data.expectedDeletionGeneration);
    const existing = options.dataLifecycle.agentRunDeletion(id);
    if (existing !== null) {
      if (existing.runId !== params.data.runId || existing.requestFingerprint !== fingerprint) {
        return sendError(reply, 409, 'IDEMPOTENCY_CONFLICT');
      }
      const operation =
        existing.status === 'COMPLETED' || existing.status === 'FAILED' ? existing : options.dataLifecycle.driveAgentRunDeletion(existing.operationId);
      if (existing.status !== 'COMPLETED' && operation.status === 'COMPLETED') {
        await recordActivityAfterCommit(options, 'AGENT_RUN_DELETED', 'agent_run', params.data.runId, operation.operationId);
      }
      return reply.code(deletionResponseStatus(operation.status)).send(AgentRunDeleteResponseSchema.parse(deletionOperationView(operation)));
    }
    const run = options.agentRuntime.findRun(params.data.runId);
    if (run === null) return sendError(reply, deletedStatus(context, params.data.runId), 'AGENT_RUN_NOT_FOUND');
    if (run.revision !== body.data.expectedRunRevision) return sendError(reply, 409, 'AGENT_RUN_REVISION_CONFLICT');
    if (options.dataLifecycle.currentAgentRunDeletionGeneration(run.runKey) !== body.data.expectedDeletionGeneration) {
      return sendError(reply, 409, 'AGENT_RUN_DELETION_GENERATION_CONFLICT');
    }
    let result!: ReturnType<typeof options.dataLifecycle.beginAgentRunDeletion>;
    try {
      options.transaction(() => {
        const current = options.agentRuntime.findRun(run.runId);
        if (current === null || current.revision !== body.data.expectedRunRevision) {
          throw new AgentRunMutationConflict('AGENT_RUN_REVISION_CONFLICT');
        }
        if (options.dataLifecycle.currentAgentRunDeletionGeneration(current.runKey) !== body.data.expectedDeletionGeneration) {
          throw new AgentRunMutationConflict('AGENT_RUN_DELETION_GENERATION_CONFLICT');
        }
        result = options.dataLifecycle.beginAgentRunDeletion({
          operationId: id,
          runId: current.runId,
          runKey: current.runKey,
          requestFingerprint: fingerprint,
        });
      });
    } catch (error) {
      if (error instanceof AgentRunMutationConflict) return sendError(reply, 409, error.code);
      throw error;
    }
    result = options.dataLifecycle.driveAgentRunDeletion(result.operationId);
    if (result.status === 'COMPLETED') {
      await recordActivityAfterCommit(options, 'AGENT_RUN_DELETED', 'agent_run', params.data.runId, result.operationId);
    }
    return reply.code(deletionResponseStatus(result.status)).send(AgentRunDeleteResponseSchema.parse(deletionOperationView(result)));
  });

  app.get('/api/v1/agent-run-deletions/:operationId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z
      .object({ operationId: z.string().min(1) })
      .strict()
      .safeParse(request.params);
    if (!params.success) return sendError(reply, 400, 'AGENT_RUN_DELETION_ID_INVALID');
    const operation = options.dataLifecycle.agentRunDeletion(params.data.operationId);
    return operation === null ? sendError(reply, 404, 'AGENT_RUN_DELETION_NOT_FOUND') : AgentRunDeleteResponseSchema.parse(deletionOperationView(operation));
  });
}
