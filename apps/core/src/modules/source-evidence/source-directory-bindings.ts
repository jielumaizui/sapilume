import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import type { OwnerWorkClaim, OwnerWorkFailure, OwnerWorkParticipant } from '../../support/durable-work/owner-work-contract.js';
import {
  DIRECTORY_BINDING_PAGE_SIZE,
  type DirectoryBindingCursor,
  DirectoryBindingInvalid,
  type DirectoryBindingPage,
  type DirectoryBindingPreview,
  type DirectoryBindingRecord,
  DirectoryBindingSuspended,
  DirectoryBindingUnknown,
  type DirectoryEntryCursor,
  type DirectoryEntryPage,
  type DirectoryEntryRecord,
  type DirectoryFileCommitPort,
  type DirectoryScanOperationRecord,
  DirectorySyncNotAuthorized,
  type DirectorySyncPorts,
} from './source-directory-contract.js';
import { previewDirectoryTree } from './source-directory-scan-fs.js';
import { runDirectoryReconcile } from './source-directory-scan-reconcile.js';
import type { SourceEvidenceRepository } from './source-evidence-persistence-contract.js';
import { SourceEvidenceStateCorrupt } from './source-evidence-values.js';
import { directoryParserFingerprint, SOURCE_IMPORT_FORMATS } from './source-import-formats.js';

/** One scan must finish inside this bounded window from its request time. */
const DIRECTORY_SCAN_DEADLINE_MS = 5 * 60 * 1000;

/** A preview never counts more entries than this bounded budget. */
const DIRECTORY_PREVIEW_MAX_ENTRIES = 50_000;

/**
 * The SourceEvidence directory owner: binds canonical roots, previews
 * candidate roots without writing, freezes one ScanCut per requested scan and
 * retires bindings through the existing Source deletion chain. Reconciliation
 * itself runs in source-directory-scan-reconcile.ts as MAINTENANCE
 * owner-local work claimed through the participant port below.
 */
export class SourceDirectorySync implements OwnerWorkParticipant {
  readonly participantId = 'source-directory-sync';
  readonly lane = 'MAINTENANCE' as const;

  private ports: DirectorySyncPorts | null = null;

  constructor(
    private readonly repository: SourceEvidenceRepository,
    private readonly fileCommits: DirectoryFileCommitPort,
  ) {}

  attach(ports: DirectorySyncPorts): void {
    if (this.ports !== null) throw new Error('directory sync ports are already attached');
    if (!Number.isInteger(ports.retryPolicy.maxAttempts) || ports.retryPolicy.maxAttempts < 1) {
      throw new Error('directory scan retry policy must be bounded');
    }
    if (!Number.isSafeInteger(ports.claimLeaseMs) || ports.claimLeaseMs < 1) {
      throw new Error('directory scan claim lease must be a positive safe integer');
    }
    this.ports = ports;
  }

  /** Canonicalizes and validates one candidate root without writing anything. */
  private canonicalizeRoot(rootPath: string): { canonical: string; rootDev: string; rootIno: string } {
    let given: import('node:fs').Stats;
    try {
      given = lstatSync(rootPath);
    } catch {
      throw new DirectoryBindingInvalid('the root path does not exist');
    }
    if (given.isSymbolicLink()) {
      throw new DirectoryBindingInvalid('the root path must not be a symbolic link');
    }
    let canonical: string;
    try {
      canonical = realpathSync.native(rootPath);
    } catch {
      throw new DirectoryBindingInvalid('the root path cannot be canonicalized');
    }
    const stats = lstatSync(canonical, { bigint: true });
    if (!stats.isDirectory()) {
      throw new DirectoryBindingInvalid('the root path is not a directory');
    }
    return { canonical, rootDev: String(stats.dev), rootIno: String(stats.ino) };
  }

  /**
   * Binds one canonical directory root. Rebinding the same canonical root
   * returns the existing live binding (and re-activates a SUSPENDED one only
   * when the root device/inode identity is unchanged). RETIRED rows never
   * occupy a root path, so a retired root can bind again.
   */
  bindDirectory(input: { userId: string; rootPath: string }): DirectoryBindingRecord {
    const { canonical, rootDev, rootIno } = this.canonicalizeRoot(input.rootPath);
    return this.repository.transact(() => {
      const existing = this.repository.findDirectoryBindingByRoot(input.userId, canonical);
      if (existing !== null) {
        if (existing.state === 'SUSPENDED') {
          if (existing.rootDev !== rootDev || existing.rootIno !== rootIno) {
            throw new DirectoryBindingInvalid('the suspended root identity changed; retire the binding first');
          }
          this.repository.updateDirectoryBindingState(existing.bindingId, 'ACTIVE', Date.now());
          return this.repository.findDirectoryBinding(existing.bindingId) ?? existing;
        }
        return existing;
      }
      const nowMs = Date.now();
      const binding: DirectoryBindingRecord = {
        bindingId: randomUUID(),
        userId: input.userId,
        rootPath: canonical,
        rootDev,
        rootIno,
        state: 'ACTIVE',
        scanGeneration: 0,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      };
      this.repository.insertDirectoryBinding(binding);
      return binding;
    });
  }

  /**
   * Read-only bounded preview of one candidate root for the authorization
   * flow: same canonicalization and validation as bindDirectory, then
   * counted statistics. Never creates a binding, grant or scan.
   */
  async previewDirectoryBinding(input: { userId: string; rootPath: string; signal?: AbortSignal }): Promise<DirectoryBindingPreview> {
    input.signal?.throwIfAborted();
    const { canonical, rootDev, rootIno } = this.canonicalizeRoot(input.rootPath);
    const stats = await previewDirectoryTree({
      rootPath: canonical,
      rootDev,
      rootIno,
      maxBytes: this.fileCommits.fileMaxSizeBytes(),
      maxEntries: DIRECTORY_PREVIEW_MAX_ENTRIES,
      supportedExtensions: new Set(SOURCE_IMPORT_FORMATS.map((format) => format.fileExtension)),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    return {
      rootPath: canonical,
      rootDev,
      rootIno,
      existingBindingId: this.repository.findDirectoryBindingByRoot(input.userId, canonical)?.bindingId ?? null,
      ...stats,
    };
  }

  /**
   * Explicit terminal state for a binding (the root identity changed or the
   * tree is abandoned): every entry whose Source is still ACTIVE drains
   * through the existing Source deletion chain first, then the binding turns
   * RETIRED and releases its root_path for a future bind. Retiring is
   * idempotent and refuses to start while a scan is PENDING/RUNNING.
   */
  retireDirectoryBinding(input: { bindingId: string }): DirectoryBindingRecord {
    const ports = this.requireAttached();
    const binding = this.repository.findDirectoryBinding(input.bindingId);
    if (binding === null) throw new DirectoryBindingUnknown(input.bindingId);
    if (binding.state === 'RETIRED') return binding;
    if (this.repository.findActiveDirectoryScan(binding.bindingId) !== null) {
      throw new DirectoryBindingInvalid('a directory scan is still active');
    }
    for (const entry of this.repository.listDirectoryEntries(binding.bindingId)) {
      if (entry.sourceId === null) continue;
      const source = this.repository.findSourceById(entry.sourceId);
      if (source === null || source.lifecycleState !== 'ACTIVE') continue;
      ports.deletion.deleteMissingSource({
        sourceId: source.sourceId,
        expectedSourceGeneration: source.sourceGeneration,
      });
    }
    this.repository.updateDirectoryBindingState(binding.bindingId, 'RETIRED', Date.now());
    const retired = this.repository.findDirectoryBinding(binding.bindingId);
    if (retired === null) throw new SourceEvidenceStateCorrupt();
    return retired;
  }

  directoryBinding(bindingId: string): DirectoryBindingRecord | null {
    return this.repository.findDirectoryBinding(bindingId);
  }

  /** Reads the current binding for an already-previewed canonical root; no filesystem walk or authorization. */
  directoryBindingByRoot(userId: string, canonicalRootPath: string): DirectoryBindingRecord | null {
    return this.repository.findDirectoryBindingByRoot(userId, canonicalRootPath);
  }

  directoryBindingsPage(input: { userId: string; after: DirectoryBindingCursor | null }): DirectoryBindingPage {
    const rows = this.repository.listDirectoryBindingsPage({
      userId: input.userId,
      after: input.after,
      limit: DIRECTORY_BINDING_PAGE_SIZE + 1,
    });
    const bindings = rows.slice(0, DIRECTORY_BINDING_PAGE_SIZE);
    const last = bindings.at(-1);
    if (rows.length <= DIRECTORY_BINDING_PAGE_SIZE || last === undefined) return { bindings, nextCursor: null };
    return {
      bindings,
      nextCursor: {
        stateRank: last.state === 'ACTIVE' ? 0 : last.state === 'SUSPENDED' ? 1 : 2,
        createdAtMs: last.createdAtMs,
        bindingId: last.bindingId,
      },
    };
  }

  directoryEntries(bindingId: string): readonly DirectoryEntryRecord[] {
    return this.repository.listDirectoryEntries(bindingId);
  }

  directoryEntriesPage(input: { bindingId: string; scanGeneration: number; after: DirectoryEntryCursor | null; limit: number }): DirectoryEntryPage {
    let cursorState: DirectoryEntryPage['cursorState'] = 'CURRENT';
    let afterRelativePath: string | null = null;
    if (input.after !== null) {
      afterRelativePath =
        input.after.scanGeneration === input.scanGeneration
          ? this.repository.findDirectoryEntryRelativePath({ bindingId: input.bindingId, rowId: input.after.rowId })
          : null;
      if (afterRelativePath === null) cursorState = 'STALE_RESTARTED';
    }
    const rows = this.repository.listDirectoryEntriesPage({
      bindingId: input.bindingId,
      afterRelativePath,
      limit: input.limit + 1,
    });
    const entries = rows.slice(0, input.limit);
    const last = entries.at(-1);
    return {
      cursorState,
      entries,
      nextCursor:
        rows.length > input.limit && last !== undefined
          ? {
              scanGeneration: input.scanGeneration,
              rowId: last.rowId,
            }
          : null,
    };
  }

  /** Entries whose Source is still ACTIVE: the retire/authorization denominator. */
  directoryActiveSourceCount(bindingId: string): number {
    return this.repository.countDirectoryActiveSources(bindingId);
  }

  directoryEntryCount(bindingId: string): number {
    return this.repository.countDirectoryEntries(bindingId);
  }

  scanOperation(operationId: string): DirectoryScanOperationRecord | null {
    return this.repository.findDirectoryScanOperation(operationId);
  }

  latestScanOperation(bindingId: string): DirectoryScanOperationRecord | null {
    return this.repository.latestDirectoryScanOperation(bindingId);
  }

  /**
   * Freezes one ScanCut: the binding must be ACTIVE and a granted, covering
   * DIRECTORY_SYNC grant for this exact binding must still exist. A second
   * request while one scan is PENDING/RUNNING returns that operation instead
   * of double-scanning the same generation.
   */
  requestDirectoryScan(input: { bindingId: string }): DirectoryScanOperationRecord {
    const ports = this.requireAttached();
    return this.repository.transact(() => {
      const binding = this.repository.findDirectoryBinding(input.bindingId);
      if (binding === null) throw new DirectoryBindingUnknown(input.bindingId);
      if (binding.state !== 'ACTIVE') throw new DirectoryBindingSuspended(input.bindingId);
      const grant = ports.eligibility.check({ userId: binding.userId, bindingId: binding.bindingId });
      if (!grant.eligible) throw new DirectorySyncNotAuthorized(input.bindingId);
      const active = this.repository.findActiveDirectoryScan(binding.bindingId);
      if (active !== null) return active;
      const nowMs = Date.now();
      const nextGeneration = binding.scanGeneration + 1;
      if (!this.repository.bumpDirectoryScanGeneration(binding.bindingId, nextGeneration, nowMs)) {
        throw new SourceEvidenceStateCorrupt();
      }
      const operation: DirectoryScanOperationRecord = {
        operationId: randomUUID(),
        bindingId: binding.bindingId,
        scanGeneration: nextGeneration,
        state: 'PENDING',
        claimToken: null,
        leaseUntilMs: null,
        attemptCount: 0,
        nextRetryAtMs: null,
        rootDev: binding.rootDev,
        rootIno: binding.rootIno,
        authorizationGeneration: grant.generation,
        parserFingerprint: directoryParserFingerprint(),
        deadlineAtMs: nowMs + DIRECTORY_SCAN_DEADLINE_MS,
        counts: { new: 0, changed: 0, moved: 0, missing: 0, unsupported: 0, gap: 0 },
        lastErrorCode: null,
        startedAtMs: null,
        finishedAtMs: null,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      };
      this.repository.insertDirectoryScanOperation(operation);
      return operation;
    });
  }

  claimDue(nowMs: number, limit: number): readonly OwnerWorkClaim[] {
    const ports = this.requireAttached();
    return this.repository.claimDueDirectoryScans(nowMs, limit, ports.claimLeaseMs).map((claim) => ({
      ownerId: this.participantId,
      workId: claim.operationId,
      claimToken: claim.claimToken,
      leaseUntilMs: claim.leaseUntilMs,
      deadlineMs: Math.min(claim.leaseUntilMs, claim.deadlineAtMs),
    }));
  }

  renewClaim(claim: OwnerWorkClaim, leaseUntilMs: number): boolean {
    return this.repository.renewDirectoryScanClaim(claim.claimToken, leaseUntilMs, Date.now());
  }

  async executeClaim(claim: OwnerWorkClaim, signal: AbortSignal): Promise<void> {
    const ports = this.requireAttached();
    const operation = this.repository.claimedDirectoryScan(claim.claimToken);
    if (operation === null) throw new SourceEvidenceStateCorrupt();
    this.repository.beginDirectoryScanExecution(operation.operationId, Date.now());
    // Only the database token grants ownership. This timestamp schedules a
    // renewal; every other checkpoint still verifies the current token.
    let renewAtMs = claim.leaseUntilMs - Math.floor(ports.claimLeaseMs / 2);
    const checkpoint = (): void => {
      signal.throwIfAborted();
      const nowMs = Date.now();
      if (nowMs >= renewAtMs) {
        if (!this.repository.renewDirectoryScanClaim(claim.claimToken, nowMs + ports.claimLeaseMs, nowMs)) throw new Error('DIRECTORY_SCAN_CLAIM_LOST');
        renewAtMs = nowMs + Math.max(1, Math.floor(ports.claimLeaseMs / 2));
      } else if (!this.repository.isDirectoryScanClaimCurrent(operation.operationId, claim.claimToken)) throw new Error('DIRECTORY_SCAN_CLAIM_LOST');
    };
    await runDirectoryReconcile(
      {
        repository: this.repository,
        fileCommits: this.fileCommits,
        ports,
        checkpoint,
      },
      operation,
      claim.claimToken,
      signal,
    );
  }

  failClaim(claim: OwnerWorkClaim, failure: OwnerWorkFailure): void {
    const ports = this.requireAttached();
    const work = this.repository.claimedDirectoryScan(claim.claimToken);
    if (work === null) return;
    const attempts = work.attemptCount + 1;
    const terminal = attempts >= ports.retryPolicy.maxAttempts;
    const failedAtMs = Date.now();
    this.repository.failDirectoryScanClaim(claim.claimToken, {
      errorCode: failure.errorCode,
      nextRetryAtMs: terminal ? null : failedAtMs + ports.retryPolicy.delayMs(attempts, work.operationId),
      terminal,
      failedAtMs,
    });
  }

  recoverExpiredClaims(nowMs: number): number {
    return this.repository.recoverExpiredDirectoryScanClaims(nowMs);
  }

  private requireAttached(): DirectorySyncPorts {
    if (this.ports === null) throw new Error('directory sync ports are not attached');
    return this.ports;
  }
}
