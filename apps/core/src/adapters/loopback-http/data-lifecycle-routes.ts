import { z } from 'zod';
import {
  AgentRunsResponseSchema,
  AgentRunStopCommandSchema,
  AgentRunStopResponseSchema,
  DataUseGrantCommandSchema,
  DataUseRevokeCommandSchema,
  DataUsesCommandResponseSchema,
} from './contracts/data-lifecycle.js';
import { dataUseOverviews } from './browser-view-mappers.js';
import type { VerticalRouteContext } from './route-context.js';
import { AgentRuntimeRunUnknown } from '../../modules/agent-runtime/agent-runtime.js';
import { DataUseGrantUnknown } from '../../modules/data-lifecycle/data-lifecycle.js';
import { ModelProfileGenerationConflict } from '../../application/model-profiles.js';
import {
  AgentRegistrationUnknown,
  ModelProfileUnknown,
  ProjectUnknown,
} from '../../modules/user-control/user-control.js';

type DataLifecycleRouteContext = VerticalRouteContext<
  'activityLog' | 'agentRuntime' | 'dataLifecycle' | 'transaction' | 'userControl',
  'requireWebSession' | 'requireProject'
>;

export function registerDataLifecycleRoutes(context: DataLifecycleRouteContext): void {
  const { app, options, requireWebSession, requireProject, sendError } = context;

  app.post('/api/v1/data-use-grants', async (request, reply) => {
    const parsed = DataUseGrantCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'DATA_USE_COMMAND_INVALID');
    try {
      options.transaction(() => {
        if (
          parsed.data.projectId !== null &&
          !options.userControl.listProjects().some((project) => project.projectId === parsed.data.projectId)
        ) {
          throw new ProjectUnknown(parsed.data.projectId);
        }
        if (
          parsed.data.agentRegistrationId !== null &&
          options.userControl.getAgentConnection(parsed.data.agentRegistrationId) === null
        ) {
          throw new AgentRegistrationUnknown(parsed.data.agentRegistrationId);
        }
        if (parsed.data.useKind === 'COGNITION_MODEL_PROCESSING') {
          const provider = options.userControl
            .listCognitionModelProfiles()
            .find((profile) => profile.profileId === parsed.data.providerId);
          if (provider === undefined) throw new ModelProfileUnknown(parsed.data.providerId ?? '');
          if (
            provider.processingLocation !== parsed.data.processingLocation ||
            provider.generation !== parsed.data.profileGeneration
          ) {
            throw new ModelProfileGenerationConflict(provider.profileId);
          }
        }
        const created = options.dataLifecycle.grantScopedUse({
          useKind: parsed.data.useKind,
          userId: options.userControl.getState().userId,
          projectId: parsed.data.projectId,
          agentRegistrationId: parsed.data.agentRegistrationId,
          processingLocation: parsed.data.processingLocation,
          providerId: parsed.data.providerId,
          profileGeneration: parsed.data.profileGeneration,
        });
        options.activityLog.record(
          'DATA_USE_GRANTED',
          'data_use_grant',
          created.permissionId,
          `${created.useKind} granted (generation ${created.generation})`,
        );
      });
    } catch (error) {
      if (error instanceof ProjectUnknown || error instanceof AgentRegistrationUnknown) {
        return sendError(reply, 404, error.code);
      }
      if (error instanceof ModelProfileUnknown) return sendError(reply, 404, error.code);
      if (error instanceof ModelProfileGenerationConflict) return sendError(reply, 409, error.code);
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
    const parsed = z.object({ projectId: z.string().min(1) }).strict().safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'AGENT_RUN_QUERY_INVALID');
    if (!requireProject(parsed.data.projectId, reply)) return;
    return AgentRunsResponseSchema.parse({
      projectId: parsed.data.projectId,
      runs: options.agentRuntime.listRunsForProject(parsed.data.projectId, 50).map((run) => ({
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
    if (!requireProject(parsed.data.projectId, reply)) return;
    try {
      const result = options.agentRuntime.requestRunStopForProject(
        params.data.runId,
        parsed.data.projectId,
      );
      options.activityLog.record('RUN_STOP_REQUESTED', 'agent_run', params.data.runId, result.outcome);
      return AgentRunStopResponseSchema.parse({ runId: params.data.runId, ...result });
    } catch (error) {
      if (error instanceof AgentRuntimeRunUnknown) return sendError(reply, 404, error.code);
      throw error;
    }
  });
}
