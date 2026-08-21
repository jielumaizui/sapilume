import { lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { openDiagnosticReadonlyDatabase } from '../adapters/sqlite/diagnostic-readonly-database.js';
import { RootIdentityV1Schema } from '../composition/installation-lifecycle-contract.js';
import { verifyRootIdentityV1 } from '../composition/root-identity-v1.js';
import { canonicalJsonScj1, parseCanonicalJsonScj1 } from './canonical-json.js';

const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 256 * 1024;
const challenge = z
  .string()
  .length(43)
  .regex(/^[A-Za-z0-9_-]+$/u);

export const DiagnosticSqliteCheckIdSchema = z.enum(['QUICK_CHECK', 'FOREIGN_KEY_CHECK', 'OWNER_INVARIANTS']);
export type DiagnosticSqliteCheckId = z.infer<typeof DiagnosticSqliteCheckIdSchema>;

export const DiagnosticSqliteCheckRequestSchema = z
  .object({
    schema: z.literal('DIAGNOSTIC_SQLITE_CHECK_REQUEST_V1'),
    challenge,
    checkId: DiagnosticSqliteCheckIdSchema,
    dataRoot: z.string().min(1).max(4_096),
    dataRootIdentity: RootIdentityV1Schema,
    databaseRelative: z.literal('sapilume.db'),
    activePairBindingId: z.string().min(1).max(256),
    storeRevision: z.number().int().nonnegative(),
    activePairRevision: z.number().int().nonnegative(),
    ownerWatermark: z.number().int().nonnegative(),
    maxRows: z.number().int().min(1).max(10_000),
  })
  .strict();
export type DiagnosticSqliteCheckRequest = z.infer<typeof DiagnosticSqliteCheckRequestSchema>;

export const DiagnosticQuickFactsSchema = z.object({ resultRows: z.number().int().min(1).max(10_000), issueCount: z.number().int().nonnegative() }).strict();
export const DiagnosticForeignKeyFactsSchema = z
  .object({ resultRows: z.number().int().nonnegative().max(10_000), violationCount: z.number().int().nonnegative() })
  .strict();
export const DiagnosticOwnerFactsSchema = z
  .object({
    installationRows: z.number().int().nonnegative().max(2),
    bindingMismatchCount: z.number().int().nonnegative().max(1),
    watermarkRegressionCount: z.number().int().nonnegative().max(4),
    projectionRowCount: z.number().int().nonnegative().max(10_000),
    missingProjectionKindCount: z.number().int().nonnegative().max(4),
    readModelLagCount: z.number().int().nonnegative().max(4),
    failedProjectionCount: z.number().int().nonnegative().max(10_000),
    portableArchiveInconsistentCount: z.number().int().nonnegative().max(10_000),
    portablePinInconsistentCount: z.number().int().nonnegative().max(10_000),
    portableRestoreInconsistentCount: z.number().int().nonnegative().max(10_000),
  })
  .strict();

const responseBase = {
  schema: z.literal('DIAGNOSTIC_SQLITE_CHECK_RESPONSE_V1'),
  challenge,
  status: z.enum(['PASS', 'WARN', 'FAIL']),
  reasonCode: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Z0-9_]+$/u),
  observedWatermark: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
} as const;
export const DiagnosticSqliteCheckResponseSchema = z.discriminatedUnion('checkId', [
  z.object({ ...responseBase, checkId: z.literal('QUICK_CHECK'), facts: DiagnosticQuickFactsSchema }).strict(),
  z.object({ ...responseBase, checkId: z.literal('FOREIGN_KEY_CHECK'), facts: DiagnosticForeignKeyFactsSchema }).strict(),
  z.object({ ...responseBase, checkId: z.literal('OWNER_INVARIANTS'), facts: DiagnosticOwnerFactsSchema }).strict(),
]);
export type DiagnosticSqliteCheckResponse = z.infer<typeof DiagnosticSqliteCheckResponseSchema>;

function invalid(detail: string): Error {
  return new Error(`DIAGNOSTIC_SQLITE_CHILD_INVALID: ${detail}`);
}

function observedWatermark(db: ReturnType<typeof openDiagnosticReadonlyDatabase>): number {
  return db.get<{ watermark: number }>('SELECT COALESCE(MAX(latest_written_owner_watermark), 0) AS watermark FROM app_projection_watermarks')?.watermark ?? 0;
}

function assertBoundCut(
  db: ReturnType<typeof openDiagnosticReadonlyDatabase>,
  request: DiagnosticSqliteCheckRequest,
): { installationRows: number; watermark: number } {
  verifyRootIdentityV1(request.dataRoot, request.dataRootIdentity, invalid);
  const databasePath = join(request.dataRoot, request.databaseRelative);
  const link = lstatSync(databasePath);
  if (!link.isFile() || link.isSymbolicLink() || realpathSync.native(databasePath) !== databasePath) {
    throw invalid('database is not the exact regular file');
  }
  const installation = db.all<{ active_pair_binding_id: string | null }>('SELECT active_pair_binding_id FROM app_installations LIMIT 2');
  const watermark = observedWatermark(db);
  if (installation.length !== 1 || installation[0]?.active_pair_binding_id !== request.activePairBindingId) {
    throw new Error('DIAGNOSTIC_ACTIVE_PAIR_BINDING_MISMATCH');
  }
  if (watermark !== request.ownerWatermark) throw new Error('DIAGNOSTIC_OWNER_WATERMARK_DRIFT');
  return { installationRows: installation.length, watermark };
}

export function executeDiagnosticSqliteCheck(requestValue: unknown): DiagnosticSqliteCheckResponse {
  const request = DiagnosticSqliteCheckRequestSchema.parse(requestValue);
  const started = performance.now();
  verifyRootIdentityV1(request.dataRoot, request.dataRootIdentity, invalid);
  const canonicalDataRoot = realpathSync.native(request.dataRoot);
  if (canonicalDataRoot !== request.dataRoot) throw invalid('data root is not canonical');
  const databasePath = join(canonicalDataRoot, request.databaseRelative);
  const link = lstatSync(databasePath);
  if (!link.isFile() || link.isSymbolicLink() || realpathSync.native(databasePath) !== databasePath) {
    throw invalid('database is not the exact regular file');
  }
  const db = openDiagnosticReadonlyDatabase(databasePath, 5_000);
  try {
    const before = assertBoundCut(db, request);

    let status: DiagnosticSqliteCheckResponse['status'] = 'PASS';
    let reasonCode = 'OK';
    if (request.checkId === 'QUICK_CHECK') {
      const rows = db.all<Record<string, unknown>>('PRAGMA quick_check');
      if (rows.length > request.maxRows) throw new Error('DIAGNOSTIC_ROW_LIMIT_EXCEEDED');
      const issues = rows.filter((row) => Object.values(row)[0] !== 'ok').length;
      if (rows.length !== 1 || issues !== 0) {
        status = 'FAIL';
        reasonCode = 'SQLITE_QUICK_CHECK_FAILED';
      }
      const after = assertBoundCut(db, request);
      return DiagnosticSqliteCheckResponseSchema.parse({
        schema: 'DIAGNOSTIC_SQLITE_CHECK_RESPONSE_V1',
        challenge: request.challenge,
        checkId: request.checkId,
        status,
        reasonCode,
        observedWatermark: after.watermark,
        durationMs: Math.max(0, Math.ceil(performance.now() - started)),
        facts: { resultRows: rows.length, issueCount: issues },
      });
    } else if (request.checkId === 'FOREIGN_KEY_CHECK') {
      const rows = db.all<Record<string, unknown>>('PRAGMA foreign_key_check');
      if (rows.length > request.maxRows) throw new Error('DIAGNOSTIC_ROW_LIMIT_EXCEEDED');
      if (rows.length !== 0) {
        status = 'FAIL';
        reasonCode = 'SQLITE_FOREIGN_KEY_CHECK_FAILED';
      }
      const after = assertBoundCut(db, request);
      return DiagnosticSqliteCheckResponseSchema.parse({
        schema: 'DIAGNOSTIC_SQLITE_CHECK_RESPONSE_V1',
        challenge: request.challenge,
        checkId: request.checkId,
        status,
        reasonCode,
        observedWatermark: after.watermark,
        durationMs: Math.max(0, Math.ceil(performance.now() - started)),
        facts: { resultRows: rows.length, violationCount: rows.length },
      });
    }
    const owner = db.get<{
      projection_rows: number;
      missing_projection_kinds: number;
      watermark_regressions: number;
      read_model_lag: number;
      failed_projections: number;
      portable_archive_inconsistent: number;
      portable_pin_inconsistent: number;
      portable_restore_inconsistent: number;
    }>(`SELECT
      (SELECT COUNT(*) FROM app_projection_watermarks) AS projection_rows,
      (SELECT
        (NOT EXISTS (SELECT 1 FROM app_projection_watermarks WHERE projection_kind = 'SOURCES'))
        + (NOT EXISTS (SELECT 1 FROM app_projection_watermarks WHERE projection_kind = 'WORKSHOP'))
        + (NOT EXISTS (SELECT 1 FROM app_projection_watermarks WHERE projection_kind = 'HIVE'))
        + (NOT EXISTS (SELECT 1 FROM app_projection_watermarks WHERE projection_kind = 'GARDEN')))
        AS missing_projection_kinds,
      (SELECT COUNT(*) FROM app_projection_watermarks
        WHERE owner_watermark > latest_written_owner_watermark) AS watermark_regressions,
      (SELECT COUNT(*) FROM app_projection_watermarks
        WHERE owner_watermark < latest_written_owner_watermark
          OR backlog_count > 0 OR pending_count > 0 OR processing_count > 0
          OR readiness IN ('UPDATING', 'DEGRADED')) AS read_model_lag,
      (SELECT COUNT(*) FROM app_projection_watermarks WHERE readiness = 'FAILED') AS failed_projections,
      (SELECT COUNT(*) FROM dl_portable_archive_operations WHERE
        (state = 'COMPLETED' AND (published_identity_scj1 IS NULL OR published_sha256 IS NULL
          OR published_bytes IS NULL OR completed_at_ms IS NULL OR cleanup_state <> 'RELEASED'))
        OR (state IN ('PUBLISH_INTENT', 'PUBLISHING', 'CLEANUP_PENDING', 'COMPLETED')
          AND (target_parent_identity_scj1 IS NULL OR target_leaf_name IS NULL OR target_path_token IS NULL
            OR expected_sha256 IS NULL OR expected_bytes IS NULL))
        OR (state IN ('CLEANUP_PENDING', 'COMPLETED')
          AND (published_identity_scj1 IS NULL OR published_sha256 IS NULL OR published_bytes IS NULL)))
        AS portable_archive_inconsistent,
      (SELECT COUNT(*) FROM dl_portable_content_pins AS pin
        JOIN dl_portable_archive_operations AS operation USING (operation_id)
        WHERE operation.state = 'REQUESTED' OR operation.state = 'COMPLETED'
          OR operation.cleanup_state = 'RELEASED') AS portable_pin_inconsistent,
      (SELECT COUNT(*) FROM dl_portable_restore_operations WHERE
        ((state <> 'PREVIEWED') <> (confirmation_binding_digest IS NOT NULL AND confirmed_at_ms IS NOT NULL))
        OR ((state IN ('STAGING', 'VALIDATED', 'HANDOFF_PREPARED', 'HANDED_OFF', 'CLEANUP_PENDING'))
          <> (staging_data_generation_id IS NOT NULL AND staging_generation_path_token IS NOT NULL))
        OR ((state IN ('HANDOFF_PREPARED', 'HANDED_OFF')) <> (handoff_digest IS NOT NULL))
        OR ((state = 'HANDED_OFF') <> (handed_off_at_ms IS NOT NULL))
        OR ((state IN ('FAILED', 'CLEANUP_PENDING')) <> (failure_code IS NOT NULL)))
        AS portable_restore_inconsistent`);
    if (owner === undefined) throw new Error('OWNER_INVARIANT_QUERY_EMPTY');
    const issueCount =
      owner.missing_projection_kinds +
      owner.watermark_regressions +
      owner.failed_projections +
      owner.portable_archive_inconsistent +
      owner.portable_pin_inconsistent +
      owner.portable_restore_inconsistent;
    if (issueCount !== 0) {
      status = 'FAIL';
      reasonCode = 'OWNER_INVARIANT_FAILED';
    } else if (owner.read_model_lag !== 0) {
      status = 'WARN';
      reasonCode = 'READ_MODEL_LAGGING';
    }
    const after = assertBoundCut(db, request);
    return DiagnosticSqliteCheckResponseSchema.parse({
      schema: 'DIAGNOSTIC_SQLITE_CHECK_RESPONSE_V1',
      challenge: request.challenge,
      checkId: request.checkId,
      status,
      reasonCode,
      observedWatermark: after.watermark,
      durationMs: Math.max(0, Math.ceil(performance.now() - started)),
      facts: {
        installationRows: before.installationRows,
        bindingMismatchCount: 0,
        watermarkRegressionCount: owner.watermark_regressions,
        projectionRowCount: owner.projection_rows,
        missingProjectionKindCount: owner.missing_projection_kinds,
        readModelLagCount: owner.read_model_lag,
        failedProjectionCount: owner.failed_projections,
        portableArchiveInconsistentCount: owner.portable_archive_inconsistent,
        portablePinInconsistentCount: owner.portable_pin_inconsistent,
        portableRestoreInconsistentCount: owner.portable_restore_inconsistent,
      },
    });
  } finally {
    db.close();
  }
}

async function readBoundedStdin(): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const value of process.stdin) {
    const chunk = Buffer.from(value as Buffer);
    bytes += chunk.length;
    if (bytes > MAX_REQUEST_BYTES) throw invalid('request exceeds 64 KiB');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function diagnosticSqliteChildMain(): Promise<void> {
  try {
    const input = await readBoundedStdin();
    const request = parseCanonicalJsonScj1(input, invalid, { maximumBytes: MAX_REQUEST_BYTES });
    const response = Buffer.from(canonicalJsonScj1(executeDiagnosticSqliteCheck(request), invalid), 'utf8');
    if (response.length > MAX_RESPONSE_BYTES) throw invalid('response exceeds 256 KiB');
    process.stdout.write(response);
  } catch (error) {
    const errorCode =
      typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' && /^[A-Z0-9_]{1,128}$/u.test(error.code)
        ? error.code
        : null;
    const code = error instanceof Error && /^[A-Z0-9_]{1,128}$/u.test(error.message) ? error.message : (errorCode ?? 'DIAGNOSTIC_SQLITE_CHILD_FAILED');
    process.stderr.write(`${code}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(realpathSync.native(process.argv[1])).href) {
  await diagnosticSqliteChildMain();
}
