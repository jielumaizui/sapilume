import { join } from 'node:path';
import {
  DIRECTORY_SCAN_ERROR_DEADLINE,
  DIRECTORY_SCAN_ERROR_ENTRY_DRIFT,
  DIRECTORY_SCAN_ERROR_ENUMERATION,
  DIRECTORY_SCAN_ERROR_PARSER_FINGERPRINT,
  DIRECTORY_SCAN_ERROR_ROOT_UNAVAILABLE,
  type DirectoryEntryIdentityQuality,
  type DirectoryEntryRecord,
  type DirectoryFileCommitPort,
  type DirectoryReconcileEntry,
  type DirectoryScanCounts,
  type DirectoryScanOperationRecord,
  type DirectorySyncPorts,
} from './source-directory-contract.js';
import { enumerateDirectory, type ObservedFile } from './source-directory-scan-fs.js';
import type { SourceEvidenceRepository } from './source-evidence-persistence-contract.js';
import {
  SourceEvidenceStateCorrupt,
  SourceFileImportConflict,
  SourceFileImportDeleted,
  SourceFileImportInvalid,
  SourceFileImportUnsupported,
  SourceFileParserUnavailable,
  SourceFileParseTimeout,
  SourceFileRevisionConflict,
  sourceDigest,
  stableOriginKey,
} from './source-evidence-values.js';
import { directoryParserFingerprint, SOURCE_IMPORT_FORMATS } from './source-import-formats.js';

type MutableCounts = { -readonly [K in keyof DirectoryScanCounts]: number };

const DIRECTORY_RECONCILE_ENTRY_PAGE_SIZE = 256;

function formatForPath(relativePath: string) {
  const extension = /\.([a-z0-9]+)$/i.exec(relativePath.split('/').pop() ?? '')?.[1]?.toLowerCase();
  return extension === undefined ? undefined : SOURCE_IMPORT_FORMATS.find((candidate) => candidate.fileExtension === extension);
}

export interface DirectoryReconcileContext {
  readonly repository: SourceEvidenceRepository;
  readonly fileCommits: DirectoryFileCommitPort;
  readonly ports: DirectorySyncPorts;
  renew(claimToken: string): void;
}

interface DirectoryReceiptInput {
  readonly relativePath: string;
  readonly outcome: DirectoryEntryRecord['lastOutcome'];
  readonly sourceId: string | null;
  readonly quality: DirectoryEntryIdentityQuality;
  readonly file: ObservedFile | null;
  readonly contentSha256: string | null;
}

function createDirectoryReceiptRecorder(repository: SourceEvidenceRepository, bindingId: string, scanGeneration: number) {
  return (input: DirectoryReceiptInput): void => {
    repository.upsertDirectoryEntry({
      bindingId,
      relativePath: input.relativePath,
      identityQuality: input.quality,
      entryDev: input.file?.dev ?? null,
      entryIno: input.file?.ino ?? null,
      byteLength: input.file?.byteLength ?? null,
      mtimeNs: input.file?.mtimeNs ?? null,
      contentSha256: input.contentSha256,
      sourceId: input.sourceId,
      lastOutcome: input.outcome,
      lastScanGeneration: scanGeneration,
      updatedAtMs: Date.now(),
    });
  };
}

/**
 * The one reconcile execution of a claimed scan: enumerates the frozen root,
 * classifies every observed and prior entry into the seven outcomes and
 * commits them through the two-phase FILE owner seam. Every entry commit
 * (creation, move, deletion) rechecks the frozen authorization generation;
 * any BLOCKING_GAP suppresses the completion cursor and all MISSING deletes.
 */
export async function runDirectoryReconcile(
  context: DirectoryReconcileContext,
  operation: DirectoryScanOperationRecord,
  claimToken: string,
  signal: AbortSignal,
): Promise<void> {
  const { repository, fileCommits, ports } = context;
  const binding = repository.findDirectoryBinding(operation.bindingId);
  if (binding === null) throw new SourceEvidenceStateCorrupt();
  const counts: MutableCounts = { new: 0, changed: 0, moved: 0, missing: 0, unsupported: 0, gap: 0 };
  let lastErrorCode: string | null = null;

  const finish = (state: 'COMPLETED' | 'COMPLETED_WITH_GAPS' | 'REVOKED'): void => {
    repository.completeDirectoryScan(claimToken, {
      state,
      counts,
      lastErrorCode,
      finishedAtMs: Date.now(),
    });
  };
  const revoked = (): boolean => {
    const grant = ports.eligibility.check({ userId: binding.userId, bindingId: binding.bindingId });
    return !grant.eligible || grant.generation !== operation.authorizationGeneration;
  };
  const finishGap = (errorCode: string): void => {
    counts.gap += 1;
    lastErrorCode = errorCode;
    finish('COMPLETED_WITH_GAPS');
  };
  const authorizeNextEffect = (): boolean => {
    signal.throwIfAborted();
    if (Date.now() > operation.deadlineAtMs) {
      finishGap(DIRECTORY_SCAN_ERROR_DEADLINE);
      return false;
    }
    if (revoked()) {
      finish('REVOKED');
      return false;
    }
    return true;
  };

  // A lost or replaced root suspends the binding (owner rule, not a second
  // permission) and ends the scan as one blocking gap: nothing was observed,
  // so nothing may be deleted.
  const rootStats = await ports.rootRead.read(binding.rootPath);
  if (
    rootStats.kind !== 'DIRECTORY' ||
    (operation.rootDev !== null && rootStats.dev !== operation.rootDev) ||
    (operation.rootIno !== null && rootStats.ino !== operation.rootIno)
  ) {
    repository.transact(() => {
      repository.updateDirectoryBindingState(binding.bindingId, 'SUSPENDED', Date.now());
      finishGap(DIRECTORY_SCAN_ERROR_ROOT_UNAVAILABLE);
    });
    return;
  }

  // The frozen parser fingerprint is a real fence: a format-truth change
  // between request and execution voids the whole ScanCut, never one entry.
  if (directoryParserFingerprint() !== operation.parserFingerprint) {
    finishGap(DIRECTORY_SCAN_ERROR_PARSER_FINGERPRINT);
    return;
  }

  const observed = await enumerateDirectory(binding.rootPath, operation.deadlineAtMs, rootStats.dev, rootStats.ino, signal);
  const observedFileByPath = new Map(observed.files.map((file) => [file.relativePath, file] as const));
  const observedPaths = new Set([...observedFileByPath.keys(), ...observed.unsupported, ...observed.gaps]);
  const priorByPath = new Map<string, DirectoryReconcileEntry>();
  const priorByInode = new Map<string, DirectoryReconcileEntry>();
  const activeMissingPriors: DirectoryReconcileEntry[] = [];
  let afterRelativePath: string | null = null;
  for (;;) {
    signal.throwIfAborted();
    if (Date.now() > operation.deadlineAtMs) {
      finishGap(DIRECTORY_SCAN_ERROR_DEADLINE);
      return;
    }
    const page = repository.listDirectoryReconcileEntriesPage({
      bindingId: binding.bindingId,
      afterRelativePath,
      limit: DIRECTORY_RECONCILE_ENTRY_PAGE_SIZE,
    });
    signal.throwIfAborted();
    if (page.length === 0) break;
    const last = page.at(-1)!;
    if (afterRelativePath !== null && Buffer.compare(Buffer.from(last.relativePath), Buffer.from(afterRelativePath)) <= 0) {
      throw new SourceEvidenceStateCorrupt();
    }
    afterRelativePath = last.relativePath;
    for (const prior of page) {
      if (observedPaths.has(prior.relativePath)) {
        priorByPath.set(prior.relativePath, prior);
      } else if (prior.sourceId === null) {
        // Source-less unsupported/gap history has no durable Source semantics.
        repository.deleteDirectoryEntry(binding.bindingId, prior.relativePath);
      } else if (prior.activeSourceGeneration !== null) {
        activeMissingPriors.push(prior);
        if (prior.entryDev !== null && prior.entryIno !== null) {
          priorByInode.set(`${prior.entryDev}:${prior.entryIno}`, prior);
        }
      }
    }
    context.renew(claimToken);
    if (page.length < DIRECTORY_RECONCILE_ENTRY_PAGE_SIZE) break;
  }
  const consumedPriors = new Set<string>();
  const maxBytes = fileCommits.fileMaxSizeBytes();
  // Non-file observations (symlinks, sockets, unreadable paths) still occupy
  // their receipt key: their prior rows are neither stale nor MISSING.
  const observedNonFilePaths = new Set([...observed.unsupported, ...observed.gaps]);

  interface ChangePlan {
    readonly file: ObservedFile;
    readonly sourceId: string | null;
    readonly quality: DirectoryEntryIdentityQuality;
    readonly movedFrom: DirectoryEntryRecord | null;
  }
  const creations: ChangePlan[] = [];
  const moves: Array<{ file: ObservedFile; prior: DirectoryEntryRecord }> = [];
  const unsupportedPaths: string[] = [...observed.unsupported];
  const missingCandidates: DirectoryReconcileEntry[] = [];

  for (const file of observed.files) {
    const format = formatForPath(file.relativePath);
    const tooLarge = file.byteLength > maxBytes;
    const prior = priorByPath.get(file.relativePath);
    if (prior !== undefined && prior.sourceId !== null) {
      if (prior.activeSourceGeneration !== null) {
        const identityMatch = prior.entryIno !== null && file.ino === prior.entryIno && file.dev === prior.entryDev;
        const metadataSame = prior.byteLength === file.byteLength && prior.mtimeNs === file.mtimeNs;
        if (format === undefined || tooLarge) {
          unsupportedPaths.push(file.relativePath);
        } else if (identityMatch && metadataSame) {
          // UNCHANGED: identity, length and mtime_ns all match, so no byte is
          // re-read and no hash is recomputed (the hash boundary is the
          // metadata match; content_sha256 is only written at commit time).
        } else {
          creations.push({
            file,
            sourceId: prior.sourceId,
            quality: identityMatch ? prior.identityQuality : 'PATH_SCOPED',
            movedFrom: null,
          });
        }
        continue;
      }
      // A prior whose Source already left ACTIVE keeps its receipt untouched;
      // the observed file is classified below as a fresh observation.
      creations.push({ file, sourceId: null, quality: 'STABLE', movedFrom: null });
      continue;
    }
    if (
      prior !== undefined &&
      prior.sourceId === null &&
      prior.lastOutcome === 'TERMINAL_UNSUPPORTED' &&
      (format === undefined || tooLarge) &&
      prior.byteLength === file.byteLength &&
      prior.mtimeNs === file.mtimeNs
    ) {
      // Still terminally unsupported with identical metadata: counted, not rewritten.
      counts.unsupported += 1;
      continue;
    }
    const moveSource = priorByInode.get(`${file.dev}:${file.ino}`);
    if (moveSource !== undefined && !consumedPriors.has(moveSource.relativePath) && format !== undefined && !tooLarge) {
      consumedPriors.add(moveSource.relativePath);
      const metadataSame = moveSource.byteLength === file.byteLength && moveSource.mtimeNs === file.mtimeNs;
      if (metadataSame) {
        moves.push({ file, prior: moveSource });
      } else {
        // Rename plus modification: the inode alone binds the identity (size
        // and mtime_ns differ by definition here, which is exactly why this
        // is CHANGED and not MOVED); the commit CAS on
        // expectedSourceRevisionId and the fresh receipt metadata are the
        // written defense line.
        creations.push({ file, sourceId: moveSource.sourceId, quality: 'STABLE', movedFrom: moveSource });
      }
      continue;
    }
    if (format === undefined || tooLarge) {
      unsupportedPaths.push(file.relativePath);
      continue;
    }
    creations.push({ file, sourceId: null, quality: 'STABLE', movedFrom: null });
  }

  for (const prior of activeMissingPriors) {
    if (!consumedPriors.has(prior.relativePath) && !observedNonFilePaths.has(prior.relativePath)) missingCandidates.push(prior);
  }

  const recordReceipt = createDirectoryReceiptRecorder(repository, binding.bindingId, operation.scanGeneration);

  for (const gapPath of observed.gaps) {
    recordReceipt({
      relativePath: gapPath,
      outcome: 'BLOCKING_GAP',
      sourceId: priorByPath.get(gapPath)?.sourceId ?? null,
      quality: 'UNAVAILABLE',
      file: null,
      contentSha256: null,
    });
  }
  counts.gap += observed.gaps.length;
  if (observed.gaps.length > 0) lastErrorCode = DIRECTORY_SCAN_ERROR_ENUMERATION;

  counts.unsupported += observed.foldDuplicates;
  for (const unsupportedPath of unsupportedPaths) {
    const prior = priorByPath.get(unsupportedPath);
    const file = observedFileByPath.get(unsupportedPath);
    if (
      prior?.lastOutcome === 'TERMINAL_UNSUPPORTED' &&
      (file === undefined ? prior.byteLength === null && prior.mtimeNs === null : prior.byteLength === file.byteLength && prior.mtimeNs === file.mtimeNs)
    ) {
      // Identical unsupported observation: counted, not rewritten.
      counts.unsupported += 1;
      continue;
    }
    recordReceipt({
      relativePath: unsupportedPath,
      outcome: 'TERMINAL_UNSUPPORTED',
      sourceId: prior?.sourceId ?? null,
      quality: 'UNAVAILABLE',
      file: file ?? null,
      contentSha256: null,
    });
    counts.unsupported += 1;
  }

  for (const move of moves) {
    signal.throwIfAborted();
    if (Date.now() > operation.deadlineAtMs) {
      finishGap(DIRECTORY_SCAN_ERROR_DEADLINE);
      return;
    }
    // Every entry commit rechecks the frozen authorization generation;
    // revocation ends the whole operation as REVOKED with zero further writes.
    if (revoked()) {
      finish('REVOKED');
      return;
    }
    repository.transact(() => {
      const organization = repository.findSourceOrganization(move.prior.sourceId!);
      if (organization !== null) {
        // MOVED changes only organization/path facts; Source, SourceRevision
        // and EvidenceSpan identities are untouched.
        repository.saveSourceOrganization({
          sourceId: move.prior.sourceId!,
          displayName: organization.displayName,
          folderId: organization.folderId,
          observedPathHint: move.file.relativePath,
          expectedOrganizationRevision: organization.organizationRevision,
        });
      }
      repository.deleteDirectoryEntry(binding.bindingId, move.prior.relativePath);
      recordReceipt({
        relativePath: move.file.relativePath,
        outcome: 'MOVED_COMMITTED',
        sourceId: move.prior.sourceId,
        quality: 'STABLE',
        file: move.file,
        contentSha256: move.prior.contentSha256,
      });
    });
    counts.moved += 1;
    context.renew(claimToken);
  }

  for (const plan of creations) {
    signal.throwIfAborted();
    if (Date.now() > operation.deadlineAtMs) {
      finishGap(DIRECTORY_SCAN_ERROR_DEADLINE);
      return;
    }
    // Revocation is prospective: entries already committed stay committed,
    // but no new entry commit starts once the frozen generation moved.
    if (revoked()) {
      finish('REVOKED');
      return;
    }
    const absolutePath = join(binding.rootPath, ...plan.file.rawSegments);
    const read = await ports.fileRead.read({
      absolutePath,
      dev: plan.file.dev,
      ino: plan.file.ino,
      byteLength: plan.file.byteLength,
      mtimeNs: plan.file.mtimeNs,
      ctimeNs: plan.file.ctimeNs,
      deadlineAtMs: operation.deadlineAtMs,
      signal,
    });
    if (!authorizeNextEffect()) return;
    if (read.kind === 'DEADLINE') {
      finishGap(DIRECTORY_SCAN_ERROR_DEADLINE);
      return;
    }
    if (read.kind === 'ENTRY_DRIFT') {
      recordReceipt({
        relativePath: plan.file.relativePath,
        outcome: 'BLOCKING_GAP',
        sourceId: plan.sourceId,
        quality: plan.quality,
        file: plan.file,
        contentSha256: null,
      });
      counts.gap += 1;
      lastErrorCode = DIRECTORY_SCAN_ERROR_ENTRY_DRIFT;
      continue;
    }
    if (read.kind === 'UNREADABLE') {
      recordReceipt({
        relativePath: plan.file.relativePath,
        outcome: 'BLOCKING_GAP',
        sourceId: plan.sourceId,
        quality: plan.quality,
        file: plan.file,
        contentSha256: null,
      });
      counts.gap += 1;
      lastErrorCode = DIRECTORY_SCAN_ERROR_ENUMERATION;
      continue;
    }
    const bytes = read.bytes;
    if (bytes.byteLength > maxBytes) {
      recordReceipt({
        relativePath: plan.file.relativePath,
        outcome: 'TERMINAL_UNSUPPORTED',
        sourceId: plan.sourceId,
        quality: 'UNAVAILABLE',
        file: plan.file,
        contentSha256: null,
      });
      counts.unsupported += 1;
      continue;
    }
    const format = formatForPath(plan.file.relativePath);
    if (format === undefined) throw new SourceEvidenceStateCorrupt();
    const baseEntryKey = `inode ${plan.file.dev}:${plan.file.ino}`;
    const leafName = plan.file.relativePath.split('/').pop() ?? plan.file.relativePath;
    let entryKey = baseEntryKey;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const prepared = await fileCommits.prepareFile({
          importRequestId: `directory-scan ${operation.operationId} ${plan.file.relativePath}`,
          fileOriginId: plan.sourceId === null ? `${binding.bindingId}/${entryKey}` : null,
          userId: binding.userId,
          mode: 'IMPORT_ONLY',
          displayName: leafName,
          permissionGeneration: operation.authorizationGeneration,
          fileName: leafName,
          declaredMimeType: format.mediaTypes[0]!,
          originalBytes: bytes,
          target:
            plan.sourceId === null
              ? null
              : {
                  sourceId: plan.sourceId,
                  expectedSourceRevisionId: repository.findLatestRevision(plan.sourceId)?.sourceRevisionId ?? '',
                },
          receivedAtMs: Date.now(),
        });
        if (!authorizeNextEffect()) return;
        const contentSha256 = sourceDigest(bytes);
        repository.transact(() => {
          const committed = fileCommits.commitFile(prepared);
          if (plan.movedFrom !== null) {
            repository.deleteDirectoryEntry(binding.bindingId, plan.movedFrom.relativePath);
          }
          recordReceipt({
            relativePath: plan.file.relativePath,
            outcome: plan.sourceId === null ? 'NEW_COMMITTED' : 'CHANGED_COMMITTED',
            sourceId: committed.sourceId,
            quality: plan.quality,
            file: plan.file,
            contentSha256,
          });
        });
        if (plan.sourceId === null) counts.new += 1;
        else counts.changed += 1;
        break;
      } catch (error) {
        // A deterministic origin can collide with a Source that was already
        // deleted (e.g. a file restored with its old inode after a MISSING
        // deletion). The deletion stands; the reappeared file is a genuine
        // new observation and earns a fresh Source under a revived origin key.
        if (error instanceof SourceFileImportConflict && plan.sourceId === null && attempt === 0) {
          const originOwner = repository.findSourceByStableOrigin({
            userId: binding.userId,
            sourceKind: 'FILE',
            stableOriginKey: stableOriginKey('FILE', [`${binding.bindingId}/${entryKey}`]),
          });
          if (originOwner !== null && originOwner.lifecycleState !== 'ACTIVE') {
            entryKey = `${baseEntryKey} revived ${operation.scanGeneration}`;
            continue;
          }
        }
        if (error instanceof SourceFileImportInvalid || error instanceof SourceFileImportUnsupported) {
          recordReceipt({
            relativePath: plan.file.relativePath,
            outcome: 'TERMINAL_UNSUPPORTED',
            sourceId: plan.sourceId,
            quality: 'UNAVAILABLE',
            file: plan.file,
            contentSha256: null,
          });
          counts.unsupported += 1;
          break;
        }
        if (
          error instanceof SourceFileImportConflict ||
          error instanceof SourceFileRevisionConflict ||
          error instanceof SourceFileParserUnavailable ||
          error instanceof SourceFileParseTimeout ||
          error instanceof SourceFileImportDeleted
        ) {
          recordReceipt({
            relativePath: plan.file.relativePath,
            outcome: 'BLOCKING_GAP',
            sourceId: plan.sourceId,
            quality: plan.quality,
            file: plan.file,
            contentSha256: null,
          });
          counts.gap += 1;
          lastErrorCode = error.code;
          break;
        }
        throw error;
      }
    }
    context.renew(claimToken);
  }

  if (counts.gap === 0 && missingCandidates.length > 0) {
    for (const missing of missingCandidates) {
      signal.throwIfAborted();
      if (Date.now() > operation.deadlineAtMs) {
        finishGap(DIRECTORY_SCAN_ERROR_DEADLINE);
        return;
      }
      // The same frozen authorization gates every deletion commit.
      if (revoked()) {
        finish('REVOKED');
        return;
      }
      // The ScanCut's frozen root identity must hold at every deletion; a
      // mid-scan swapped root invalidates each MISSING observation, so the
      // whole operation degrades without deleting further.
      const rootNow = await ports.rootRead.read(binding.rootPath);
      if (!authorizeNextEffect()) return;
      if (
        rootNow.kind !== 'DIRECTORY' ||
        (operation.rootDev !== null && rootNow.dev !== operation.rootDev) ||
        (operation.rootIno !== null && rootNow.ino !== operation.rootIno)
      ) {
        repository.updateDirectoryBindingState(binding.bindingId, 'SUSPENDED', Date.now());
        finishGap(DIRECTORY_SCAN_ERROR_ROOT_UNAVAILABLE);
        return;
      }
      try {
        ports.deletion.deleteMissingSource({
          sourceId: missing.sourceId!,
          expectedSourceGeneration: missing.activeSourceGeneration!,
        });
        recordReceipt({
          relativePath: missing.relativePath,
          outcome: 'MISSING_OBSERVED',
          sourceId: missing.sourceId,
          quality: missing.identityQuality,
          file: null,
          contentSha256: missing.contentSha256,
        });
        counts.missing += 1;
      } catch (error) {
        recordReceipt({
          relativePath: missing.relativePath,
          outcome: 'BLOCKING_GAP',
          sourceId: missing.sourceId,
          quality: missing.identityQuality,
          file: null,
          contentSha256: missing.contentSha256,
        });
        counts.gap += 1;
        lastErrorCode = error instanceof Error ? error.name : 'DIRECTORY_DELETE_FAILED';
      }
      context.renew(claimToken);
    }
  }

  finish(counts.gap > 0 ? 'COMPLETED_WITH_GAPS' : 'COMPLETED');
}
