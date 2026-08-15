import { z } from 'zod';
import {
  AgentRunsResponseSchema,
  AgentRunStopCommandSchema,
  AgentRunStopResponseSchema,
  DataUseGrantCommandSchema,
  DataUseRevokeCommandSchema,
  DataUsesCommandResponseSchema,
} from './contracts/data-lifecycle.js';
import { DATA_USE_DIMENSION_ANY } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { dataUseOverviews } from './browser-view-mappers.js';
import type { VerticalRouteContext } from './route-context.js';
import { AgentRuntimeRunUnknown } from '../../modules/agent-runtime/agent-runtime.js';
import { DataUseGrantUnknown } from '../../modules/data-lifecycle/data-lifecycle.js';
import {
  ModelProfileGenerationConflict,
  ModelProfileStateInvalid,
} from '../../application/model-profiles.js';
import {
  AgentRegistrationUnknown,
  ModelProfileUnknown,
} from '../../modules/user-control/user-control.js';
import {
  COGNITION_CONSOLIDATION_MODEL_PURPOSE,
  COGNITION_INTERPRETATION_MODEL_PURPOSE,
} from '../../modules/cognition/cognition-contract.js';
import {
  EMBEDDING_INDEX_MODEL_PURPOSE,
  EMBEDDING_QUERY_MODEL_PURPOSE,
} from '../../modules/context/embedding-model-port.js';
import { modelDestinationFingerprint } from '../../support/model-destination-fingerprint.js';
import type { ModelRole } from '../../modules/user-control/user-control-contract.js';

export function modelPurposesForProfileRole(role: ModelRole): readonly string[] {
  if (role === 'LLM') return [
    COGNITION_INTERPRETATION_MODEL_PURPOSE,
    COGNITION_CONSOLIDATION_MODEL_PURPOSE,
  ];
  if (role === 'EMBEDDING') return [EMBEDDING_INDEX_MODEL_PURPOSE, EMBEDDING_QUERY_MODEL_PURPOSE];
  return [];
}

type DataLifecycleRouteContext = VerticalRouteContext<
  'activityLog' | 'agentRuntime' | 'dataLifecycle' | 'transaction' | 'userControl',
  'requireWebSession'
>;

export function registerDataLifecycleRoutes(context: DataLifecycleRouteContext): void {
  const { app, options, requireWebSession, sendError } = context;

  app.post('/api/v1/data-use-grants', async (request, reply) => {
    const parsed = DataUseGrantCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'DATA_USE_COMMAND_INVALID');
    try {
      options.transaction(() => {
        if (
          parsed.data.agent.mode === 'EXACT'
          && options.userControl.getAgentConnection(parsed.data.agent.value) === null
        ) {
          throw new AgentRegistrationUnknown(parsed.data.agent.value);
        }
        if (parsed.data.useKind === 'MODEL_PROCESSING') {
          // The command schema already proved the full EXACT provider scope.
          const {
            processingLocation,
            provider,
            profileGeneration,
            modelRole,
            modelPurpose,
            destinationFingerprint,
          } = parsed.data;
          if (
            processingLocation.mode !== 'EXACT'
            || provider.mode !== 'EXACT'
            || profileGeneration.mode !== 'EXACT'
            || modelRole.mode !== 'EXACT'
            || modelPurpose.mode !== 'EXACT'
            || destinationFingerprint.mode !== 'EXACT'
          ) {
            throw new Error('model processing grant lost its exact remote scope');
          }
          const profile = options.userControl
            .listCognitionModelProfiles()
            .find((candidate) => candidate.profileId === provider.value);
          if (profile === undefined) throw new ModelProfileUnknown(provider.value);
          if (profile.state !== 'active' || profile.capabilityFingerprint === null) {
            throw new ModelProfileStateInvalid('model processing grants require an active verified profile');
          }
          const expectedPurposes = modelPurposesForProfileRole(profile.role);
          if (
            profile.generation !== profileGeneration.value
            || profile.role !== modelRole.value
            || !expectedPurposes.includes(modelPurpose.value)
            || modelDestinationFingerprint(profile.destination) !== destinationFingerprint.value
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
        options.activityLog.record(
          'DATA_USE_GRANTED',
          'data_use_grant',
          created.permissionId,
          `${created.useKind} granted (generation ${created.generation})`,
        );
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
        options.activityLog.record(
          'DATA_USE_REVOKED',
          'data_use_grant',
          revoked.permissionId,
          `${revoked.useKind} revoked (generation ${revoked.generation})`,
        );
      });
    } catch (error) {
      if (error instanceof DataUseGrantUnknown) return sendError(reply, 404, error.code);
      throw error;
    }
    return DataUsesCommandResponseSchema.parse({ dataUses: dataUseOverviews(options.dataLifecycle) });
  });

  app.get('/api/v1/agent-runs', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z.object({
      limit: z.coerce.number().int().min(1).max(100).default(50),
    }).strict().safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'AGENT_RUN_QUERY_INVALID');
    return AgentRunsResponseSchema.parse({
      runs: options.agentRuntime.listOpenRuns(parsed.data.limit).map((run) => ({
        runId: run.runId,
        agentRegistrationId: run.agentRegistrationId,
        state: run.state,
        runStopResult: run.runStopResult === 'UNSUPPORTED_BY_CONNECTOR'
          ? 'UNSUPPORTED_BY_CONNECTOR'
          : null,
      })),
    });
  });

  app.post('/api/v1/agent-runs/:runId/stop', async (request, reply) => {
    const params = z.object({ runId: z.string().min(1) }).strict().safeParse(request.params);
    const parsed = AgentRunStopCommandSchema.safeParse(request.body);
    if (!params.success || !parsed.success) return sendError(reply, 400, 'AGENT_RUN_STOP_INVALID');
    try {
      const result = options.agentRuntime.requestRunStop(params.data.runId);
      options.activityLog.record('RUN_STOP_REQUESTED', 'agent_run', params.data.runId, result.outcome);
      return AgentRunStopResponseSchema.parse({ runId: params.data.runId, ...result });
    } catch (error) {
      if (error instanceof AgentRuntimeRunUnknown) return sendError(reply, 404, error.code);
      throw error;
    }
  });
}
