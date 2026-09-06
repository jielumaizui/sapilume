import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { scheduler } from 'node:timers/promises';
import type { CognitionExportRevisionPage, CognitionHeadIdentity } from '../modules/cognition/cognition-persistence-contract.js';
import type { DataLifecycle, ExportPreview } from '../modules/data-lifecycle/data-lifecycle.js';
import type { ExportEvidenceSpan, ExportEvidenceSpanPage } from '../modules/source-evidence/source-evidence-contract.js';
import { type ActivitySupportProjection, recordActivityWithAttention } from '../support/activity-log-support.js';
import { supportErrorCode } from '../support/error-code.js';
import { cleanupAndRethrow, runAllCleanups } from '../support/resource-cleanup.js';
import {
  EXPORT_ENUMERATION_PAGE,
  EXPORT_EVIDENCE_BATCH,
  EXPORT_FILE_OVERHEAD_BYTES,
  EXPORT_FORMAT_VERSION,
  EXPORT_FREE_SPACE_MARGIN_BYTES,
  EXPORT_MANIFEST_ALLOWANCE_BYTES,
  EXPORT_PREVIEW_MAX_COGNITIONS,
  EXPORT_PREVIEW_TTL_MS,
  ExportCancelled,
  type ExportCutFacts,
  ExportCutStale,
  ExportDestinationInvalid,
  ExportDiskSpaceInsufficient,
  ExportIntegrityViolation,
  type ExportManifest,
  type ExportManifestFile,
  ExportManifestSchema,
  ExportOperationInProgress,
  type ExportOperationStatus,
  ExportPreviewInvalid,
  ExportPreviewTooLarge,
  type ExportRunHandle,
  type ExportRunResult,
  exportCutDigest,
  FORBIDDEN_OUTPUT_PATTERNS,
} from './export-contract.js';
import { canonicalJson, renderCognitionMarkdown, renderSourceEvidenceMarkdown, sha256Hex } from './export-render.js';
import { createExportDestination, type ExportDestination, fsyncFile, safeStagingRelativePath, writeStagingBytes } from './export-target.js';
import { directoryIdentity, ensureFreeSpace, fsyncDirectory, sameDirectory } from './fs-target-discipline.js';

export { sweepExportStagingDirectories } from './export-target.js';

const exportInvalid = (detail: string): ExportDestinationInvalid => new ExportDestinationInvalid(detail);

const exportDirectoryIdentity = (path: string) => directoryIdentity(path, exportInvalid);

const ensureExportFreeSpace = (path: string, requiredBytes: number): void =>
  ensureFreeSpace(path, requiredBytes, (detail) => new ExportDiskSpaceInsufficient(detail));

export {
  EXPORT_FORMAT_VERSION,
  EXPORT_PREVIEW_TTL_MS,
  ExportCancelled,
  type ExportCutFacts,
  ExportCutStale,
  ExportDestinationInvalid,
  ExportDiskSpaceInsufficient,
  ExportIntegrityViolation,
  type ExportManifest,
  type ExportManifestFile,
  ExportOperationInProgress,
  type ExportOperationStatus,
  ExportPreviewInvalid,
  type ExportPreviewInvalidReason,
  ExportPreviewTooLarge,
  type ExportRunHandle,
  type ExportRunResult,
  exportCutDigest,
} from './export-contract.js';

/** The narrow owner reads the export composer may use. */
export interface HumanReadableExportCognitionPort {
  cognitionHeadIdentity(): CognitionHeadIdentity;
  enumerateExportableRevisions(input: { readonly afterRevisionId: string | null; readonly limit: number }): CognitionExportRevisionPage;
}

export interface HumanReadableExportSourcePort {
  sourceMutationWatermark(): number;
  exportEvidenceSpans(input: { readonly refs: readonly { readonly evidenceSpanId: string; readonly sourceRevisionId: string }[] }): ExportEvidenceSpanPage;
  measureExportEvidenceSpans(input: { readonly refs: readonly { readonly evidenceSpanId: string; readonly sourceRevisionId: string }[] }): {
    readonly spanCount: number;
    readonly quoteBytes: number;
    readonly omittedCount: number;
  };
}

export interface HumanReadableExportDeps {
  readonly dataDir: string;
  readonly installationId: string;
  readonly transact: <T>(operation: () => T) => T;
  readonly dataLifecycle: DataLifecycle;
  readonly cognition: HumanReadableExportCognitionPort;
  readonly sourceEvidence: HumanReadableExportSourcePort;
  readonly activitySupport: ActivitySupportProjection;
}

/**
 * The human-readable export coordinator (P2-01E Part 1): preview creation
 * freezes the cross-owner cut in the DataLifecycle-owned dl_export_previews
 * table; confirm binds a process-local export operation; the run stages
 * content, independently reopens and reconciles it, re-verifies the frozen
 * cut and publishes atomically. Every failure generation leaves the
 * destination untouched and the staging directory removed.
 */
export class HumanReadableExportCoordinator {
  private operationInFlight = false;
  private progress: ExportOperationStatus = { state: 'IDLE' };
  private completion: Promise<ExportRunResult> | null = null;
  private active: {
    readonly controller: AbortController;
    readonly externalSignal: AbortSignal | null;
    readonly onExternalAbort: () => void;
  } | null = null;

  constructor(private readonly dependencies: HumanReadableExportDeps) {}

  status(): ExportOperationStatus {
    return this.progress;
  }

  private cutFacts(includeEvidence: boolean): ExportCutFacts {
    const head = this.dependencies.cognition.cognitionHeadIdentity();
    return {
      sourceWatermark: this.dependencies.sourceEvidence.sourceMutationWatermark(),
      cognitionWatermark: head.watermark,
      cognitionHeadDigest: head.currentHeadDigest,
      cognitionHeadCount: head.activeHeadCount,
      deletionGeneration: this.dependencies.dataLifecycle.ownerGenerations().deletionGeneration,
      includeEvidence,
    };
  }

  private requireFreshPreview(preview: ExportPreview | null, userId: string): asserts preview is ExportPreview {
    if (preview === null || preview.userId !== userId) throw new ExportPreviewInvalid('NOT_FOUND');
    if (preview.status === 'CONFIRMED') throw new ExportPreviewInvalid('CONSUMED');
    if (preview.status === 'EXPIRED' || preview.expiresAtMs <= Date.now()) {
      throw new ExportPreviewInvalid('EXPIRED');
    }
    if (exportCutDigest(this.cutFacts(preview.includeEvidence)) !== preview.cutDigest) {
      throw new ExportPreviewInvalid('DRIFTED');
    }
  }

  /**
   * One bounded pass over the exportable heads and provenance refs: exact
   * cognition/span counts and a statement+quote byte floor for the estimate.
   */
  private measureCut(includeEvidence: boolean): {
    cognitionCount: number;
    evidenceSpanCount: number;
    estimatedBytes: number;
  } {
    let cognitionCount = 0;
    let estimatedBytes = EXPORT_MANIFEST_ALLOWANCE_BYTES;
    const refs: { evidenceSpanId: string; sourceRevisionId: string }[] = [];
    let afterRevisionId: string | null = null;
    for (;;) {
      const page = this.dependencies.cognition.enumerateExportableRevisions({
        afterRevisionId,
        limit: EXPORT_ENUMERATION_PAGE,
      });
      for (const revision of page.revisions) {
        cognitionCount += 1;
        if (cognitionCount > EXPORT_PREVIEW_MAX_COGNITIONS) throw new ExportPreviewTooLarge();
        estimatedBytes += Buffer.byteLength(revision.statement, 'utf8') + EXPORT_FILE_OVERHEAD_BYTES;
        if (includeEvidence) {
          refs.push(
            ...revision.provenanceRefs.map((ref) => ({
              evidenceSpanId: ref.evidenceSpanId,
              sourceRevisionId: ref.sourceRevisionId,
            })),
          );
        }
      }
      afterRevisionId = page.nextAfterRevisionId;
      if (afterRevisionId === null) break;
    }
    let evidenceSpanCount = 0;
    if (includeEvidence) {
      for (let offset = 0; offset < refs.length; offset += EXPORT_EVIDENCE_BATCH) {
        const measured = this.dependencies.sourceEvidence.measureExportEvidenceSpans({
          refs: refs.slice(offset, offset + EXPORT_EVIDENCE_BATCH),
        });
        // An already-barriered Source's spans are a stable omission, not
        // drift: the frozen count simply excludes them, and the run-time
        // count check plus the cut fence catch any later deletion.
        evidenceSpanCount += measured.spanCount;
        estimatedBytes += measured.quoteBytes + measured.spanCount * EXPORT_FILE_OVERHEAD_BYTES;
      }
    }
    return { cognitionCount, evidenceSpanCount, estimatedBytes };
  }

  /** Idempotent per (user, request); the cut is frozen inside one transaction. */
  createPreview(input: { readonly requestId: string; readonly userId: string; readonly includeEvidence: boolean }): ExportPreview {
    const replay = this.dependencies.dataLifecycle.exportPreviewByRequest(input.userId, input.requestId);
    if (replay !== null) {
      if (replay.includeEvidence !== input.includeEvidence) {
        throw new ExportPreviewInvalid('REQUEST_CONFLICT');
      }
      this.requireFreshPreview(replay, input.userId);
      return replay;
    }
    return this.dependencies.transact(() => {
      const nowMs = Date.now();
      const measured = this.measureCut(input.includeEvidence);
      const preview: ExportPreview = {
        previewId: randomUUID(),
        requestId: input.requestId,
        userId: input.userId,
        includeEvidence: input.includeEvidence,
        cutDigest: exportCutDigest(this.cutFacts(input.includeEvidence)),
        cognitionCount: measured.cognitionCount,
        evidenceSpanCount: measured.evidenceSpanCount,
        estimatedBytes: measured.estimatedBytes,
        status: 'ACTIVE',
        createdAtMs: nowMs,
        expiresAtMs: nowMs + EXPORT_PREVIEW_TTL_MS,
        confirmedAtMs: null,
        exportOperationId: null,
      };
      const stored = this.dependencies.dataLifecycle.createExportPreview(preview);
      if (stored.previewId !== preview.previewId) {
        if (stored.includeEvidence !== preview.includeEvidence) {
          throw new ExportPreviewInvalid('REQUEST_CONFLICT');
        }
        this.requireFreshPreview(stored, input.userId);
      }
      return stored;
    });
  }

  previewByRequest(userId: string, requestId: string): ExportPreview | null {
    return this.dependencies.dataLifecycle.exportPreviewByRequest(userId, requestId);
  }

  /**
   * Confirm binds the process-local export operation through the preview CAS
   * synchronously — preview rejections (DRIFTED/EXPIRED/CONSUMED) surface to
   * the caller before anything starts — then assembles, verifies and
   * publishes in the background. Destination and disk preflight run before
   * the confirm CAS, so a failed preflight never burns the one confirm.
   * Cancellation, disk, collision, tamper and cut-drift failures all leave
   * the destination untouched.
   */
  start(input: {
    readonly previewId: string;
    readonly userId: string;
    readonly destinationPath?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  }): ExportRunHandle {
    if (this.operationInFlight) throw new ExportOperationInProgress();
    if (input.signal?.aborted) throw new ExportCancelled();
    this.operationInFlight = true;
    const operationId = randomUUID();
    let preview: ExportPreview;
    let destination: ExportDestination;
    try {
      const observed = this.dependencies.dataLifecycle.exportPreview(input.previewId);
      this.requireFreshPreview(observed, input.userId);
      destination = createExportDestination(this.dependencies.dataDir, input.destinationPath);
      ensureExportFreeSpace(this.dependencies.dataDir, Math.max(observed.estimatedBytes, 1) * 2 + EXPORT_FREE_SPACE_MARGIN_BYTES);
      ensureExportFreeSpace(destination.parent.path, Math.max(observed.estimatedBytes, 1) * 2 + EXPORT_FREE_SPACE_MARGIN_BYTES);
      preview = this.dependencies.transact(() => {
        const current = this.dependencies.dataLifecycle.exportPreview(input.previewId);
        this.requireFreshPreview(current, input.userId);
        if (!this.dependencies.dataLifecycle.confirmExportPreview(input.previewId, operationId, Date.now())) {
          throw new ExportPreviewInvalid('CONSUMED');
        }
        return current;
      });
    } catch (error) {
      this.operationInFlight = false;
      throw error;
    }
    const controller = new AbortController();
    const externalSignal = input.signal ?? null;
    const onExternalAbort = (): void => controller.abort();
    if (typeof externalSignal?.addEventListener === 'function') {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    this.active = { controller, externalSignal, onExternalAbort };
    const isAborted = (): boolean => controller.signal.aborted || externalSignal?.aborted === true;
    this.progress = {
      state: 'RUNNING',
      phase: 'ENUMERATE',
      processedFiles: 0,
      exportOperationId: operationId,
      startedAtMs: Date.now(),
      updatedAtMs: Date.now(),
    };
    const completion = this.execute(preview, operationId, destination, isAborted);
    this.completion = completion;
    const settleCompletion = (): void => {
      if (this.completion === completion) this.completion = null;
    };
    // The HTTP start path is fire-and-forget: the tracker carries the terminal
    // outcome while this observed promise remains available to lifecycle stop.
    void completion.then(settleCompletion, settleCompletion);
    return { exportOperationId: operationId, completion };
  }
  /**
   * Aborts the in-flight export; false when nothing is running or the run
   * already reached PUBLISH. An abort is honored through ENUMERATE, WRITE and
   * VERIFY and at the pre-publish fence; a run that began publishing commits
   * and reports COMPLETED, so this return value is always the truth.
   */
  cancel(): boolean {
    const active = this.active;
    if (active === null) return false;
    const current = this.progress;
    if (current.state === 'RUNNING' && current.phase === 'PUBLISH') return false;
    active.controller.abort();
    return true;
  }

  /** The await-the-whole-run form: confirm, assemble, verify and publish. */
  async run(input: {
    readonly previewId: string;
    readonly userId: string;
    readonly destinationPath?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<ExportRunResult> {
    return this.start(input).completion;
  }

  /** Cancels and drains the one process-local export before its database retires. */
  async stop(): Promise<void> {
    const completion = this.completion;
    if (completion === null) return;
    this.active?.controller.abort();
    try {
      await completion;
    } catch (error) {
      if (!(error instanceof ExportCancelled)) throw error;
    }
  }

  private async execute(preview: ExportPreview, operationId: string, destination: ExportDestination, isAborted: () => boolean): Promise<ExportRunResult> {
    let stagingDir: string | null = null;
    const active = this.active;
    let result: ExportRunResult | null = null;
    let failure: unknown;
    let failed = false;
    try {
      // Boundary work (enumeration, rendering, I/O) never holds the confirm
      // transaction; enter a timer turn before the bounded staging begins.
      await scheduler.wait(0);
      if (isAborted()) throw new ExportCancelled();
      stagingDir = join(this.dependencies.dataDir, `.sapilume-export-${randomUUID()}`);
      const manifest = await this.assemble(preview, operationId, stagingDir, isAborted);
      this.progress = { ...this.progressAsRunning(operationId), phase: 'VERIFY' };
      await this.verify(stagingDir, manifest, isAborted);
      this.assertCutCurrent(preview);
      if (isAborted()) throw new ExportCancelled();
      this.progress = { ...this.progressAsRunning(operationId), phase: 'PUBLISH' };
      this.publish(stagingDir, destination);
      stagingDir = null;
      const bytes = manifest.files.reduce((sum, file) => sum + file.bytes, 0);
      const activity = recordActivityWithAttention(
        this.dependencies.activitySupport,
        'EXPORT_CREATED',
        'export',
        destination.path,
        `${manifest.cognitionCount} cognitions, ${manifest.evidenceSpanCount} evidence spans, ${bytes} bytes`,
      );
      this.progress = {
        state: 'COMPLETED',
        exportOperationId: operationId,
        path: destination.path,
        cognitionCount: manifest.cognitionCount,
        evidenceSpanCount: manifest.evidenceSpanCount,
        sizeBytes: bytes,
        finishedAtMs: Date.now(),
      };
      result = {
        path: destination.path,
        exportOperationId: operationId,
        cognitionCount: manifest.cognitionCount,
        evidenceSpanCount: manifest.evidenceSpanCount,
        sizeBytes: bytes,
        warning: activity.warning,
      };
    } catch (error) {
      if (error instanceof ExportCancelled) {
        recordActivityWithAttention(
          this.dependencies.activitySupport,
          'EXPORT_CANCELLED',
          'export',
          preview.previewId,
          'the export was cancelled before publication',
        );
        this.progress = {
          state: 'CANCELLED',
          exportOperationId: operationId,
          finishedAtMs: Date.now(),
        };
      } else {
        if (!(error instanceof ExportPreviewInvalid)) {
          recordActivityWithAttention(
            this.dependencies.activitySupport,
            'EXPORT_FAILED',
            'export',
            preview.previewId,
            error instanceof Error ? `${error.name}: ${error.message}` : String(error),
          );
        }
        this.progress = {
          state: 'FAILED',
          exportOperationId: operationId,
          code: supportErrorCode(error),
          finishedAtMs: Date.now(),
        };
      }
      failure = error;
      failed = true;
    }

    const settlements = [
      () => {
        if (stagingDir !== null) rmSync(stagingDir, { recursive: true, force: true });
      },
      () => {
        this.operationInFlight = false;
      },
      () => {
        if (active !== null && typeof active.externalSignal?.removeEventListener === 'function') {
          active.externalSignal.removeEventListener('abort', active.onExternalAbort);
        }
      },
      () => {
        this.active = null;
      },
    ];
    if (failed) cleanupAndRethrow(failure, 'human-readable export failed and cleanup was incomplete', settlements);
    runAllCleanups('human-readable export cleanup was incomplete', settlements);
    if (result === null) throw new ExportIntegrityViolation('the export completed without a result');
    return result;
  }

  private progressAsRunning(operationId: string): Extract<ExportOperationStatus, { state: 'RUNNING' }> {
    const current = this.progress;
    if (current.state !== 'RUNNING') throw new ExportCancelled();
    return { ...current, exportOperationId: operationId, updatedAtMs: Date.now() };
  }

  private async assemble(preview: ExportPreview, operationId: string, stagingDir: string, isAborted: () => boolean): Promise<ExportManifest> {
    mkdirSync(join(stagingDir, 'cognitions'), { recursive: true, mode: 0o700 });
    const files: ExportManifestFile[] = [];
    const provenanceRefs: { evidenceSpanId: string; sourceRevisionId: string }[] = [];
    let cognitionCount = 0;
    let afterRevisionId: string | null = null;
    for (;;) {
      if (isAborted()) throw new ExportCancelled();
      const page = this.dependencies.cognition.enumerateExportableRevisions({
        afterRevisionId,
        limit: EXPORT_ENUMERATION_PAGE,
      });
      for (const revision of page.revisions) {
        const relative = safeStagingRelativePath(stagingDir, `${revision.cognitionId}.md`, 'cognitions');
        const bytes = Buffer.from(renderCognitionMarkdown(revision), 'utf8');
        this.writeStagingFile(stagingDir, relative, bytes, files);
        cognitionCount += 1;
        provenanceRefs.push(
          ...revision.provenanceRefs.map((ref) => ({
            evidenceSpanId: ref.evidenceSpanId,
            sourceRevisionId: ref.sourceRevisionId,
          })),
        );
      }
      const running = this.progressAsRunning(operationId);
      this.progress = { ...running, processedFiles: files.length };
      afterRevisionId = page.nextAfterRevisionId;
      if (afterRevisionId === null) break;
      // One timer turn per page keeps the loopback server (progress polls and
      // the cancel route) responsive during a large export.
      await scheduler.wait(0);
    }
    if (cognitionCount !== preview.cognitionCount) throw new ExportCutStale();

    let evidenceSpanCount = 0;
    if (preview.includeEvidence && provenanceRefs.length > 0) {
      const spansBySource = new Map<string, ExportEvidenceSpan[]>();
      for (let offset = 0; offset < provenanceRefs.length; offset += EXPORT_EVIDENCE_BATCH) {
        if (isAborted()) throw new ExportCancelled();
        const page = this.dependencies.sourceEvidence.exportEvidenceSpans({
          refs: provenanceRefs.slice(offset, offset + EXPORT_EVIDENCE_BATCH),
        });
        // Stable omissions (an already-barriered Source) simply export
        // nothing; a new deletion moves the frozen count and the cut fence.
        for (const span of page.spans) {
          const grouped = spansBySource.get(span.sourceId) ?? [];
          grouped.push(span);
          spansBySource.set(span.sourceId, grouped);
        }
        await scheduler.wait(0);
      }
      this.progress = { ...this.progressAsRunning(operationId), phase: 'WRITE' };
      if (spansBySource.size > 0) {
        mkdirSync(join(stagingDir, 'evidence'), { recursive: true, mode: 0o700 });
      }
      for (const [sourceId, spans] of [...spansBySource.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        if (isAborted()) throw new ExportCancelled();
        const relative = safeStagingRelativePath(stagingDir, `${sourceId}.md`, 'evidence');
        const bytes = Buffer.from(renderSourceEvidenceMarkdown(sourceId, spans), 'utf8');
        this.writeStagingFile(stagingDir, relative, bytes, files);
        evidenceSpanCount += spans.length;
      }
    }
    if (evidenceSpanCount !== preview.evidenceSpanCount) throw new ExportCutStale();

    const manifest = ExportManifestSchema.parse({
      formatVersion: EXPORT_FORMAT_VERSION,
      product: 'sapilume',
      installationId: this.dependencies.installationId,
      previewId: preview.previewId,
      exportOperationId: operationId,
      createdAtMs: Date.now(),
      includeEvidence: preview.includeEvidence,
      cutDigest: preview.cutDigest,
      cognitionCount,
      evidenceSpanCount,
      files,
    });
    const manifestBytes = Buffer.from(canonicalJson(manifest), 'utf8');
    writeStagingBytes(join(stagingDir, 'manifest.json'), manifestBytes, { mode: 0o600 });
    fsyncFile(join(stagingDir, 'manifest.json'));
    return manifest;
  }

  private writeStagingFile(stagingDir: string, relative: string, bytes: Buffer, files: ExportManifestFile[]): void {
    const absolute = join(stagingDir, relative);
    writeStagingBytes(absolute, bytes, { mode: 0o600, flag: 'wx' });
    fsyncFile(absolute);
    files.push({ path: relative, sha256: sha256Hex(bytes), bytes: bytes.byteLength });
  }

  /** Independent reopen: re-read every byte and reconcile against the manifest. */
  private async verify(stagingDir: string, manifest: ExportManifest, isAborted: () => boolean): Promise<void> {
    const rawManifest = readFileSync(join(stagingDir, 'manifest.json'));
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawManifest.toString('utf8'));
    } catch {
      throw new ExportIntegrityViolation('manifest is not valid JSON');
    }
    if (canonicalJson(parsed) !== rawManifest.toString('utf8')) {
      throw new ExportIntegrityViolation('manifest is not canonical JCS JSON');
    }
    const result = ExportManifestSchema.safeParse(parsed);
    if (!result.success) throw new ExportIntegrityViolation('manifest failed validation');
    const reopened = result.data;
    if (
      reopened.cutDigest !== manifest.cutDigest ||
      reopened.previewId !== manifest.previewId ||
      reopened.exportOperationId !== manifest.exportOperationId ||
      reopened.cognitionCount !== manifest.cognitionCount ||
      reopened.evidenceSpanCount !== manifest.evidenceSpanCount
    )
      throw new ExportIntegrityViolation('manifest facts changed across the reopen');
    const onDisk = this.listStagingFiles(stagingDir);
    // The manifest names every content file but never its own bytes; the
    // reopened file set is exactly the manifest list plus manifest.json, and
    // the directory set is exactly cognitions/ plus evidence/ when any
    // evidence file exists — an empty or unexpected directory disagrees too.
    const listed = new Set([...reopened.files.map((file) => file.path), 'manifest.json']);
    if (onDisk.files.length !== listed.size || onDisk.files.some((path) => !listed.has(path))) {
      throw new ExportIntegrityViolation('staging directory and manifest disagree');
    }
    const expectedDirectories = new Set(['cognitions']);
    if (reopened.files.some((file) => file.path.startsWith('evidence/'))) {
      expectedDirectories.add('evidence');
    }
    if (onDisk.directories.length !== expectedDirectories.size || onDisk.directories.some((name) => !expectedDirectories.has(name))) {
      throw new ExportIntegrityViolation('staging directory structure and manifest disagree');
    }
    for (const [index, file] of reopened.files.entries()) {
      if (isAborted()) throw new ExportCancelled();
      const bytes = readFileSync(join(stagingDir, file.path));
      if (bytes.byteLength !== file.bytes || sha256Hex(bytes) !== file.sha256) {
        throw new ExportIntegrityViolation(`staged file changed after write: ${file.path}`);
      }
      for (const pattern of FORBIDDEN_OUTPUT_PATTERNS) {
        if (pattern.test(bytes.toString('utf8'))) {
          throw new ExportIntegrityViolation(`staged file carries a forbidden payload shape: ${file.path}`);
        }
      }
      if ((index + 1) % EXPORT_ENUMERATION_PAGE === 0) await scheduler.wait(0);
    }
  }

  private listStagingFiles(stagingDir: string): { files: string[]; directories: string[] } {
    const files: string[] = [];
    const directories: string[] = [];
    for (const entry of readdirSync(stagingDir).sort()) {
      const absolute = join(stagingDir, entry);
      if (lstatSync(absolute).isFile()) {
        files.push(entry);
        continue;
      }
      if (!lstatSync(absolute).isDirectory()) {
        throw new ExportIntegrityViolation(`unexpected staging entry: ${entry}`);
      }
      directories.push(entry);
      for (const name of readdirSync(absolute).sort()) {
        const nested = join(absolute, name);
        // The manifest namespace is POSIX on every host; compare in it.
        const relative = `${entry}/${name}`;
        if (!lstatSync(nested).isFile()) {
          throw new ExportIntegrityViolation(`unexpected staging entry: ${relative}`);
        }
        files.push(relative);
      }
    }
    return { files: files.sort(), directories: directories.sort() };
  }

  /** The publish fence: the frozen cut must still describe the owners. */
  private assertCutCurrent(preview: ExportPreview): void {
    const digest = this.dependencies.transact(() => exportCutDigest(this.cutFacts(preview.includeEvidence)));
    if (digest !== preview.cutDigest) throw new ExportCutStale();
  }

  private publish(stagingDir: string, destination: ExportDestination): void {
    if (!sameDirectory(destination.parent, exportDirectoryIdentity(dirname(destination.path)))) {
      throw new ExportDestinationInvalid('destination parent changed during the export');
    }
    // The existsSync check and the rename are not one atomic operation: a
    // destination created in between makes renameSync itself fail, which is
    // the same typed collision rejection either way.
    if (existsSync(destination.path)) throw new ExportDestinationInvalid('destination already exists');
    const stagedIdentity = exportDirectoryIdentity(stagingDir);
    fsyncDirectory(stagingDir);
    renameSync(stagingDir, destination.path);
    try {
      const published = exportDirectoryIdentity(destination.path);
      if (published.dev !== stagedIdentity.dev || published.ino !== stagedIdentity.ino) {
        throw new ExportDestinationInvalid('destination identity changed during publication');
      }
      fsyncDirectory(destination.parent.path);
      if (!sameDirectory(destination.parent, exportDirectoryIdentity(dirname(destination.path)))) {
        throw new ExportDestinationInvalid('destination parent changed before durable publication');
      }
      fsyncDirectory(destination.parent.path);
    } catch (error) {
      // A post-rename check failure must not leave a directory the tracker
      // disowns: move it back to staging so the run's cleanup removes it.
      try {
        renameSync(destination.path, stagingDir);
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'export publication failed and its rollback left the destination in place');
      }
      throw error;
    }
  }
}
