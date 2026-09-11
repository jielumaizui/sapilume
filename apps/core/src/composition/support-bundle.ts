import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { type OnlineSummaryFacts, OnlineSummaryFactsSchema } from '../support/diagnostic-facts.js';
import { DiagnosticsFullRunCancelled, type DiagnosticsReadModel, type OnlineDiagnosticsFullReceipt } from '../support/diagnostics-read-model.js';
import {
  createManagedDestination,
  createOwnerOnlyRegularFileWriter,
  findOwnerOnlyRegularFile,
  publishRegularFileNoFollow,
  readOwnerOnlyRegularFileChunks,
  unlinkPublishedStagingRegularFileNoFollow,
  unlinkRegularFileNoFollow,
} from './fs-target-discipline.js';
import { scanSupportBundle } from './support-redaction.js';

const MAX_BUNDLE_BYTES = 4 * 1024 * 1024;

export interface SupportBundlePreview {
  readonly schema: 'SUPPORT_BUNDLE_PREVIEW_V1';
  readonly previewId: string;
  readonly expiresAtMs: number;
  readonly categories: readonly ['BUILD', 'SUMMARY', 'CHECKS', 'FINDINGS', 'CONTENT_FREE_EVENTS'];
  readonly counts: { readonly checks: number; readonly findings: number; readonly events: number };
  readonly estimatedBytes: number;
  readonly maximumBytes: typeof MAX_BUNDLE_BYTES;
}

export interface SupportBundleCreateResult {
  readonly path: string;
  readonly bytes: number;
  readonly preview: SupportBundlePreview;
}

export class SupportBundleInvalid extends Error {
  readonly code = 'SUPPORT_BUNDLE_INVALID';
  constructor(detail: string) {
    super(`SUPPORT_BUNDLE_INVALID: ${detail}`);
    this.name = 'SupportBundleInvalid';
  }
}

function invalid(detail: string): Error {
  return new SupportBundleInvalid(detail);
}

function alias(seed: Buffer, value: string): string {
  return `alias-${createHmac('sha256', seed).update(value, 'utf8').digest('base64url').slice(0, 16)}`;
}

function numericFacts(facts: Readonly<Record<string, unknown>>): Record<string, number | boolean> {
  const result: Record<string, number | boolean> = {};
  for (const [key, value] of Object.entries(facts)) {
    if (typeof value === 'boolean' || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)) {
      result[key] = value;
    }
  }
  return result;
}

function receiptSummary(receipt: OnlineDiagnosticsFullReceipt): OnlineSummaryFacts {
  const summary = receipt.checks.find((check) => check.checkId === 'ONLINE_SUMMARY');
  if (summary === undefined || summary.status !== 'PASS') throw invalid('online summary is absent');
  return OnlineSummaryFactsSchema.parse(summary.facts);
}

export class SupportBundleService {
  private readonly pending = new Map<string, { readonly bytes: Buffer; readonly preview: SupportBundlePreview }>();

  constructor(
    private readonly diagnostics: DiagnosticsReadModel,
    private readonly dataDir: string,
  ) {}

  private expireExpired(now: number): void {
    for (const [previewId, pending] of this.pending) {
      if (pending.preview.expiresAtMs <= now) this.pending.delete(previewId);
    }
  }

  private reservePreviewSlot(): void {
    while (this.pending.size >= 8) this.pending.delete(this.pending.keys().next().value as string);
  }

  async preview(signal?: AbortSignal): Promise<SupportBundlePreview> {
    const receipt = await this.diagnostics.fullRecheck(signal);
    if (signal?.aborted === true) throw new DiagnosticsFullRunCancelled();
    const summary = receiptSummary(receipt);
    const bytes = Buffer.from(canonicalJsonScj1(this.bundle(receipt), invalid), 'utf8');
    if (bytes.length > MAX_BUNDLE_BYTES) throw invalid('size limit exceeded');
    scanSupportBundle(bytes);
    const previewId = randomBytes(32).toString('base64url');
    const now = Date.now();
    const preview: SupportBundlePreview = {
      schema: 'SUPPORT_BUNDLE_PREVIEW_V1',
      previewId,
      expiresAtMs: now + 5 * 60_000,
      categories: ['BUILD', 'SUMMARY', 'CHECKS', 'FINDINGS', 'CONTENT_FREE_EVENTS'],
      counts: {
        checks: receipt.checks.length,
        findings: receipt.checks.filter((check) => check.status !== 'PASS').length,
        events: Math.min(200, summary.recentActivity.length),
      },
      estimatedBytes: bytes.length,
      maximumBytes: MAX_BUNDLE_BYTES,
    };
    this.expireExpired(now);
    this.reservePreviewSlot();
    this.pending.set(previewId, { bytes, preview });
    return preview;
  }

  private bundle(receipt: OnlineDiagnosticsFullReceipt): Record<string, unknown> {
    const seed = randomBytes(32);
    const summary = receiptSummary(receipt);
    const checks = receipt.checks.slice(0, 256).map((check) => ({
      checkId: check.checkId,
      area: check.area,
      status: check.status,
      reasonCode: check.reasonCode,
      recoveryAction: check.recoveryAction,
      durationMs: check.durationMs,
      facts: numericFacts(check.facts),
    }));
    return {
      schema: 'SAPILUME_SUPPORT_BUNDLE_V1',
      createdAtMs: Date.now(),
      registryVersion: receipt.registryVersion,
      platform: { runtime: process.version, operatingSystem: process.platform, architecture: process.arch },
      build: { coreVersion: summary.coreVersion },
      cut: {
        storeRevision: receipt.cut.storeRevision,
        activePairRevision: receipt.cut.activePairRevision,
        activePairAlias: alias(seed, receipt.cut.activePairBindingId),
        ownerWatermark: receipt.cut.ownerWatermark,
        stale: receipt.stale,
      },
      summary: {
        pendingJobs: summary.pendingJobs,
        failedJobs: summary.failedJobs,
        cognitionPending: summary.cognition.pendingOperations,
        cognitionFailed: summary.cognition.failedOperations,
        readModels: Object.fromEntries(
          Object.entries(summary.readModels).map(([space, status]) => [
            space,
            {
              ownerWatermark: status.ownerWatermark,
              latestWrittenOwnerWatermark: status.latestWrittenOwnerWatermark,
              backlogCount: status.backlogCount,
              readiness: status.readiness,
            },
          ]),
        ),
      },
      checks,
      findings: checks
        .filter((check) => check.status !== 'PASS')
        .slice(0, 100)
        .map((check) => ({
          checkId: check.checkId,
          status: check.status,
          reasonCode: check.reasonCode,
          recoveryAction: check.recoveryAction,
        })),
      events: summary.recentActivity.slice(0, 200).map((event) => ({
        kind: event.kind,
        createdAtMs: event.createdAtMs,
      })),
    };
  }

  async create(input: { readonly previewId: string; readonly destinationPath: string }): Promise<SupportBundleCreateResult> {
    const now = Date.now();
    this.expireExpired(now);
    const prepared = this.pending.get(input.previewId);
    if (prepared === undefined) throw invalid('preview is absent or expired');
    const { bytes, preview } = prepared;
    this.pending.delete(input.previewId);
    const destination = createManagedDestination({
      dataDir: this.dataDir,
      requested: input.destinationPath,
      defaultPath: () => input.destinationPath,
      requiredExtension: '.json',
      invalid,
    });
    const staging = createOwnerOnlyRegularFileWriter({
      parent: destination.parent,
      leafName: `.sapilume-support-${randomUUID()}.tmp`,
      invalid,
    });
    let staged: ReturnType<typeof staging.finish> | null = null;
    let published = false;
    try {
      for (let offset = 0; offset < bytes.length; offset += 1024 * 1024) {
        await staging.write(bytes.subarray(offset, Math.min(bytes.length, offset + 1024 * 1024)));
      }
      staged = staging.finish();
      const reopened: Buffer[] = [];
      for await (const chunk of readOwnerOnlyRegularFileChunks({ expected: staged, invalid })) reopened.push(chunk);
      const verified = Buffer.concat(reopened);
      if (!verified.equals(bytes)) throw invalid('independent reopen differs');
      scanSupportBundle(verified);
      const publishedFile = publishRegularFileNoFollow({
        stagingPath: staged.path,
        stagingIdentity: staged,
        destination,
        invalid,
      });
      published = true;
      unlinkPublishedStagingRegularFileNoFollow(staged.path, publishedFile, invalid);
      staged = null;
      return { path: publishedFile.path, bytes: publishedFile.size, preview };
    } catch (error) {
      if (process.platform === 'win32' && published) throw error;
      if (process.platform === 'win32' && staged !== null) {
        let destinationFile: ReturnType<typeof findOwnerOnlyRegularFile> = null;
        try {
          destinationFile = findOwnerOnlyRegularFile(destination.path, invalid, { ownerOnly: true });
        } catch {
          // A pre-existing foreign destination is not this operation's cleanup target.
        }
        if (
          destinationFile !== null &&
          destinationFile.dev === staged.dev &&
          destinationFile.ino === staged.ino &&
          destinationFile.size === staged.size &&
          destinationFile.mtimeNs === staged.mtimeNs
        ) {
          return productionResourceCleanupPolicy.rethrow(error, 'support bundle failed after publication and staging cleanup failed', [
            () => unlinkPublishedStagingRegularFileNoFollow(staged!.path, destinationFile!, invalid),
          ]);
        }
      }
      return productionResourceCleanupPolicy.rethrow(error, 'support bundle failed and staging cleanup failed', [
        () => {
          if (staged === null) staging.discard();
          else unlinkRegularFileNoFollow(staged.path, staged, invalid);
        },
      ]);
    }
  }
}
