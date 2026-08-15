import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  ConfigurationCatalogResponseSchema,
  ConfigurationChangesCommandSchema,
  ConfigurationHistoryResponseSchema,
  ConfigurationResetCommandSchema,
  EmbeddingModelProfilePutCommandSchema,
  ModelProfileActivateCommandSchema,
  ModelProfilePutCommandSchema,
  ModelProfileResponseSchema,
  ModelProfilesOverviewResponseSchema,
  ModelProfileSmokeCommandSchema,
  VectorIndexStatusResponseSchema,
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
  UserControlStateCorrupt,
  UserControlTransitionInvalid,
  type UserControlState,
} from '../../modules/user-control/user-control.js';
import {
  AgentPreferenceCommandSchema,
  AgentRebindCommandSchema,
  UserControlCommandResponseSchema,
  UserControlEmptyCommandSchema,
  UserControlLocaleCommandSchema,
} from '../../modules/user-control/user-control-contract.js';
import {
  VectorGenerationStale,
  VectorGenerationUnavailable,
  VectorRebuildInProgress,
} from '../../modules/context/cognition-vector-generation.js';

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
  | 'cognitionVectorGeneration'
  | 'diagnosticsReadModel'
  | 'modelProfiles'
  | 'needsAttention'
  | 'transaction'
  | 'userControl',
  'requireWebSession'
>;

export function registerUserControlRoutes(context: UserControlRouteContext): void {
  const { app, options, requireWebSession, sendError } = context;
  const agentsCommandPayload = () =>
    AgentsCommandResponseSchema.parse({
      agents: options.agentGateway.listAgents(),
      needsAttention: options.needsAttention.pageOpen(),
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
      needsAttention: options.needsAttention.pageOpen(),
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

  app.get('/api/v1/model-profiles', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return ModelProfilesOverviewResponseSchema.parse({
      profiles: {
        llm: options.modelProfiles.currentModelProfile('LLM'),
        embedding: options.modelProfiles.currentModelProfile('EMBEDDING'),
        reranker: options.modelProfiles.currentModelProfile('RERANKER'),
      },
    });
  });

  app.get('/api/v1/model-profiles/llm', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return ModelProfileResponseSchema.parse({ profile: options.modelProfiles.currentModelProfile('LLM') });
  });

  app.put('/api/v1/model-profiles/llm', async (request, reply) => {
    const parsed = ModelProfilePutCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'MODEL_PROFILE_COMMAND_INVALID');
    try {
      const { inputBudgetTokens, outputBudgetTokens, timeoutMs, ...profileInput } = parsed.data;
      const profile = await options.modelProfiles.saveModelProfile({
        ...profileInput,
        role: 'LLM',
        limits: { kind: 'LLM', inputBudgetTokens, outputBudgetTokens, timeoutMs },
      });
      options.activityLog.record(
        'MODEL_PROFILE_SAVED',
        'model_profile',
        profile.profileId,
        `LLM candidate saved (generation ${profile.generation})`,
      );
      return ModelProfileResponseSchema.parse({ profile });
    } catch (error) {
      if (error instanceof ModelProfileEndpointInvalid) return sendError(reply, 400, error.code);
      if (error instanceof ModelProfileUnknown || error instanceof ModelCredentialUnknown) {
        return sendError(reply, 404, error.code);
      }
      if (error instanceof ModelProfileGenerationConflict) return sendError(reply, 409, error.code);
      throw error;
    }
  });

  app.post('/api/v1/model-profiles/llm/smoke', async (request, reply) => {
    const parsed = ModelProfileSmokeCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'MODEL_PROFILE_COMMAND_INVALID');
    try {
      const profile = await options.modelProfiles.smokeModelProfile(parsed.data);
      options.activityLog.record(
        'MODEL_PROFILE_VERIFIED',
        'model_profile',
        profile.profileId,
        `LLM smoke passed (generation ${profile.generation})`,
      );
      return ModelProfileResponseSchema.parse({ profile });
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
    const parsed = ModelProfileActivateCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'MODEL_PROFILE_COMMAND_INVALID');
    try {
      const profile = await options.modelProfiles.activateModelProfile(parsed.data);
      options.activityLog.record(
        'MODEL_PROFILE_ACTIVATED',
        'model_profile',
        profile.profileId,
        `LLM profile activated (generation ${profile.generation})`,
      );
      return ModelProfileResponseSchema.parse({ profile });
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

  app.get('/api/v1/model-profiles/embedding', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return ModelProfileResponseSchema.parse({
      profile: options.modelProfiles.currentModelProfile('EMBEDDING'),
    });
  });

  app.put('/api/v1/model-profiles/embedding', async (request, reply) => {
    const parsed = EmbeddingModelProfilePutCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'MODEL_PROFILE_COMMAND_INVALID');
    try {
      const { dimension, timeoutMs, ...profileInput } = parsed.data;
      const profile = await options.modelProfiles.saveModelProfile({
        ...profileInput,
        role: 'EMBEDDING',
        limits: { kind: 'EMBEDDING', dimension, timeoutMs },
      });
      options.activityLog.record(
        'MODEL_PROFILE_SAVED',
        'model_profile',
        profile.profileId,
        `EMBEDDING candidate saved (generation ${profile.generation})`,
      );
      return ModelProfileResponseSchema.parse({ profile });
    } catch (error) {
      if (error instanceof ModelProfileEndpointInvalid) return sendError(reply, 400, error.code);
      if (error instanceof ModelProfileUnknown || error instanceof ModelCredentialUnknown) {
        return sendError(reply, 404, error.code);
      }
      if (error instanceof ModelProfileGenerationConflict) return sendError(reply, 409, error.code);
      throw error;
    }
  });

  app.post('/api/v1/model-profiles/embedding/smoke', async (request, reply) => {
    const parsed = ModelProfileSmokeCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'MODEL_PROFILE_COMMAND_INVALID');
    try {
      const profile = await options.modelProfiles.smokeModelProfile(parsed.data);
      options.activityLog.record(
        'MODEL_PROFILE_VERIFIED',
        'model_profile',
        profile.profileId,
        `EMBEDDING smoke passed (generation ${profile.generation})`,
      );
      return ModelProfileResponseSchema.parse({ profile });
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
          `EMBEDDING smoke failed (${error.code})`,
        );
        return sendError(reply, 502, error.code);
      }
      if (error instanceof CognitionModelCallAborted) return sendError(reply, 409, error.code);
      throw error;
    }
  });

  app.post('/api/v1/model-profiles/embedding/activate', async (request, reply) => {
    const parsed = ModelProfileActivateCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'MODEL_PROFILE_COMMAND_INVALID');
    try {
      const profile = await options.modelProfiles.activateModelProfile(parsed.data);
      options.activityLog.record(
        'MODEL_PROFILE_ACTIVATED',
        'model_profile',
        profile.profileId,
        `EMBEDDING profile activated (generation ${profile.generation})`,
      );
      return ModelProfileResponseSchema.parse({ profile });
    } catch (error) {
      if (error instanceof ModelProfileUnknown) return sendError(reply, 404, error.code);
      if (
        error instanceof ModelProfileGenerationConflict ||
        error instanceof ModelProfileVerificationStale
      ) return sendError(reply, 409, error.code);
      throw error;
    }
  });

  app.get('/api/v1/vector-index', async (request, reply) => {
    if (!requireWebSession(request, reply)) return;
    return VectorIndexStatusResponseSchema.parse(options.cognitionVectorGeneration.status());
  });

  app.post('/api/v1/vector-index/rebuild', async (request, reply) => {
    if (!UserControlEmptyCommandSchema.safeParse(request.body).success) {
      return sendError(reply, 400, 'VECTOR_REBUILD_COMMAND_INVALID');
    }
    try {
      options.cognitionVectorGeneration.requestRebuild();
      options.activityLog.record(
        'VECTOR_REBUILD_REQUESTED',
        'cognition_vector_generation',
        'active',
        'Embedding vector generation rebuild requested',
      );
      return VectorIndexStatusResponseSchema.parse(options.cognitionVectorGeneration.status());
    } catch (error) {
      if (
        error instanceof VectorGenerationUnavailable ||
        error instanceof VectorGenerationStale ||
        error instanceof VectorRebuildInProgress
      ) return sendError(reply, 409, error.code);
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
