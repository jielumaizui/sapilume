import { AGENT_CONNECTOR_CONTRACT_VERSION } from '@sapilume/contracts/agent-connector-version';
import { z } from 'zod';

import { isPortableArchivePassphrase } from '../../../modules/data-lifecycle/portable-archive-passphrase.js';

const archivePath = z.string().min(1).max(8_192);
const passphrase = z.string().refine(isPortableArchivePassphrase);

export const PortableRestorePreviewCommandSchema = z.object({ archivePath, passphrase }).strict();
export const PortableRestoreOperationParamsSchema = z.object({ operationId: z.string().uuid() }).strict();
export const PortableRestoreConfirmCommandSchema = z
  .object({
    archivePath,
    passphrase,
    previewBindingDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .strict();

export const PortableRestorePreviewResponseSchema = z
  .object({
    preview: z
      .object({
        operationId: z.string().uuid(),
        previewBindingDigest: z.string().regex(/^[a-f0-9]{64}$/u),
        format: z.literal('SAPPA01'),
        formatVersion: z.literal(1),
        cutCreatedAtMs: z.number().int().nonnegative(),
        databaseSchemaVersion: z.number().int().min(29),
        restoreEpoch: z.number().int().nonnegative(),
        ownerRecordCount: z.number().int().nonnegative(),
        contentCount: z.number().int().nonnegative(),
        contentBytes: z.number().int().nonnegative(),
        source: z
          .object({
            platform: z.enum(['darwin', 'win32']),
            arch: z.enum(['x64', 'arm64']),
          })
          .strict(),
        compatibility: z
          .object({
            status: z.literal('SUPPORTED'),
            targetDatabaseSchemaVersion: z.number().int().min(29),
            connectorVersion: z.literal(AGENT_CONNECTOR_CONTRACT_VERSION),
            ownerSegmentVersion: z.literal(1),
          })
          .strict(),
        resources: z
          .object({
            archiveBytes: z.number().int().nonnegative(),
            authenticatedLogicalBytes: z.number().int().nonnegative(),
          })
          .strict(),
        exclusions: z
          .object({
            agentNativeState: z.literal('EXCLUDED'),
            credentials: z.literal('EXCLUDED'),
            derivedState: z.literal('REBUILD'),
            deviceLocalState: z.literal('EXCLUDED'),
            localModelArtifacts: z.literal('ABSENT_BY_DESIGN'),
          })
          .strict(),
        target: z
          .object({
            bootstrapUserWillBeReplaced: z.literal(true),
            discardedRows: z.number().int().nonnegative(),
            rebuildableRows: z.number().int().nonnegative(),
          })
          .strict(),
      })
      .strict(),
  })
  .strict();

export const PortableRestoreAcceptedResponseSchema = z
  .object({
    operationId: z.string().uuid(),
    state: z.literal('ACCEPTED_FOR_RESTART'),
    reconnect: z.literal(true),
  })
  .strict();
export const PortableRestoreCancelledResponseSchema = z
  .object({
    operationId: z.string().uuid(),
    state: z.literal('CANCELLED'),
  })
  .strict();

export type PortableRestorePreviewResponse = z.infer<typeof PortableRestorePreviewResponseSchema>;
export type PortableRestorePreview = PortableRestorePreviewResponse['preview'];
export type PortableRestoreAcceptedResponse = z.infer<typeof PortableRestoreAcceptedResponseSchema>;
export type PortableRestoreCancelledResponse = z.infer<typeof PortableRestoreCancelledResponseSchema>;
