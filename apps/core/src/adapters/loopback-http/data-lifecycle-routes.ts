import { z } from 'zod';
import { ModelProfileGenerationConflict, ModelProfileStateInvalid, modelPurposesForProfileRole } from '../../application/model-profiles.js';
import { DataUseGrantUnknown } from '../../modules/data-lifecycle/data-lifecycle.js';
import { DATA_USE_DIMENSION_ANY } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import { AgentRegistrationUnknown, ModelProfileUnknown } from '../../modules/user-control/user-control.js';
import { modelDestinationFingerprint } from '../../support/model-destination-fingerprint.js';
import { dataUseGrantView, dataUseOverviews } from './browser-view-mappers.js';
import {
  DataUseGrantCommandSchema,
  DataUseGrantHistoryResponseSchema,
  DataUseRevokeCommandSchema,
  DataUsesCommandResponseSchema,
} from './contracts/data-lifecycle.js';
import type { VerticalRouteContext } from './route-context.js';

type DataLifecycleRouteContext = VerticalRouteContext<'activityLog' | 'dataLifecycle' | 'needsAttention' | 'transaction' | 'userControl', 'requireWebSession'>;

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
    if (['USER_COMMAND_CAPTURE', 'EXTERNAL_SEARCH_QUERY', 'EXTERNAL_PUBLIC_FETCH'].includes(parsed.data.useKind))
      return sendError(reply, 400, 'DATA_USE_COMMAND_REQUIRES_OWNER_COMMAND');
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
          if (profile.capabilityFingerprint === null || (profile.state !== 'active' && profile.state !== 'verified')) {
            throw new ModelProfileStateInvalid('model processing grants require a verified or active profile');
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
}
