import { parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import { z } from 'zod';

const FORBIDDEN_KEYS = new Set([
  'body',
  'prompt',
  'response',
  'file',
  'filename',
  'url',
  'environment',
  'env',
  'token',
  'credential',
  'database',
  'sql',
  'log',
  'digest',
  'hash',
  'path',
  'stable',
  'stableid',
]);
const ABSOLUTE_PATH = /(?:^|[\s"'])(?:\/(?:Users|home|private|var|tmp)\/|[A-Za-z]:[\\/])/u;
const URL_QUERY = /https?:\/\/[^\s"']+\?/iu;
const STABLE_IDENTIFIER = /(?:\b[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b|\b[0-9a-f]{64}\b)/iu;
const nonnegative = z.number().int().nonnegative();
const facts = z.record(z.string().min(1).max(128), z.union([nonnegative, z.boolean()]));
const readModel = z
  .object({
    ownerWatermark: nonnegative,
    latestWrittenOwnerWatermark: nonnegative,
    backlogCount: nonnegative,
    readiness: z.enum(['CURRENT', 'UPDATING', 'DEGRADED', 'FAILED']),
  })
  .strict();
const SupportBundleEnvelopeSchema = z
  .object({
    schema: z.literal('SAPILUME_SUPPORT_BUNDLE_V1'),
    createdAtMs: nonnegative,
    registryVersion: z.literal('P2_06G_DIAGNOSTIC_REGISTRY_V1'),
    platform: z
      .object({
        runtime: z.string().min(1).max(64),
        operatingSystem: z.string().min(1).max(32),
        architecture: z.string().min(1).max(32),
      })
      .strict(),
    build: z.object({ coreVersion: z.string().min(1).max(128) }).strict(),
    cut: z
      .object({
        storeRevision: nonnegative,
        activePairRevision: nonnegative,
        activePairAlias: z.string().regex(/^alias-[A-Za-z0-9_-]{16}$/u),
        ownerWatermark: nonnegative,
        stale: z.boolean(),
      })
      .strict(),
    summary: z
      .object({
        pendingJobs: nonnegative,
        failedJobs: nonnegative,
        cognitionPending: nonnegative,
        cognitionFailed: nonnegative,
        readModels: z.object({ sources: readModel, workshop: readModel, hive: readModel, garden: readModel }).strict(),
      })
      .strict(),
    checks: z
      .array(
        z
          .object({
            checkId: z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/u),
            area: z.enum(['INSTALLATION', 'STORAGE', 'PROJECTIONS', 'PORTABLE', 'RUNTIME', 'BRIDGE', 'BUILD']),
            status: z.enum(['PASS', 'WARN', 'FAIL', 'SKIPPED']),
            reasonCode: z.string().regex(/^[A-Z0-9_]{1,128}$/u),
            recoveryAction: z.enum(['NONE', 'RETRY', 'OPEN_SYSTEM_DIAGNOSTICS', 'CONTACT_SUPPORT']),
            durationMs: nonnegative,
            facts,
          })
          .strict(),
      )
      .max(256),
    findings: z
      .array(
        z
          .object({
            checkId: z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/u),
            status: z.enum(['WARN', 'FAIL', 'SKIPPED']),
            reasonCode: z.string().regex(/^[A-Z0-9_]{1,128}$/u),
            recoveryAction: z.enum(['NONE', 'RETRY', 'OPEN_SYSTEM_DIAGNOSTICS', 'CONTACT_SUPPORT']),
          })
          .strict(),
      )
      .max(100),
    events: z.array(z.object({ kind: z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/u), createdAtMs: nonnegative }).strict()).max(200),
  })
  .strict();

export class SupportBundleRedactionRejected extends Error {
  readonly code = 'SUPPORT_BUNDLE_REDACTION_REJECTED';
  constructor(detail: string) {
    super(`SUPPORT_BUNDLE_REDACTION_REJECTED: ${detail}`);
    this.name = 'SupportBundleRedactionRejected';
  }
}

function scan(value: unknown): void {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') return;
  if (typeof value === 'string') {
    if (ABSOLUTE_PATH.test(value)) throw new SupportBundleRedactionRejected('absolute path');
    if (URL_QUERY.test(value)) throw new SupportBundleRedactionRejected('URL query');
    if (STABLE_IDENTIFIER.test(value)) throw new SupportBundleRedactionRejected('stable identifier');
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) scan(item);
    return;
  }
  if (typeof value !== 'object') throw new SupportBundleRedactionRejected('unsupported value');
  for (const [key, child] of Object.entries(value)) {
    const tokens = key
      .replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
      .toLowerCase()
      .split(/[_-]+/u);
    if (tokens.some((token) => FORBIDDEN_KEYS.has(token))) {
      throw new SupportBundleRedactionRejected(`forbidden field ${key}`);
    }
    scan(child);
  }
}

/** Independent post-generation scanner; it accepts only strict SCJ1 bytes. */
export function scanSupportBundle(bytes: Buffer): void {
  if (bytes.length > 4 * 1024 * 1024) throw new SupportBundleRedactionRejected('size limit');
  const parsed = parseCanonicalJsonScj1(bytes, (detail) => new SupportBundleRedactionRejected(detail), {
    maximumBytes: 4 * 1024 * 1024,
  });
  const exact = SupportBundleEnvelopeSchema.safeParse(parsed);
  if (!exact.success) throw new SupportBundleRedactionRejected('envelope schema');
  scan(exact.data);
}
