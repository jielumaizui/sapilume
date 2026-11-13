import { z } from 'zod';
import type { SqliteDatabase } from '../adapters/sqlite/database.js';
import type { RootIdentityV1 } from './root-identity-v1.js';
import { RootIdentityV1Schema } from './root-identity-v1-schema.js';

export const LegacyDataPreparationSchema = z
  .object({
    schema: z.literal('BASELINE_DATA_STAGING_V1'),
    disposition: z.enum(['BUILD', 'DISCARD']),
    sourceRootIdentity: RootIdentityV1Schema,
    sourceDatabase: z
      .object({
        name: z.literal('sapilume.db'),
        inodeDecimal: z.string().regex(/^[1-9][0-9]*$/u),
        bytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
        sha256: z.string().regex(/^[0-9a-f]{64}$/u),
      })
      .strict()
      .readonly(),
    parentIdentity: RootIdentityV1Schema,
    stageIdentity: RootIdentityV1Schema.nullable(),
    // Historical PREPARING output has no source freshness proof and may only be retired.
    publishedIdentity: RootIdentityV1Schema.optional(),
    writer: z
      .object({
        owner: z.literal('BACKUP'),
        pid: z.number().int().positive().max(0xffffffff),
        processIdentity: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}Z$/u),
      })
      .strict()
      .readonly()
      .nullable(),
  })
  .strict()
  .superRefine((value, context) => {
    const platform = value.sourceRootIdentity.platform;
    if (
      value.parentIdentity.platform !== platform ||
      (value.stageIdentity !== null && value.stageIdentity.platform !== platform) ||
      (value.publishedIdentity !== undefined &&
        (value.publishedIdentity.platform !== platform || value.disposition !== 'DISCARD' || value.stageIdentity !== null || value.writer !== null)) ||
      (value.writer !== null && (platform !== 'win32' || value.stageIdentity === null))
    )
      context.addIssue({ code: 'custom', message: 'baseline materialization identities and writer disagree' });
  })
  .readonly();

export type LegacyDataPreparation = z.infer<typeof LegacyDataPreparationSchema>;

/** The original baseline scope owns these resources until its database really closes. */
export interface LegacyDataRetainedResource {
  readonly database: SqliteDatabase;
  readonly childSettlement: Promise<void> | null;
}

export interface LegacyDataPreparationPort {
  assertTarget(input: {
    readonly dataGenerationId: string;
    readonly activePairBindingId: string;
    readonly installationId: string;
    readonly controlCenterPort: number;
  }): void;
  read(): { readonly intent: LegacyDataPreparation | null; readonly adoptedRoot: RootIdentityV1 | null };
  replace(expected: LegacyDataPreparation | null, next: LegacyDataPreparation | null): void;
  retainRetirement(resource: LegacyDataRetainedResource): void;
}
