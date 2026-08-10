import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  ConfigurationCatalogResponseSchema,
  ConfigurationChangesCommandSchema,
  ConfigurationHistoryResponseSchema,
  ConfigurationResetCommandSchema,
  LlmModelProfileActivateCommandSchema,
  LlmModelProfilePutCommandSchema,
  LlmModelProfileResponseSchema,
  LlmModelProfileSmokeCommandSchema,
} from './contracts/user-control.js';
import { AgentsCommandResponseSchema } from './contracts/system.js';
import type { SendError, VerticalRouteContext } from './route-context.js';
import { ConfigurationKeyUnknown } from '../../application/configuration-catalog.js';
import {
  ModelCredentialMissing,
  ModelCredentialUnknown,
  ModelContextCapabilityInsufficient,
  ModelProfileGenerationConflict,
  ModelProfileStateInvalid,
  ModelProfileVerificationStale,
} from '../../application/model-profiles.js';
import {
  CognitionModelCallAborted,
  CognitionModelPermanentFailure,
  CognitionModelTransientFailure,
} from '../../modules/cognition/cognition-model-port.js';
import {
  ConfigurationRevisionConflict,
  ConfigurationValueInvalid,
} from '../../application/configuration-store.js';
import {
  AgentRegistrationUnknown,
  ModelProfileEndpointInvalid,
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
  AgentRebindCommandSchema,
  ProjectCommandResponseSchema,
  ProjectCreateCommandSchema,
  ProjectRenameCommandSchema,
  ProjectSelectCommandSchema,
  UserControlCommandResponseSchema,
  UserControlEmptyCommandSchema,
  UserControlLocaleCommandSchema,
} from '../../modules/user-control/user-control-contract.js';

function userControlResponse(reply: FastifyReply, operation: () => UserControlState, sendError: SendError) {
  try { return UserControlCommandResponseSchema.parse({ userControl: operation() }); }
  catch (error) {
    if (error instanceof UserControlTransitionInvalid) return sendError(reply, 409, error.code);
    if (error instanceof UserControlStateCorrupt) return sendError(reply, 500, error.code);
    throw error;
  }
}

type UserControlRouteContext = VerticalRouteContext<
  | 'activityLog'
  | 'agentGateway'
  | 'configurationCatalog'
  | 'diagnosticsReadModel'
  | 'modelProfiles'
  | 'needsAttention'
  | 'transaction'
  | 'userControl',
  'requireWebSession'
>;

function projectCommandResponse(context: UserControlRouteContext, reply: FastifyReply, operation: () => unknown) {
  const { options, sendError } = context;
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

export function registerUserControlRoutes(context: UserControlRouteContext): void {
  const { app, options, requireWebSession, sendError } = context;
  const agentsCommandPayload = () =>
    AgentsCommandResponseSchema.parse({
      agents: options.agentGateway.listAgents(),
      needsAttention: options.needsAttention.listOpen(),
      diagnostics: options.diagnosticsReadModel.summary(),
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
      context,
      reply,
      () => options.userControl.createProject(parsed.data.name)
    );
  });

  app.post('/api/v1/user-control/projects/rename', async (request, reply) => {
    const parsed = ProjectRenameCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'PROJECT_COMMAND_INVALID');
    return projectCommandResponse(
      context,
      reply,
      () => options.userControl.renameProject(parsed.data.projectId, parsed.data.name)
    );
  });

  app.post('/api/v1/user-control/projects/select', async (request, reply) => {
    const parsed = ProjectSelectCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'PROJECT_COMMAND_INVALID');
    return projectCommandResponse(
      context,
      reply,
      () => options.userControl.selectProject(parsed.data.projectId)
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

  app.get('/api/v1/configuration/catalog', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return ConfigurationCatalogResponseSchema.parse({
      entries: options.configurationCatalog.describe(),
    });
  });

  app.get('/api/v1/configuration/effective', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return ConfigurationCatalogResponseSchema.parse({
      entries: options.configurationCatalog.describe(),
    });
  });

  app.get('/api/v1/configuration/history', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    const parsed = z.object({ key: z.string().min(1) }).strict().safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'CONFIGURATION_KEY_UNKNOWN');
    try {
      return ConfigurationHistoryResponseSchema.parse({
        revisions: options.configurationCatalog.history(parsed.data.key),
      });
    } catch (error) {
      if (error instanceof ConfigurationKeyUnknown) return sendError(reply, 404, error.code);
      throw error;
    }
  });

  app.post('/api/v1/configuration/changes', async (request, reply) => {
    const parsed = ConfigurationChangesCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'CONFIGURATION_COMMAND_INVALID');
    try {
      const entries = options.configurationCatalog.change({ changes: parsed.data.changes });
      options.activityLog.record(
        'CONFIGURATION_CHANGED',
        'configuration',
        parsed.data.changes.map((change) => change.key).join(','),
        `${parsed.data.changes.length} key(s) saved`,
      );
      return ConfigurationCatalogResponseSchema.parse({ entries });
    } catch (error) {
      if (error instanceof ConfigurationKeyUnknown) return sendError(reply, 404, error.code);
      if (error instanceof ConfigurationValueInvalid) return sendError(reply, 400, error.code);
      if (error instanceof ConfigurationRevisionConflict) {
        return sendError(reply, 409, error.code, { key: error.key });
      }
      throw error;
    }
  });

  app.post('/api/v1/configuration/reset', async (request, reply) => {
    const parsed = ConfigurationResetCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'CONFIGURATION_COMMAND_INVALID');
    try {
      const entries = options.configurationCatalog.reset(parsed.data);
      options.activityLog.record(
        'CONFIGURATION_RESET',
        'configuration',
        parsed.data.key,
        'restored default',
      );
      return ConfigurationCatalogResponseSchema.parse({ entries });
    } catch (error) {
      if (error instanceof ConfigurationKeyUnknown) return sendError(reply, 404, error.code);
      if (error instanceof ConfigurationRevisionConflict) {
        return sendError(reply, 409, error.code, { key: error.key });
      }
      throw error;
    }
  });

  app.get('/api/v1/model-profiles/llm', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return LlmModelProfileResponseSchema.parse({ profile: options.modelProfiles.currentLlmProfile() });
  });

  app.put('/api/v1/model-profiles/llm', async (request, reply) => {
    const parsed = LlmModelProfilePutCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'MODEL_PROFILE_COMMAND_INVALID');
    try {
      const profile = await options.modelProfiles.saveLlmProfile(parsed.data);
      options.activityLog.record(
        'MODEL_PROFILE_SAVED',
        'model_profile',
        profile.profileId,
        `LLM candidate saved (${profile.processingLocation}, generation ${profile.generation})`,
      );
      return LlmModelProfileResponseSchema.parse({ profile });
    } catch (error) {
      if (error instanceof ModelProfileEndpointInvalid) return sendError(reply, 400, error.code);
      if (error instanceof ModelProfileUnknown || error instanceof ModelCredentialUnknown) {
        return sendError(reply, 404, error.code);
      }
      throw error;
    }
  });

  app.post('/api/v1/model-profiles/llm/smoke', async (request, reply) => {
    const parsed = LlmModelProfileSmokeCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'MODEL_PROFILE_COMMAND_INVALID');
    try {
      const profile = await options.modelProfiles.smokeLlmProfile(parsed.data);
      options.activityLog.record(
        'MODEL_PROFILE_VERIFIED',
        'model_profile',
        profile.profileId,
        `LLM smoke passed (${profile.processingLocation}, generation ${profile.generation})`,
      );
      return LlmModelProfileResponseSchema.parse({ profile });
    } catch (error) {
      if (error instanceof ModelProfileUnknown || error instanceof ModelCredentialUnknown) {
        return sendError(reply, 404, error.code);
      }
      if (error instanceof ModelProfileGenerationConflict) return sendError(reply, 409, error.code);
      if (error instanceof ModelProfileStateInvalid || error instanceof ModelCredentialMissing) {
        return sendError(reply, 409, error.code);
      }
      if (
        error instanceof CognitionModelTransientFailure ||
        error instanceof CognitionModelPermanentFailure
      ) {
        options.activityLog.record(
          'MODEL_PROFILE_SMOKE_FAILED',
          'model_profile',
          parsed.data.profileId,
          `LLM smoke failed (${error.code})`,
        );
        return sendError(reply, 502, error.code);
      }
      if (error instanceof CognitionModelCallAborted) return sendError(reply, 409, error.code);
      throw error;
    }
  });

  app.post('/api/v1/model-profiles/llm/activate', async (request, reply) => {
    const parsed = LlmModelProfileActivateCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'MODEL_PROFILE_COMMAND_INVALID');
    try {
      const profile = await options.modelProfiles.activateLlmProfile(parsed.data);
      options.activityLog.record(
        'MODEL_PROFILE_ACTIVATED',
        'model_profile',
        profile.profileId,
        `LLM profile activated (${profile.processingLocation}, generation ${profile.generation})`,
      );
      return LlmModelProfileResponseSchema.parse({ profile });
    } catch (error) {
      if (error instanceof ModelProfileUnknown) return sendError(reply, 404, error.code);
      if (
        error instanceof ModelProfileGenerationConflict ||
        error instanceof ModelProfileVerificationStale ||
        error instanceof ModelContextCapabilityInsufficient
      ) {
        return sendError(reply, 409, error.code);
      }
      throw error;
    }
  });

  app.post('/api/v1/agents/reprobe', async (request, reply) => {
    if (!UserControlEmptyCommandSchema.safeParse(request.body).success) {
      return sendError(reply, 400, 'AGENT_COMMAND_INVALID');
    }
    await options.agentGateway.syncCatalog({
      initialDeploymentSync: false,
      onCommit: () => {
        options.needsAttention.resolveFor('AGENT_REPROBE_FAILED', 'codex');
        options.activityLog.record('AGENT_REPROBED', 'connector', 'codex', 'catalog re-synced');
      },
    });
    return agentsCommandPayload();
  });

  app.post('/api/v1/user-control/agents/rebind', async (request, reply) => {
    const parsed = AgentRebindCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'AGENT_COMMAND_INVALID');
    if (options.userControl.getAgentConnection(parsed.data.agentRegistrationId) === null) {
      return sendError(reply, 404, 'AGENT_REGISTRATION_UNKNOWN');
    }
    await options.agentGateway.rebindAgent(parsed.data.agentRegistrationId, () => {
      options.activityLog.record(
        'AGENT_REBOUND',
        'agent_registration',
        parsed.data.agentRegistrationId,
        'binding revoked by user',
      );
    });
    return agentsCommandPayload();
  });

}
