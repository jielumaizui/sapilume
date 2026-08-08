import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  AgentsCommandResponseSchema,
  AgentRunsResponseSchema,
  AgentRunStopCommandSchema,
  AgentRunStopResponseSchema,
  BrowserCognitionCommandRequestSchema,
  BrowserCognitionCommandResponseSchema,
  ControlCenterOpenTicketResponseSchema,
  ControlCenterSessionBootstrapSchema,
  DataUseGrantCommandSchema,
  DataUseRevokeCommandSchema,
  DataUsesCommandResponseSchema,
  DiagnosticsRecheckResponseSchema,
} from './control-center-contract.js';
import type { ControlCenterServerOptions } from './server-dependencies.js';
import { dataUseOverviews } from './browser-view-mappers.js';
import { openTicketUrl } from '../../composition/web-session-bootstrap.js';
import {
  AgentRuntimeRunUnknown,
} from '../../modules/agent-runtime/agent-runtime.js';
import {
  DataUseGrantUnknown,
} from '../../modules/data-lifecycle/data-lifecycle.js';
import { DiagnosticsCheckFailed } from '../../support/diagnostics-read-model.js';
import { CognitionCommandInvalid } from '../../modules/cognition/cognition-contract.js';
import {
  ModelProfileGenerationConflict,
} from '../../application/model-profiles.js';
import {
  AgentRegistrationUnknown,
  ModelProfileUnknown,
  ProjectNameConflict,
  ProjectNameInvalid,
  ProjectUnknown,
  UserControlStateCorrupt,
  UserControlTransitionInvalid,
  type UserControlState,
} from '../../modules/user-control/user-control.js';
import {
  AgentDefaultProjectCommandSchema,
  AgentPreferenceCommandSchema,
  AgentProjectMappingCommandSchema,
  AgentProjectMappingRemoveCommandSchema,
  ProjectCommandResponseSchema,
  ProjectCreateCommandSchema,
  ProjectRenameCommandSchema,
  ProjectSelectCommandSchema,
  UserControlCommandResponseSchema,
  UserControlEmptyCommandSchema,
  UserControlLocaleCommandSchema,
} from '../../modules/user-control/user-control-contract.js';

type BrowserControlOptions = Pick<
  ControlCenterServerOptions,
  | 'activityLog'
  | 'agentGateway'
  | 'agentRuntime'
  | 'commandRouter'
  | 'dataLifecycle'
  | 'diagnosticsReadModel'
  | 'needsAttention'
  | 'sessionBootstrap'
  | 'sessions'
  | 'transaction'
  | 'userControl'
>;

type SendError = (
  reply: FastifyReply,
  statusCode: number,
  code: string,
  details?: Record<string, unknown>,
) => FastifyReply;

interface BrowserControlRouteContext {
  app: FastifyInstance;
  options: BrowserControlOptions;
  canonicalAddress: string;
  webSessionToken(request: FastifyRequest): string | undefined;
  sessionPayload(session: { sessionId: string; csrfToken: string }): unknown;
  requireWebSession(request: FastifyRequest, reply: FastifyReply): boolean;
  requireProject(projectId: string, reply: FastifyReply): boolean;
  sendError: SendError;
}

function userControlResponse(
  reply: FastifyReply,
  operation: () => UserControlState,
  sendError: SendError,
) {
  try {
    return UserControlCommandResponseSchema.parse({ userControl: operation() });
  } catch (error) {
    if (error instanceof UserControlTransitionInvalid) return sendError(reply, 409, error.code);
    if (error instanceof UserControlStateCorrupt) return sendError(reply, 500, error.code);
    throw error;
  }
}

function projectCommandResponse(
  options: BrowserControlOptions,
  reply: FastifyReply,
  operation: () => unknown,
  sendError: SendError,
) {
  try {
    operation();
    return ProjectCommandResponseSchema.parse({
      userControl: options.userControl.getState(),
      projects: options.userControl.listProjects(),
    });
  } catch (error) {
    if (error instanceof ProjectNameInvalid) return sendError(reply, 400, error.code);
    if (error instanceof ProjectNameConflict) return sendError(reply, 409, error.code);
    if (error instanceof ProjectUnknown) return sendError(reply, 404, error.code);
    if (error instanceof UserControlStateCorrupt) return sendError(reply, 500, error.code);
    throw error;
  }
}

/**
 * Registers browser session, user-control, permission and RunStop routes.
 * All state remains in the injected owners and all browser write guards stay
 * in the one server hook; this registrar only maps the stable HTTP contract.
 */
export function registerBrowserControlRoutes(context: BrowserControlRouteContext): void {
  const {
    app,
    options,
    canonicalAddress,
    webSessionToken,
    sessionPayload,
    requireWebSession,
    requireProject,
    sendError,
  } = context;

  app.post('/api/v1/diagnostics/recheck', async (_request, reply) => {
    try {
      return DiagnosticsRecheckResponseSchema.parse(options.diagnosticsReadModel.recheck());
    } catch (error) {
      if (error instanceof DiagnosticsCheckFailed) return sendError(reply, 500, error.code);
      throw error;
    }
  });

  app.post('/api/v1/cognition-commands', async (request, reply) => {
    const parsed = BrowserCognitionCommandRequestSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    try {
      const outcome = await options.commandRouter.submitBrowserCommand({
        kind: parsed.data.operation,
        commandText: parsed.data.commandText,
        projectId: parsed.data.projectId,
        callerIdempotencyKey: parsed.data.idempotencyKey,
        targetHint:
          parsed.data.cognitionId !== null && parsed.data.cognitionId !== undefined
            ? {
                kind: 'COGNITION_ID',
                cognitionId: parsed.data.cognitionId,
                requestedScope: parsed.data.requestedScope ?? undefined,
                scopeAgentRegistrationId: parsed.data.scopeAgentRegistrationId ?? undefined,
                scopeAuthorizationBasis:
                  parsed.data.scopeConfirmation === true ? 'BROWSER_SCOPE_DIALOG' : undefined,
              }
            : parsed.data.evidenceRefs !== null
              ? { kind: 'EVIDENCE_REFS', evidenceSpanIds: parsed.data.evidenceRefs }
              : parsed.data.exactQuote !== null
                ? { kind: 'EXACT_QUOTE', quote: parsed.data.exactQuote }
                : null,
      });
      return BrowserCognitionCommandResponseSchema.parse(outcome);
    } catch (error) {
      if (error instanceof CognitionCommandInvalid) return sendError(reply, 400, error.code);
      throw error;
    }
  });

  app.get('/api/v1/cognition-commands/:operationId', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const params = z.object({ operationId: z.string().min(1) }).strict().safeParse(request.params);
    const query = z.object({ projectId: z.string().min(1) }).strict().safeParse(request.query);
    if (!params.success || !query.success) return sendError(reply, 400, 'COGNITION_STATUS_INVALID');
    if (!requireProject(query.data.projectId, reply)) return;
    const status = options.commandRouter.browserCommandStatus(
      params.data.operationId,
      query.data.projectId,
    );
    if (status === null) return sendError(reply, 404, 'COGNITION_STATUS_NOT_FOUND');
    return BrowserCognitionCommandResponseSchema.parse(status);
  });

  app.post('/api/v1/session/open-ticket', async (request, reply) => {
    const header = request.headers['x-sapilume-bootstrap'];
    const providedCredential = Array.isArray(header) ? header[0] : header;
    const ticket = options.sessionBootstrap.issueOpenTicket(providedCredential);
    if (!ticket) return sendError(reply, 401, 'WEB_BOOTSTRAP_CREDENTIAL_INVALID');
    return ControlCenterOpenTicketResponseSchema.parse({
      openUrl: openTicketUrl(canonicalAddress, ticket),
    });
  });

  app.post('/api/v1/session/bootstrap', async (request, reply) => {
    const body = request.body as unknown;
    const ticket =
      typeof body === 'object' && body !== null ? (body as { ticket?: unknown }).ticket : undefined;
    if (!options.sessionBootstrap.consumeOpenTicket(ticket)) {
      return sendError(reply, 401, 'WEB_BOOTSTRAP_TICKET_INVALID');
    }
    const issued = options.sessions.issue();
    return ControlCenterSessionBootstrapSchema.parse({
      ...sessionPayload(issued) as object,
      sessionToken: `${issued.sessionId}.${issued.secret}`,
    });
  });

  app.get('/api/v1/session', async (request, reply) => {
    const token = webSessionToken(request);
    const existing = options.sessions.verify(token);
    if (!existing) {
      return sendError(
        reply,
        401,
        token ? 'WEB_SESSION_INVALID' : 'WEB_SESSION_BOOTSTRAP_REQUIRED',
      );
    }
    return sessionPayload(existing);
  });

  app.post('/api/v1/user-control/locale', async (request, reply) => {
    const parsed = UserControlLocaleCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'LOCALE_INVALID');
    return userControlResponse(
      reply,
      () => options.userControl.chooseLocale(parsed.data.locale),
      sendError,
    );
  });

  app.post('/api/v1/user-control/onboarding/bookmark', async (request, reply) => {
    if (!UserControlEmptyCommandSchema.safeParse(request.body).success) {
      return sendError(reply, 400, 'ONBOARDING_COMMAND_INVALID');
    }
    return userControlResponse(reply, () => options.userControl.acknowledgeBookmark(), sendError);
  });

  app.post('/api/v1/user-control/onboarding/complete', async (request, reply) => {
    const parsed = UserControlLocaleCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'LOCALE_INVALID');
    return userControlResponse(
      reply,
      () => options.userControl.completeOnboarding(parsed.data.locale),
      sendError,
    );
  });

  app.post('/api/v1/user-control/onboarding/restart', async (request, reply) => {
    if (!UserControlEmptyCommandSchema.safeParse(request.body).success) {
      return sendError(reply, 400, 'ONBOARDING_COMMAND_INVALID');
    }
    return userControlResponse(reply, () => options.userControl.restartOnboarding(), sendError);
  });

  app.post('/api/v1/user-control/projects', async (request, reply) => {
    const parsed = ProjectCreateCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'PROJECT_COMMAND_INVALID');
    return projectCommandResponse(
      options,
      reply,
      () => options.userControl.createProject(parsed.data.name),
      sendError,
    );
  });

  app.post('/api/v1/user-control/projects/rename', async (request, reply) => {
    const parsed = ProjectRenameCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'PROJECT_COMMAND_INVALID');
    return projectCommandResponse(
      options,
      reply,
      () => options.userControl.renameProject(parsed.data.projectId, parsed.data.name),
      sendError,
    );
  });

  app.post('/api/v1/user-control/projects/select', async (request, reply) => {
    const parsed = ProjectSelectCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'PROJECT_COMMAND_INVALID');
    return projectCommandResponse(
      options,
      reply,
      () => options.userControl.selectProject(parsed.data.projectId),
      sendError,
    );
  });

  app.post('/api/v1/user-control/agents/preference', async (request, reply) => {
    const parsed = AgentPreferenceCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'AGENT_COMMAND_INVALID');
    try {
      options.transaction(() => {
        const updated = options.userControl.setAgentConnectionPreference(
          parsed.data.agentRegistrationId,
          parsed.data.preference,
        );
        if (updated.preference === 'disabled') {
          options.agentGateway.handlePreferenceDisabled(updated.agentRegistrationId);
        }
        options.activityLog.record(
          'AGENT_PREFERENCE_CHANGED',
          'agent_registration',
          updated.agentRegistrationId,
          `preference=${updated.preference}`,
        );
      });
    } catch (error) {
      if (error instanceof AgentRegistrationUnknown) return sendError(reply, 404, error.code);
      if (error instanceof UserControlStateCorrupt) return sendError(reply, 500, error.code);
      throw error;
    }
    return AgentsCommandResponseSchema.parse({
      agents: options.agentGateway.listAgents(),
      needsAttention: options.needsAttention.listOpen(),
      diagnostics: options.diagnosticsReadModel.summary(),
    });
  });

  app.post('/api/v1/user-control/agents/default-project', async (request, reply) => {
    const parsed = AgentDefaultProjectCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'AGENT_COMMAND_INVALID');
    try {
      options.userControl.setAgentDefaultProject(
        parsed.data.agentRegistrationId,
        parsed.data.projectId,
      );
    } catch (error) {
      if (error instanceof AgentRegistrationUnknown || error instanceof ProjectUnknown) {
        return sendError(reply, 404, error.code);
      }
      if (error instanceof UserControlStateCorrupt) return sendError(reply, 500, error.code);
      throw error;
    }
    return AgentsCommandResponseSchema.parse({
      agents: options.agentGateway.listAgents(),
      needsAttention: options.needsAttention.listOpen(),
      diagnostics: options.diagnosticsReadModel.summary(),
    });
  });

  app.post('/api/v1/user-control/agents/project-mappings', async (request, reply) => {
    const parsed = AgentProjectMappingCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'AGENT_COMMAND_INVALID');
    try {
      options.userControl.upsertAgentProjectMapping(parsed.data);
    } catch (error) {
      if (error instanceof AgentRegistrationUnknown || error instanceof ProjectUnknown) {
        return sendError(reply, 404, error.code);
      }
      if (error instanceof UserControlStateCorrupt) return sendError(reply, 500, error.code);
      throw error;
    }
    return AgentsCommandResponseSchema.parse({
      agents: options.agentGateway.listAgents(),
      needsAttention: options.needsAttention.listOpen(),
      diagnostics: options.diagnosticsReadModel.summary(),
    });
  });

  app.post('/api/v1/user-control/agents/project-mappings/remove', async (request, reply) => {
    const parsed = AgentProjectMappingRemoveCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'AGENT_COMMAND_INVALID');
    options.userControl.removeAgentProjectMapping(parsed.data.mappingId);
    return AgentsCommandResponseSchema.parse({
      agents: options.agentGateway.listAgents(),
      needsAttention: options.needsAttention.listOpen(),
      diagnostics: options.diagnosticsReadModel.summary(),
    });
  });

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
