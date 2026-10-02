import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import { ConfigurationKeyUnknown } from '../../application/configuration-catalog.js';
import {
  CONFIGURATION_HISTORY_PAGE_DEFAULT,
  CONFIGURATION_HISTORY_PAGE_MAX,
  ConfigurationHistoryCursorInvalid,
  ConfigurationRevisionConflict,
  ConfigurationValueInvalid,
} from '../../application/configuration-store.js';
import {
  ModelContextCapabilityInsufficient,
  ModelCredentialMissing,
  ModelCredentialUnknown,
  ModelProfileGenerationConflict,
  type ModelProfileService,
  ModelProfileStateInvalid,
  ModelProfileVerificationStale,
} from '../../application/model-profiles.js';
import { CognitionModelCallAborted, CognitionModelPermanentFailure, CognitionModelTransientFailure } from '../../modules/cognition/cognition-model-port.js';
import { VectorGenerationStale, VectorGenerationUnavailable, VectorRebuildInProgress } from '../../modules/context/cognition-vector-generation.js';
import {
  AgentRegistrationUnknown,
  ModelProfileBackupLimitReached,
  ModelProfileProtected,
  ModelProfileEndpointInvalid,
  ModelProfileUnknown,
  ModelProfileUpdateConflict,
  type UserControlState,
  UserControlStateCorrupt,
  UserControlTransitionInvalid,
} from '../../modules/user-control/user-control.js';
import {
  AgentPreferenceCommandSchema,
  AgentRebindCommandSchema,
  type ModelRole,
  UserControlCommandResponseSchema,
  UserControlEmptyCommandSchema,
  UserControlLocaleCommandSchema,
} from '../../modules/user-control/user-control-contract.js';
import { recordActivityAfterCommit, recordActivityWithAttention } from '../../support/activity-log-support.js';
import { AgentsCommandResponseSchema } from './contracts/system.js';
import {
  ConfigurationCatalogResponseSchema,
  ConfigurationChangesCommandSchema,
  ConfigurationHistoryResponseSchema,
  ConfigurationResetCommandSchema,
  EmbeddingModelProfilePutCommandSchema,
  ModelProfileActivateCommandSchema,
  ModelProfilePutCommandSchema,
  ModelProfileResponseSchema,
  ModelRoleProfilesResponseSchema,
  ModelProfileSmokeCommandSchema,
  ModelProfilesOverviewResponseSchema,
  RerankerModelProfilePutCommandSchema,
  VectorIndexStatusResponseSchema,
} from './contracts/user-control.js';
import type { SendError, VerticalRouteContext } from './route-context.js';

function userControlResponse(reply: FastifyReply, operation: () => UserControlState, sendError: SendError) {
  try {
    return UserControlCommandResponseSchema.parse({ userControl: operation() });
  } catch (error) {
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
  | 'synchronizeAgentCatalog'
  | 'transaction'
  | 'userControl',
  'requireWebSession'
>;

type ModelProfileSaveInput = Parameters<ModelProfileService['saveModelProfile']>[0];

interface ModelProfileRouteDescriptor {
  readonly segment: 'llm' | 'embedding' | 'reranker';
  readonly role: ModelRole;
  parseSave(body: unknown): ModelProfileSaveInput | null;
}

const MODEL_PROFILE_ROUTES: readonly ModelProfileRouteDescriptor[] = [
  {
    segment: 'llm',
    role: 'LLM',
    parseSave: (body) => {
      const parsed = ModelProfilePutCommandSchema.safeParse(body);
      if (!parsed.success) return null;
      const { inputBudgetTokens, outputBudgetTokens, timeoutMs, structuredOutput, ...profile } = parsed.data;
      return {
        ...profile,
        role: 'LLM',
        limits: { kind: 'LLM', inputBudgetTokens, outputBudgetTokens, timeoutMs, ...(structuredOutput === undefined ? {} : { structuredOutput }) },
      };
    },
  },
  {
    segment: 'embedding',
    role: 'EMBEDDING',
    parseSave: (body) => {
      const parsed = EmbeddingModelProfilePutCommandSchema.safeParse(body);
      if (!parsed.success) return null;
      const { dimension, timeoutMs, ...profile } = parsed.data;
      return { ...profile, role: 'EMBEDDING', limits: { kind: 'EMBEDDING', dimension, timeoutMs } };
    },
  },
  {
    segment: 'reranker',
    role: 'RERANKER',
    parseSave: (body) => {
      const parsed = RerankerModelProfilePutCommandSchema.safeParse(body);
      if (!parsed.success) return null;
      const { candidateLimit, timeoutMs, ...profile } = parsed.data;
      return { ...profile, role: 'RERANKER', limits: { kind: 'RERANKER', candidateLimit, timeoutMs } };
    },
  },
];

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
    return userControlResponse(reply, () => options.userControl.chooseLocale(parsed.data.locale), sendError);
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
    let completed: UserControlState;
    try {
      completed = options.userControl.completeOnboarding(parsed.data.locale);
    } catch (error) {
      if (error instanceof UserControlTransitionInvalid) return sendError(reply, 409, error.code);
      if (error instanceof UserControlStateCorrupt) return sendError(reply, 500, error.code);
      throw error;
    }
    await options.synchronizeAgentCatalog();
    return UserControlCommandResponseSchema.parse({ userControl: completed });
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
        const updated = options.userControl.setAgentConnectionPreference(parsed.data.agentRegistrationId, parsed.data.preference);
        if (updated.preference === 'disabled') {
          options.agentGateway.handlePreferenceDisabled(updated.agentRegistrationId);
        }
        options.activityLog.record('AGENT_PREFERENCE_CHANGED', 'agent_registration', updated.agentRegistrationId, `preference=${updated.preference}`);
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
    const parsed = z
      .object({
        key: z.string().min(1),
        cursor: z.string().min(1).max(4_096).optional(),
        limit: z.coerce.number().int().min(1).max(CONFIGURATION_HISTORY_PAGE_MAX).default(CONFIGURATION_HISTORY_PAGE_DEFAULT),
      })
      .strict()
      .safeParse(request.query);
    if (!parsed.success) return sendError(reply, 400, 'CONFIGURATION_KEY_UNKNOWN');
    try {
      return ConfigurationHistoryResponseSchema.parse(
        options.configurationCatalog.history(parsed.data.key, {
          cursor: parsed.data.cursor ?? null,
          limit: parsed.data.limit,
        }),
      );
    } catch (error) {
      if (error instanceof ConfigurationKeyUnknown) return sendError(reply, 404, error.code);
      if (error instanceof ConfigurationHistoryCursorInvalid) return sendError(reply, 400, error.code);
      throw error;
    }
  });

  app.post('/api/v1/configuration/changes', async (request, reply) => {
    const parsed = ConfigurationChangesCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'CONFIGURATION_COMMAND_INVALID');
    try {
      const entries = options.configurationCatalog.change({ changes: parsed.data.changes });
      await recordActivityAfterCommit(
        options,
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
      await recordActivityAfterCommit(options, 'CONFIGURATION_RESET', 'configuration', parsed.data.key, 'restored default');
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
        llm: options.modelProfiles.modelRoleProfiles('LLM'),
        embedding: options.modelProfiles.modelRoleProfiles('EMBEDDING'),
        reranker: options.modelProfiles.modelRoleProfiles('RERANKER'),
      },
    });
  });

  for (const descriptor of MODEL_PROFILE_ROUTES) {
    const basePath = `/api/v1/model-profiles/${descriptor.segment}`;
    app.get(basePath, async (request, reply) => {
      if (!requireWebSession(request, reply)) return;
      return ModelRoleProfilesResponseSchema.parse({ profiles: options.modelProfiles.modelRoleProfiles(descriptor.role) });
    });

    app.get(`${basePath}/profiles/:profileId`, async (request, reply) => {
      if (!requireWebSession(request, reply)) return;
      const parsed = z.object({ profileId: z.string().min(1) }).safeParse(request.params);
      if (!parsed.success) return sendError(reply, 400, 'MODEL_PROFILE_COMMAND_INVALID');
      try {
        return ModelProfileResponseSchema.parse({ profile: options.modelProfiles.modelProfileById(descriptor.role, parsed.data.profileId) });
      } catch (error) {
        if (error instanceof ModelProfileUnknown) return sendError(reply, 404, error.code);
        throw error;
      }
    });

    app.delete(`${basePath}/profiles/:profileId`, async (request, reply) => {
      const params = z.object({ profileId: z.string().min(1) }).safeParse(request.params);
      const body = z
        .object({ expectedGeneration: z.number().int().min(1) })
        .strict()
        .safeParse(request.body);
      if (!params.success || !body.success) return sendError(reply, 400, 'MODEL_PROFILE_COMMAND_INVALID');
      try {
        await options.modelProfiles.removeBackup({
          role: descriptor.role,
          profileId: params.data.profileId,
          expectedGeneration: body.data.expectedGeneration,
        });
        return { removed: true };
      } catch (error) {
        if (error instanceof ModelProfileUnknown) return sendError(reply, 404, error.code);
        if (error instanceof ModelProfileGenerationConflict || error instanceof ModelProfileStateInvalid || error instanceof ModelProfileProtected) {
          return sendError(reply, 409, error.code);
        }
        throw error;
      }
    });

    app.put(basePath, async (request, reply) => {
      const input = descriptor.parseSave(request.body);
      if (input === null) return sendError(reply, 400, 'MODEL_PROFILE_COMMAND_INVALID');
      try {
        const profile = await options.modelProfiles.saveModelProfile(input);
        await recordActivityAfterCommit(
          options,
          'MODEL_PROFILE_SAVED',
          'model_profile',
          profile.profileId,
          `${descriptor.role} candidate saved (generation ${profile.generation})`,
        );
        return ModelProfileResponseSchema.parse({ profile });
      } catch (error) {
        if (error instanceof ModelProfileEndpointInvalid) return sendError(reply, 400, error.code);
        if (error instanceof ModelProfileBackupLimitReached) return sendError(reply, 409, error.code);
        if (error instanceof ModelProfileUnknown || error instanceof ModelCredentialUnknown) {
          return sendError(reply, 404, error.code);
        }
        if (error instanceof ModelProfileGenerationConflict) return sendError(reply, 409, error.code);
        throw error;
      }
    });

    if (descriptor.role === 'LLM')
      for (const preview of [
        { path: 'problem-analysis-preview', purpose: 'PROBLEM_ANALYSIS' },
        { path: 'capability-build-preview', purpose: 'CAPABILITY_BUILD' },
        { path: 'task-query-preview', purpose: 'TASK_QUERY_INTERPRETATION' },
        { path: 'review-question-preview', purpose: 'REVIEW_QUESTION' },
      ] as const)
        app.post(`${basePath}/${preview.path}`, async (request, reply) => {
          const parsed = ModelProfileSmokeCommandSchema.safeParse(request.body);
          if (!parsed.success || parsed.data.expectedGeneration === undefined) return sendError(reply, 400, 'MODEL_PROFILE_COMMAND_INVALID');
          try {
            return await options.modelProfiles.previewModelPurpose({
              ...parsed.data,
              purpose: preview.purpose,
              expectedGeneration: parsed.data.expectedGeneration!,
            });
          } catch (error) {
            if (error instanceof ModelProfileUnknown) return sendError(reply, 404, error.code);
            if (error instanceof ModelProfileGenerationConflict) return sendError(reply, 409, error.code);
            if (error instanceof ModelProfileStateInvalid || error instanceof ModelCredentialMissing) return sendError(reply, 422, error.code);
            if (
              error instanceof CognitionModelPermanentFailure ||
              error instanceof CognitionModelTransientFailure ||
              error instanceof CognitionModelCallAborted
            )
              return sendError(reply, 422, error.code);
            throw error;
          }
        });

    app.post(`${basePath}/smoke`, async (request, reply) => {
      const parsed = ModelProfileSmokeCommandSchema.safeParse(request.body);
      if (!parsed.success) return sendError(reply, 400, 'MODEL_PROFILE_COMMAND_INVALID');
      try {
        const profile = await options.modelProfiles.smokeModelProfile({
          ...parsed.data,
          role: descriptor.role,
        });
        await recordActivityAfterCommit(
          options,
          'MODEL_PROFILE_VERIFIED',
          'model_profile',
          profile.profileId,
          `${descriptor.role} smoke passed (generation ${profile.generation})`,
        );
        return ModelProfileResponseSchema.parse({ profile });
      } catch (error) {
        if (error instanceof ModelProfileUnknown || error instanceof ModelCredentialUnknown) {
          return sendError(reply, 404, error.code);
        }
        if (
          error instanceof ModelProfileGenerationConflict ||
          error instanceof ModelProfileStateInvalid ||
          error instanceof ModelCredentialMissing ||
          error instanceof CognitionModelCallAborted
        )
          return sendError(reply, 409, error.code);
        if (error instanceof CognitionModelTransientFailure || error instanceof CognitionModelPermanentFailure) {
          await recordActivityAfterCommit(
            options,
            'MODEL_PROFILE_SMOKE_FAILED',
            'model_profile',
            parsed.data.profileId,
            `${descriptor.role} smoke failed (${error.code})`,
          );
          return sendError(reply, 502, error.code);
        }
        throw error;
      }
    });

    app.post(`${basePath}/activate`, async (request, reply) => {
      const parsed = ModelProfileActivateCommandSchema.safeParse(request.body);
      if (!parsed.success) return sendError(reply, 400, 'MODEL_PROFILE_COMMAND_INVALID');
      try {
        const profile = await options.modelProfiles.activateModelProfile({
          ...parsed.data,
          role: descriptor.role,
        });
        await recordActivityAfterCommit(
          options,
          'MODEL_PROFILE_ACTIVATED',
          'model_profile',
          profile.profileId,
          `${descriptor.role} profile activated (generation ${profile.generation})`,
        );
        return ModelProfileResponseSchema.parse({ profile });
      } catch (error) {
        if (error instanceof ModelProfileUnknown) return sendError(reply, 404, error.code);
        if (
          error instanceof ModelProfileGenerationConflict ||
          error instanceof ModelProfileVerificationStale ||
          error instanceof ModelProfileStateInvalid ||
          error instanceof ModelContextCapabilityInsufficient
        )
          return sendError(reply, 409, error.code);
        throw error;
      }
    });
  }

  app.post('/api/v1/model-profiles/llm/reverify-approved', async (request, reply) => {
    const parsed = z
      .object({ profileId: z.string().min(1), expectedGeneration: z.number().int().positive() })
      .strict()
      .safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'MODEL_PROFILE_COMMAND_INVALID');
    try {
      const profile = await options.modelProfiles.reverifyApprovedModelProfile(parsed.data);
      return ModelProfileResponseSchema.parse({ profile });
    } catch (error) {
      if (error instanceof ModelProfileUpdateConflict) return sendError(reply, 409, 'MODEL_PROFILE_GENERATION_CONFLICT');
      if (error instanceof ModelProfileGenerationConflict || error instanceof ModelProfileStateInvalid || error instanceof ModelCredentialMissing)
        return sendError(reply, 409, error.code);
      if (error instanceof CognitionModelTransientFailure || error instanceof CognitionModelPermanentFailure) return sendError(reply, 502, error.code);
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
      await recordActivityAfterCommit(
        options,
        'VECTOR_REBUILD_REQUESTED',
        'cognition_vector_generation',
        'active',
        'Embedding vector generation rebuild requested',
      );
      return VectorIndexStatusResponseSchema.parse(options.cognitionVectorGeneration.status());
    } catch (error) {
      if (error instanceof VectorGenerationUnavailable || error instanceof VectorGenerationStale || error instanceof VectorRebuildInProgress)
        return sendError(reply, 409, error.code);
      throw error;
    }
  });

  app.post('/api/v1/agents/reprobe', async (request, reply) => {
    if (!UserControlEmptyCommandSchema.safeParse(request.body).success) {
      return sendError(reply, 400, 'AGENT_COMMAND_INVALID');
    }
    await options.agentGateway.syncCatalog({
      initialDeploymentSync: false,
      onCommit: (agentTypes) => {
        for (const agentType of agentTypes) {
          options.needsAttention.resolveFor('AGENT_REPROBE_FAILED', agentType);
          recordActivityWithAttention(options, 'AGENT_REPROBED', 'agent', agentType, 'catalog re-synced');
        }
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
      recordActivityWithAttention(options, 'AGENT_REBOUND', 'agent_registration', parsed.data.agentRegistrationId, 'binding revoked by user');
    });
    return agentsCommandPayload();
  });
}
