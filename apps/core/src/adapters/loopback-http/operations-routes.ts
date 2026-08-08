import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ControlCenterServerOptions } from './server-dependencies.js';
import {
  AgentsCommandResponseSchema,
  BackupCreateCommandSchema,
  BackupCreateResponseSchema,
  BackupRestoreCommandSchema,
  BackupRestoreReceiptCommandSchema,
  BackupRestoreReceiptResponseSchema,
  BackupRestoreResponseSchema,
  ConfigurationCatalogResponseSchema,
  ConfigurationChangesCommandSchema,
  ConfigurationHistoryResponseSchema,
  ConfigurationResetCommandSchema,
  LlmModelProfileActivateCommandSchema,
  LlmModelProfilePutCommandSchema,
  LlmModelProfileResponseSchema,
  LlmModelProfileSmokeCommandSchema,
} from './control-center-contract.js';
import {
  BackupArchiveIncompatible,
  BackupArchiveInvalid,
  BackupKeyInvalid,
  BackupKeyMissing,
} from '../../composition/backup-archive.js';
import {
  BackupOperationInProgress,
  BackupPathInvalid,
  RestoreMayReintroduceOldData,
  RestoreSwitchFailed,
} from '../../composition/backup-restore.js';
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
} from '../../modules/source-evidence/source-evidence-contract.js';
import { ConfigurationValueInvalid } from '../../modules/source-evidence/source-evidence.js';
import {
  ModelProfileEndpointInvalid,
  ModelProfileUnknown,
} from '../../modules/user-control/user-control.js';
import {
  AgentRebindCommandSchema,
  UserControlEmptyCommandSchema,
} from '../../modules/user-control/user-control-contract.js';

type OperationsOptions = Pick<
  ControlCenterServerOptions,
  | 'activityLog'
  | 'agentGateway'
  | 'backupRestore'
  | 'configurationCatalog'
  | 'diagnosticsReadModel'
  | 'modelProfiles'
  | 'needsAttention'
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

interface OperationsRouteContext {
  app: FastifyInstance;
  options: OperationsOptions;
  requireWebSession(request: FastifyRequest, reply: FastifyReply): boolean;
  webSessionToken(request: FastifyRequest): string | undefined;
  runRestoreExclusive<T>(requestId: string, operation: () => Promise<T>): Promise<T>;
  createRestoreReceipt(): string;
  registerRestoreReceipt(sessionId: string, receipt: string): void;
  consumeRestoreReceipt(sessionId: string, receipt: string): boolean;
  sendError: SendError;
}

function backupErrorResponse(
  reply: FastifyReply,
  error: unknown,
  sendError: SendError,
): FastifyReply | undefined {
  if (error instanceof BackupPathInvalid || error instanceof BackupArchiveInvalid) {
    return sendError(reply, 400, error.code);
  }
  if (error instanceof BackupKeyMissing || error instanceof BackupKeyInvalid) {
    return sendError(reply, 409, error.code);
  }
  if (error instanceof BackupArchiveIncompatible) return sendError(reply, 409, error.code);
  if (error instanceof RestoreMayReintroduceOldData) {
    return sendError(reply, 409, error.code, { backup: error.backup });
  }
  if (error instanceof RestoreSwitchFailed) return sendError(reply, 500, error.code);
  if (error instanceof BackupOperationInProgress) return sendError(reply, 409, error.code);
  return undefined;
}

/** Registers settings, agent maintenance and backup/restore control routes. */
export function registerOperationsRoutes(context: OperationsRouteContext): void {
  const {
    app,
    options,
    requireWebSession,
    webSessionToken,
    runRestoreExclusive,
    createRestoreReceipt,
    registerRestoreReceipt,
    consumeRestoreReceipt,
    sendError,
  } = context;
  const agentsCommandPayload = () => AgentsCommandResponseSchema.parse({
    agents: options.agentGateway.listAgents(),
    needsAttention: options.needsAttention.listOpen(),
    diagnostics: options.diagnosticsReadModel.summary(),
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

  app.post('/api/v1/needs-attention/dismiss', async (request, reply) => {
    const parsed = z.object({ issueId: z.string().min(1) }).strict().safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'NEEDS_ATTENTION_COMMAND_INVALID');
    const dismissed = options.transaction(() => {
      if (!options.needsAttention.dismiss(parsed.data.issueId)) return false;
      options.activityLog.record(
        'NEEDS_ATTENTION_DISMISSED',
        'issue',
        parsed.data.issueId,
        'dismissed',
      );
      return true;
    });
    if (!dismissed) return sendError(reply, 404, 'NEEDS_ATTENTION_NOT_FOUND');
    return { ok: true };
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

  app.post('/api/v1/backup/create', async (request, reply) => {
    const parsed = BackupCreateCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'BACKUP_COMMAND_INVALID');
    try {
      const result = await options.backupRestore.create(parsed.data);
      return BackupCreateResponseSchema.parse(result);
    } catch (error) {
      const mapped = backupErrorResponse(reply, error, sendError);
      if (mapped !== undefined) return mapped;
      throw error;
    }
  });

  app.post('/api/v1/backup/restore', async (request, reply) => {
    const parsed = BackupRestoreCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'BACKUP_COMMAND_INVALID');
    const requestingSession = options.sessions.verify(webSessionToken(request));
    if (requestingSession === null) return sendError(reply, 401, 'WEB_SESSION_INVALID');
    try {
      const result = await options.backupRestore.restore(parsed.data, (operation) =>
        runRestoreExclusive(request.id, operation),
      );
      const receipt = createRestoreReceipt();
      const response = BackupRestoreResponseSchema.parse({ ...result, receipt });
      registerRestoreReceipt(requestingSession.sessionId, receipt);
      return response;
    } catch (error) {
      const mapped = backupErrorResponse(reply, error, sendError);
      if (mapped !== undefined) return mapped;
      throw error;
    }
  });

  app.post('/api/v1/backup/restore/receipt', async (request, reply) => {
    const parsed = BackupRestoreReceiptCommandSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'BACKUP_RESTORE_RECEIPT_INVALID');
    const requestingSession = options.sessions.verify(webSessionToken(request));
    if (requestingSession === null) return sendError(reply, 401, 'WEB_SESSION_INVALID');
    return BackupRestoreReceiptResponseSchema.parse({
      verified: consumeRestoreReceipt(requestingSession.sessionId, parsed.data.receipt),
    });
  });
}
