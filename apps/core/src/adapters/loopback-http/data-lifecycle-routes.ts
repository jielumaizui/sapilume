import { z } from 'zod';
import { ModelProfileGenerationConflict, ModelProfileStateInvalid, modelPurposesForProfileRole } from '../../application/model-profiles.js';
import { AgentRuntimeRunUnknown } from '../../modules/agent-runtime/agent-runtime.js';
import { DataUseGrantUnknown } from '../../modules/data-lifecycle/data-lifecycle.js';
import { DATA_USE_DIMENSION_ANY } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { AgentRegistrationUnknown, ModelProfileUnknown } from '../../modules/user-control/user-control.js';
import { recordActivityAfterCommit } from '../../support/activity-log-support.js';
import { modelDestinationFingerprint } from '../../support/model-destination-fingerprint.js';
import { dataUseGrantView, dataUseOverviews } from './browser-view-mappers.js';
import {
  AgentRunStopCommandSchema,
  AgentRunStopResponseSchema,
  AgentRunsResponseSchema,
  DataUseGrantCommandSchema,
  DataUseGrantHistoryResponseSchema,
  DataUseRevokeCommandSchema,
  DataUsesCommandResponseSchema,
} from './contracts/data-lifecycle.js';
import type { VerticalRouteContext } from './route-context.js';

type DataLifecycleRouteContext = VerticalRouteContext<
  'activityLog' | 'agentRuntime' | 'dataLifecycle' | 'needsAttention' | 'transaction' | 'userControl',
  'requireWebSession'
>;

const DataUseGrantHistoryCursorSchema = z.tuple([z.literal(1), z.number().int().nonnegative(), z.string().min(1)]);
const encodeGrantHistoryCursor = (cursor: { readonly updatedAtMs: number; readonly permissionId: string }): string =>
  Buffer.from(JSON.stringify([1, cursor.updatedAtMs, cursor.permissionId]), 'utf8').toString('base64url');
const decodeGrantHistoryCursor = (cursor: string | undefined): { readonly updatedAtMs: number; readonly permissionId: string } | null => {
  if (cursor === undefined || !/^[A-Za-z0-9_-]+$/u.test(cursor)) return null;
  try {
    const parsed = DataUseGrantHistoryCursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
    const value = { updatedAtMs: parsed[1], permissionId: parsed[2] };
    return encodeGrantHistoryCursor(value) === cursor ? value : null;
  } catch {
    return null;
  }
};

export function registerDataLifecycleRoutes(context: DataLifecycleRouteContext): void {
  const { app, options, requireWebSession, sendError } = context;

  app.post('/api/v1/data-use-grants', async (request, reply) => {
    const parsed = DataUseGrantCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'DATA_USE_COMMAND_INVALID');
    try {
      options.transaction(() => {
        if (parsed.data.agent.mode === 'EXACT' && options.userControl.getAgentConnection(parsed.data.agent.value) === null) {
          throw new AgentRegistrationUnknown(parsed.data.agent.value);
        }
        if (parsed.data.useKind === 'MODEL_PROCESSING') {
          // The command schema already proved the full EXACT provider scope.
          const { processingLocation, provider, profileGeneration, modelRole, modelPurpose, destinationFingerprint } = parsed.data;
          if (
            processingLocation.mode !== 'EXACT' ||
            provider.mode !== 'EXACT' ||
            profileGeneration.mode !== 'EXACT' ||
            modelRole.mode !== 'EXACT' ||
            modelPurpose.mode !== 'EXACT' ||
            destinationFingerprint.mode !== 'EXACT'
          ) {
            throw new Error('model processing grant lost its exact remote scope');
          }
          const profile = options.userControl.listCognitionModelProfiles().find((candidate) => candidate.profileId === provider.value);
          if (profile === undefined) throw new ModelProfileUnknown(provider.value);
          if (profile.state !== 'active' || profile.capabilityFingerprint === null) {
            throw new ModelProfileStateInvalid('model processing grants require an active verified profile');
          }
          const expectedPurposes = modelPurposesForProfileRole(profile.role);
          if (
            profile.generation !== profileGeneration.value ||
            profile.role !== modelRole.value ||
            !expectedPurposes.some((purpose) => purpose === modelPurpose.value) ||
            modelDestinationFingerprint(profile.destination) !== destinationFingerprint.value
          ) {
            throw new ModelProfileGenerationConflict(profile.profileId);
          }
        }
        const created = options.dataLifecycle.grantUse({
          useKind: parsed.data.useKind,
          userId: options.userControl.getState().userId,
          scope: {
            agent: parsed.data.agent,
            source: DATA_USE_DIMENSION_ANY,
            operation: DATA_USE_DIMENSION_ANY,
            processingLocation: parsed.data.processingLocation,
            provider: parsed.data.provider,
            profileGeneration: parsed.data.profileGeneration,
            binding: DATA_USE_DIMENSION_ANY,
            modelRole: parsed.data.modelRole,
            modelPurpose: parsed.data.modelPurpose,
            destinationFingerprint: parsed.data.destinationFingerprint,
          },
          retentionPolicy: 'KEEP_UNTIL_USER_DELETES',
        });
        options.activityLog.record('DATA_USE_GRANTED', 'data_use_grant', created.permissionId, `${created.useKind} granted (generation ${created.generation})`);
      });
    } catch (error) {
      if (error instanceof AgentRegistrationUnknown || error instanceof ModelProfileUnknown) {
        return sendError(reply, 404, error.code);
      }
      if (error instanceof ModelProfileGenerationConflict || error instanceof ModelProfileStateInvalid) {
        return sendError(reply, 409, error.code);
      }
      throw error;
    }
    return DataUsesCommandResponseSchema.parse({ dataUses: dataUseOverviews(options.dataLifecycle) });
  });

  app.post('/api/v1/data-use-grants/revoke', async (request, reply) => {
    const parsed = DataUseRevokeCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'DATA_USE_COMMAND_INVALID');
    try {
      options.transaction(() => {
        const revoked = options.dataLifecycle.revokeGrant(parsed.data.permissionId);
        options.activityLog.record('DATA_USE_REVOKED', 'data_use_grant', revoked.permissionId, `${revoked.useKind} revoked (generation ${revoked.generation})`);
      });
    } catch (error) {
      if (error instanceof DataUseGrantUnknown) return sendError(reply, 404, error.code);
      throw error;
    }
    return DataUsesCommandResponseSchema.parse({ dataUses: dataUseOverviews(options.dataLifecycle) });
  });

  app.get('/api/v1/data-use-grants/history', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z
      .object({
        cursor: z.string().min(1).max(1_024).optional(),
        limit: z.coerce.number().int().min(1).max(100).default(20),
      })
      .strict()
      .safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'DATA_USE_HISTORY_QUERY_INVALID');
    const after = decodeGrantHistoryCursor(parsed.data.cursor);
    if (parsed.data.cursor !== undefined && after === null) return sendError(reply, 400, 'DATA_USE_HISTORY_CURSOR_INVALID');
    const page = options.dataLifecycle.listGrantHistoryPage({
      userId: options.userControl.getState().userId,
      after,
      limit: parsed.data.limit,
    });
    return DataUseGrantHistoryResponseSchema.parse({
      grants: page.grants.map(dataUseGrantView),
      nextCursor: page.nextCursor === null ? null : encodeGrantHistoryCursor(page.nextCursor),
    });
  });

  app.get('/api/v1/agent-runs', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z
      .object({
        limit: z.coerce.number().int().min(1).max(100).default(50),
      })
      .strict()
      .safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'AGENT_RUN_QUERY_INVALID');
    return AgentRunsResponseSchema.parse({
      runs: options.agentRuntime.listOpenRuns(parsed.data.limit).map((run) => ({
        runId: run.runId,
        agentRegistrationId: run.agentRegistrationId,
        state: run.state,
        runStopResult: run.runStopResult === 'UNSUPPORTED_BY_CONNECTOR' ? 'UNSUPPORTED_BY_CONNECTOR' : null,
      })),
    });
  });

  app.post('/api/v1/agent-runs/:runId/stop', async (request, reply) => {
    const params = z
      .object({ runId: z.string().min(1) })
      .strict()
      .safeParse(request.params);
    const parsed = AgentRunStopCommandSchema.safeParse(request.body);
    if (!params.success || !parsed.success) return sendError(reply, 400, 'AGENT_RUN_STOP_INVALID');
    try {
      const result = options.agentRuntime.requestRunStop(params.data.runId);
      await recordActivityAfterCommit(options, 'RUN_STOP_REQUESTED', 'agent_run', params.data.runId, result.outcome);
      return AgentRunStopResponseSchema.parse({ runId: params.data.runId, ...result });
    } catch (error) {
      if (error instanceof AgentRuntimeRunUnknown) return sendError(reply, 404, error.code);
      throw error;
    }
  });
}
