import { join } from 'node:path';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { type DirectoryScanHandle, directoryScan } from '../../platform/directory-scan.js';
import { SMB_WITNESS_DIRECTORY } from '../../platform/smb-directory-witness.js';
import {
  DIRECTORY_SCAN_ERROR_DEADLINE,
  DIRECTORY_SCAN_ERROR_ENTRY_DRIFT,
  DIRECTORY_SCAN_ERROR_ENUMERATION,
  type DirectoryEntryIdentityQuality,
  type DirectoryEntryRecord,
  type DirectoryFileCommitPort,
  type DirectoryReconcileEntry,
  type DirectoryScanCounts,
  type DirectoryScanOperationRecord,
  type DirectorySyncPorts,
} from './source-directory-contract.js';
import type { DirectoryScanAnchor } from './source-directory-scan-anchor.js';
import { checkDirectoryWitnesses, openDirectoryReconcileCut } from './source-directory-scan-cut.js';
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
  stableOriginKey,
} from './source-evidence-values.js';
import { SOURCE_IMPORT_FORMATS } from './source-import-formats.js';

type MutableCounts = { -readonly [K in keyof DirectoryScanCounts]: number };

const DIRECTORY_RECONCILE_ENTRY_PAGE_SIZE = 256;

function stableFile(anchor: DirectoryScanAnchor, file: ObservedFile): boolean {
  try {
    const parent = anchor.parent(file.parent);
    const current = directoryScan.stat(parent, file.leaf);
    return (
      current.kind === 'FILE' &&
      String(current.dev) === file.dev &&
      String(current.ino) === file.ino &&
      Number(current.size) === file.byteLength &&
      String(current.mtimeNs) === file.mtimeNs &&
      (file.birthtimeNs === undefined || String(current.birthtimeNs) === file.birthtimeNs) &&
      anchor.valid()
    );
  } catch {
    return false;
  }
}

function formatForPath(relativePath: string) {
  const extension = /\.([a-z0-9]+)$/i.exec(relativePath.split('/').pop() ?? '')?.[1]?.toLowerCase();
  return extension === undefined ? undefined : SOURCE_IMPORT_FORMATS.find((candidate) => candidate.fileExtension === extension);
}

export interface DirectoryReconcileContext {
  readonly repository: SourceEvidenceRepository;
  readonly fileCommits: DirectoryFileCommitPort;
  readonly ports: DirectorySyncPorts;
  checkpoint(): void;
}

type DirectoryReceiptInput =
  | { readonly relativePath: string; readonly outcome: 'BLOCKING_GAP'; readonly prior: DirectoryEntryRecord | undefined }
  | {
      readonly relativePath: string;
      readonly outcome: Exclude<DirectoryEntryRecord['lastOutcome'], 'BLOCKING_GAP'>;
      readonly sourceId: string | null;
      readonly quality: DirectoryEntryIdentityQuality;
      readonly file: ObservedFile | null;
      readonly contentSha256: string | null;
    };

function createDirectoryReceiptRecorder(
  repository: SourceEvidenceRepository,
  bindingId: string,
  scanGeneration: number,
  witnesses: ReadonlyMap<string, string>,
) {
  return (input: DirectoryReceiptInput): void => {
    // A failed observation updates the attempt outcome, never the last known
    // identity/content or a Source association that has not committed here.
    const facts =
      input.outcome === 'BLOCKING_GAP'
        ? input.prior
        : {
            identityQuality: input.quality,
            entryDev: input.file?.dev ?? null,
            entryIno: input.file?.ino ?? null,
            smbObjectWitness: input.file === null ? null : (witnesses.get(input.relativePath) ?? null),
            byteLength: input.file?.byteLength ?? null,
            mtimeNs: input.file?.mtimeNs ?? null,
            contentSha256: input.contentSha256,
            sourceId: input.sourceId,
          };
    repository.upsertDirectoryEntry({
      bindingId,
      relativePath: input.relativePath,
      identityQuality: facts?.identityQuality ?? 'UNAVAILABLE',
      entryDev: facts?.entryDev ?? null,
      entryIno: facts?.entryIno ?? null,
      smbObjectWitness: facts?.smbObjectWitness ?? null,
      byteLength: facts?.byteLength ?? null,
      mtimeNs: facts?.mtimeNs ?? null,
      contentSha256: facts?.contentSha256 ?? null,
      sourceId: facts?.sourceId ?? null,
      lastOutcome: input.outcome,
      lastScanGeneration: scanGeneration,
      updatedAtMs: Date.now(),
    });
  };
}

function recordUnsupportedEntry(
  unsupportedPath: string,
  prior: DirectoryEntryRecord | undefined,
  file: ObservedFile | undefined,
  recordReceipt: (input: DirectoryReceiptInput) => void,
): void {
  if (
    prior?.lastOutcome === 'TERMINAL_UNSUPPORTED' &&
    (file === undefined ? prior.byteLength === null && prior.mtimeNs === null : prior.byteLength === file.byteLength && prior.mtimeNs === file.mtimeNs)
  ) {
    // Identical unsupported observation: counted, not rewritten.
    return;
  }
  recordReceipt({
    relativePath: unsupportedPath,
    outcome: 'TERMINAL_UNSUPPORTED',
    sourceId: prior?.sourceId ?? null,
    quality: 'UNAVAILABLE',
    file: file ?? null,
    contentSha256: null,
  });
}

function commitObservedMove(
  repository: SourceEvidenceRepository,
  bindingId: string,
  move: { file: ObservedFile; prior: DirectoryEntryRecord; unsupported: boolean },
  recordReceipt: (input: DirectoryReceiptInput) => void,
): void {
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
    repository.deleteDirectoryEntry(bindingId, move.prior.relativePath);
    recordReceipt({
      relativePath: move.file.relativePath,
      outcome: move.unsupported ? 'TERMINAL_UNSUPPORTED' : 'MOVED_COMMITTED',
      sourceId: move.prior.sourceId,
      quality: move.unsupported ? 'UNAVAILABLE' : 'STABLE',
      file: move.file,
      contentSha256: move.unsupported ? null : move.prior.contentSha256,
    });
  });
}

function observationIdentity(file: ObservedFile, witnesses: ReadonlyMap<string, string>): string {
  const witness = witnesses.get(file.relativePath);
  return witness === undefined ? `${file.dev}:${file.ino}` : `smb:${witness}`;
}

function receiptIdentity(entry: DirectoryEntryRecord, smb: boolean): string | null {
  if (smb && entry.smbObjectWitness != null) return `smb:${entry.smbObjectWitness}`;
  return entry.entryDev === null || entry.entryIno === null ? null : `${entry.entryDev}:${entry.entryIno}`;
}

async function loadDirectoryPriors(input: {
  readonly context: DirectoryReconcileContext;
  readonly bindingId: string;
  readonly deadlineAtMs: number;
  readonly signal: AbortSignal;
  readonly observedFileByPath: ReadonlyMap<string, ObservedFile>;
  readonly observedNonFilePaths: ReadonlySet<string>;
  readonly hardlinkWinners: ReadonlyMap<string, ObservedFile>;
  readonly witnesses: ReadonlyMap<string, string>;
  readonly smb: boolean;
}) {
  const { context, signal, observedFileByPath, observedNonFilePaths } = input;
  const { repository } = context;
  const priorByPath = new Map<string, DirectoryReconcileEntry>();
  const priorByInode = new Map<string, DirectoryReconcileEntry>();
  const replacements = new Set<string>();
  const displacedByIdentity = new Map<string, DirectoryReconcileEntry>();
  const activeMissingPriors: DirectoryReconcileEntry[] = [];
  const sourceLessReceiptPaths: string[] = [];
  const observedKey = (file: ObservedFile) => observationIdentity(file, input.witnesses);
  let afterRelativePath: string | null = null;
  for (;;) {
    context.checkpoint();
    signal.throwIfAborted();
    if (Date.now() > input.deadlineAtMs) {
      return null;
    }
    const page = repository.listDirectoryReconcileEntriesPage({
      bindingId: input.bindingId,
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
      const priorKey = receiptIdentity(prior, input.smb);
      const occupant = observedFileByPath.get(prior.relativePath);
      if (occupant !== undefined || observedNonFilePaths.has(prior.relativePath)) {
        if (prior.activeSourceGeneration !== null && priorKey !== null && occupant !== undefined && priorKey !== observedKey(occupant)) {
          displacedByIdentity.set(priorKey, prior);
        }
        const winner = input.hardlinkWinners.get(prior.relativePath);
        if (winner !== undefined && prior.activeSourceGeneration !== null && priorKey === observedKey(winner)) {
          // A previously leading hardlink now sorts after another link to the same file.
          // Transfer the Source before publishing its old receipt as a source-less tail.
          displacedByIdentity.set(priorKey, prior);
        }
        priorByPath.set(prior.relativePath, prior);
      } else if (prior.sourceId === null) {
        // Loading history is read-only. Even source-less receipts must survive
        // incomplete observations, revoked authorization and expired claims.
        sourceLessReceiptPaths.push(prior.relativePath);
      } else if (prior.activeSourceGeneration !== null) {
        activeMissingPriors.push(prior);
        if (priorKey !== null) priorByInode.set(priorKey, prior);
      }
    }
    context.checkpoint();
    if (page.length < DIRECTORY_RECONCILE_ENTRY_PAGE_SIZE) break;
    await yieldToEventLoop();
  }
  // A new occupant at the old name cannot claim a Source whose original
  // identity was seen at another unclaimed destination in the same scan.
  if (displacedByIdentity.size > 0)
    for (const file of observedFileByPath.values()) {
      const key = observedKey(file);
      const original = displacedByIdentity.get(key);
      if (original === undefined || priorByPath.get(file.relativePath)?.sourceId != null) continue;
      if (priorByInode.has(key)) continue;
      const occupant = observedFileByPath.get(original.relativePath);
      if (occupant !== undefined) {
        const occupantKey = observedKey(occupant);
        if (priorByInode.has(occupantKey) || displacedByIdentity.has(occupantKey)) continue;
      }
      priorByInode.set(key, original);
      replacements.add(original.relativePath);
    }
  return { priorByPath, priorByInode, activeMissingPriors, sourceLessReceiptPaths, replacements };
}

/**
 * The one reconcile execution of a claimed scan: enumerates the frozen root,
 * classifies every observed and prior entry into the seven outcomes and
 * commits them through the two-phase FILE owner seam. Every entry commit
 * (creation, move, deletion) rechecks the frozen authorization generation;
 * An unresolved gap suppresses completion and local missing-file inference.
 * A configured SMB provider can certify the last unlink of one observed object
 * independently of unrelated gaps in the live namespace.
 * Witness drift still delegates root suspension and revocation to the root owner.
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
    context.checkpoint();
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
    context.checkpoint();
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

  const cut = await openDirectoryReconcileCut({
    binding,
    operation,
    repository,
    rootRead: ports.rootRead,
    signal,
    checkpoint: context.checkpoint,
    authorizeNextEffect,
    finishGap,
  });
  if (cut === null) return;
  const { rootStats, mount, smb, authorizeMissingRoot } = cut;
  const observed = await enumerateDirectory(
    binding.rootPath,
    operation.deadlineAtMs,
    rootStats.dev,
    rootStats.ino,
    signal,
    context.checkpoint,
    smb === null ? undefined : SMB_WITNESS_DIRECTORY,
  );
  const anchor = observed.anchor;
  if (anchor === null) {
    finishGap(DIRECTORY_SCAN_ERROR_ENUMERATION);
    return;
  }
  try {
    context.checkpoint();
    const links = await anchor.checkLinks(authorizeNextEffect);
    if (links === 'CHANGED' && (await authorizeMissingRoot())) finishGap(DIRECTORY_SCAN_ERROR_ENTRY_DRIFT);
    if (links !== 'UNCHANGED') return;
    const observedFileByPath = new Map(observed.files.map((file) => [file.relativePath, file] as const));
    // Non-file observations also occupy their receipt key; they are never MISSING.
    const observedNonFilePaths = new Set([...observed.unsupported, ...observed.gaps]);
    let witnesses: ReadonlyMap<string, string> = new Map();
    if (smb !== null && observed.files.length > 0) {
      if (!authorizeNextEffect()) return;
      try {
        witnesses = await smb.observe(observed.files, anchor);
      } catch {
        signal.throwIfAborted();
        counts.gap += 1;
        lastErrorCode = DIRECTORY_SCAN_ERROR_ENTRY_DRIFT;
      }
    }
    const priors = await loadDirectoryPriors({
      context,
      bindingId: binding.bindingId,
      deadlineAtMs: operation.deadlineAtMs,
      signal,
      observedFileByPath,
      observedNonFilePaths,
      hardlinkWinners: observed.hardlinkWinners,
      witnesses,
      smb: smb !== null,
    });
    context.checkpoint();
    if (priors === null) {
      finishGap(DIRECTORY_SCAN_ERROR_DEADLINE);
      return;
    }
    const { priorByPath, priorByInode, activeMissingPriors, sourceLessReceiptPaths, replacements } = priors;
    const consumedPriors = new Set<string>();
    const maxBytes = fileCommits.fileMaxSizeBytes();
    const relocated = new Set<string>();

    interface ChangePlan {
      readonly file: ObservedFile;
      readonly sourceId: string | null;
      readonly quality: DirectoryEntryIdentityQuality;
      readonly movedFrom: DirectoryEntryRecord | null;
    }
    const creations: ChangePlan[] = [];
    const moves: Array<{ file: ObservedFile; prior: DirectoryEntryRecord; unsupported: boolean }> = [];
    const unsupportedPaths: string[] = [...observed.unsupported];
    const missingCandidates: DirectoryReconcileEntry[] = [];

    for (const file of observed.files) {
      const prior = replacements.has(file.relativePath) ? undefined : priorByPath.get(file.relativePath);
      const moveSource =
        prior === undefined || prior.sourceId === null || prior.lastOutcome === 'BLOCKING_GAP'
          ? priorByInode.get(observationIdentity(file, witnesses))
          : undefined;
      // Older failed rename receipts may already associate both paths with the
      // same Source. Finish that move through its original committed path.
      const recoveringMove = prior?.lastOutcome === 'BLOCKING_GAP' && prior.sourceId !== null && moveSource?.sourceId === prior.sourceId;
      const format = formatForPath(file.relativePath);
      const tooLarge = file.byteLength > maxBytes;
      if (format === undefined || tooLarge) {
        // Admission governs content reads, not whether an observed identity
        // exists. Keep a moved Source even when its new body is not admitted.
        if ((prior === undefined || prior.sourceId === null || recoveringMove) && moveSource !== undefined && !consumedPriors.has(moveSource.relativePath)) {
          consumedPriors.add(moveSource.relativePath);
          moves.push({ file, prior: moveSource, unsupported: true });
        } else {
          unsupportedPaths.push(file.relativePath);
        }
        continue;
      }
      if (prior !== undefined && prior.sourceId !== null && !recoveringMove) {
        if (prior.activeSourceGeneration !== null) {
          const identityMatch =
            smb !== null && prior.smbObjectWitness != null
              ? prior.smbObjectWitness === witnesses.get(file.relativePath)
              : prior.entryIno !== null && file.ino === prior.entryIno && file.dev === prior.entryDev;
          const metadataSame = prior.byteLength === file.byteLength && prior.mtimeNs === file.mtimeNs;
          if (identityMatch && metadataSame && prior.contentSha256 !== null && prior.lastOutcome !== 'BLOCKING_GAP') {
            // Only committed content with no unresolved gap can reuse an
            // identity/length/mtime_ns match without reading and hashing again.
            const witness = witnesses.get(file.relativePath);
            if (witness !== undefined && witness !== prior.smbObjectWitness) {
              if (!authorizeNextEffect()) return;
              if (stableFile(anchor, file)) repository.upsertDirectoryEntry({ ...prior, smbObjectWitness: witness });
            }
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
        // The prior Source stays retired; an admitted reappearance gets a new Source.
        creations.push({ file, sourceId: null, quality: 'STABLE', movedFrom: null });
        continue;
      }
      if (moveSource !== undefined && !consumedPriors.has(moveSource.relativePath)) {
        consumedPriors.add(moveSource.relativePath);
        const metadataSame = moveSource.byteLength === file.byteLength && moveSource.mtimeNs === file.mtimeNs;
        if (metadataSame && moveSource.contentSha256 !== null && moveSource.lastOutcome !== 'BLOCKING_GAP' && prior?.lastOutcome !== 'BLOCKING_GAP') {
          moves.push({ file, prior: moveSource, unsupported: false });
        } else {
          // A rename with changed or unconfirmed content keeps its Source,
          // but must read/prepare again and commit under the revision CAS.
          creations.push({ file, sourceId: moveSource.sourceId, quality: 'STABLE', movedFrom: moveSource });
        }
        continue;
      }
      creations.push({ file, sourceId: null, quality: 'STABLE', movedFrom: null });
    }

    // Assigning a new inode to an existing Source relies on the original not
    // having moved elsewhere in this cut. Check before publishing its revision.
    if (creations.some((plan) => plan.quality === 'PATH_SCOPED')) {
      const result = await checkDirectoryWitnesses(anchor, anchor.generationWitnesses(), authorizeNextEffect);
      if (result === 'CHANGED' && (await authorizeMissingRoot())) finishGap(DIRECTORY_SCAN_ERROR_ENTRY_DRIFT);
      if (result !== 'UNCHANGED') return;
    }

    for (const prior of activeMissingPriors) {
      if (!consumedPriors.has(prior.relativePath) && !observedNonFilePaths.has(prior.relativePath)) missingCandidates.push(prior);
    }

    const recordReceipt = createDirectoryReceiptRecorder(repository, binding.bindingId, operation.scanGeneration, witnesses);
    const retainedPrior = (path: string) => (relocated.has(path) ? undefined : priorByPath.get(path));
    const recordFileGap = (file: ObservedFile, code: string): void => {
      recordReceipt({ relativePath: file.relativePath, outcome: 'BLOCKING_GAP', prior: retainedPrior(file.relativePath) });
      counts.gap += 1;
      lastErrorCode = code;
    };

    for (const gapPath of observed.gaps) {
      recordReceipt({
        relativePath: gapPath,
        outcome: 'BLOCKING_GAP',
        prior: priorByPath.get(gapPath),
      });
    }
    counts.gap += observed.gaps.length;
    if (observed.gaps.length > 0) lastErrorCode = DIRECTORY_SCAN_ERROR_ENUMERATION;

    counts.unsupported += observed.foldDuplicates;
    const recordUnsupported = (path: string): void => {
      recordUnsupportedEntry(path, retainedPrior(path), observedFileByPath.get(path), recordReceipt);
      counts.unsupported += 1;
    };
    for (const unsupportedPath of unsupportedPaths) {
      if (!replacements.has(unsupportedPath)) recordUnsupported(unsupportedPath);
    }

    for (const move of moves) {
      if (!authorizeNextEffect()) return;
      if (!stableFile(anchor, move.file)) {
        recordFileGap(move.file, DIRECTORY_SCAN_ERROR_ENTRY_DRIFT);
        continue;
      }
      commitObservedMove(repository, binding.bindingId, move, recordReceipt);
      if (replacements.has(move.prior.relativePath)) relocated.add(move.prior.relativePath);
      if (move.unsupported) counts.unsupported += 1;
      else counts.moved += 1;
      context.checkpoint();
    }

    const recordRejectedContent = (plan: ChangePlan): void => {
      if (!stableFile(anchor, plan.file)) {
        recordFileGap(plan.file, DIRECTORY_SCAN_ERROR_ENTRY_DRIFT);
        return;
      }
      if (plan.movedFrom === null) {
        recordReceipt({
          relativePath: plan.file.relativePath,
          outcome: 'TERMINAL_UNSUPPORTED',
          sourceId: plan.sourceId,
          quality: 'UNAVAILABLE',
          file: plan.file,
          contentSha256: null,
        });
      } else {
        commitObservedMove(repository, binding.bindingId, { file: plan.file, prior: plan.movedFrom, unsupported: true }, recordReceipt);
        if (replacements.has(plan.movedFrom.relativePath)) relocated.add(plan.movedFrom.relativePath);
      }
      counts.unsupported += 1;
    };

    const orderedCreations =
      replacements.size === 0
        ? creations
        : [...creations.filter((plan) => !replacements.has(plan.file.relativePath)), ...creations.filter((plan) => replacements.has(plan.file.relativePath))];
    for (const plan of orderedCreations) {
      if (replacements.has(plan.file.relativePath) && !relocated.has(plan.file.relativePath)) {
        counts.gap += 1;
        lastErrorCode ??= DIRECTORY_SCAN_ERROR_ENTRY_DRIFT;
        continue;
      }
      if (!authorizeNextEffect()) return;
      let parent: DirectoryScanHandle;
      try {
        parent = anchor.parent(plan.file.parent);
      } catch {
        recordFileGap(plan.file, DIRECTORY_SCAN_ERROR_ENTRY_DRIFT);
        continue;
      }
      const absolutePath = join(parent.path, plan.file.leaf);
      const read = await ports.fileRead.read({
        absolutePath,
        parent,
        leaf: plan.file.leaf,
        dev: plan.file.dev,
        ino: plan.file.ino,
        byteLength: plan.file.byteLength,
        maxBytes,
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
      if (read.kind === 'STABLE' && !anchor.valid()) {
        recordFileGap(plan.file, DIRECTORY_SCAN_ERROR_ENTRY_DRIFT);
        continue;
      }
      if (read.kind === 'ENTRY_DRIFT' || read.kind === 'UNREADABLE') {
        recordFileGap(plan.file, read.kind === 'ENTRY_DRIFT' ? DIRECTORY_SCAN_ERROR_ENTRY_DRIFT : DIRECTORY_SCAN_ERROR_ENUMERATION);
        continue;
      }
      const bytes = read.bytes;
      if (bytes.byteLength > maxBytes) {
        recordRejectedContent(plan);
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
          if (!stableFile(anchor, plan.file)) {
            recordFileGap(plan.file, DIRECTORY_SCAN_ERROR_ENTRY_DRIFT);
            break;
          }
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
              contentSha256: prepared.originalSha256.slice('sha256:'.length),
            });
          });
          if (plan.movedFrom !== null && replacements.has(plan.movedFrom.relativePath)) relocated.add(plan.movedFrom.relativePath);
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
            if (!authorizeNextEffect()) return;
            recordRejectedContent(plan);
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
              prior: retainedPrior(plan.file.relativePath),
            });
            counts.gap += 1;
            lastErrorCode = error.code;
            break;
          }
          throw error;
        }
      }
      context.checkpoint();
    }

    for (const path of unsupportedPaths) {
      if (!replacements.has(path)) continue;
      if (!authorizeNextEffect()) return;
      if (relocated.has(path)) recordUnsupported(path);
      else {
        counts.gap += 1;
        lastErrorCode ??= DIRECTORY_SCAN_ERROR_ENTRY_DRIFT;
      }
    }
    if (counts.gap === 0) {
      const destructiveCleanup = missingCandidates.length > 0 || sourceLessReceiptPaths.length > 0;
      const directories = destructiveCleanup ? anchor.directories.values() : anchor.generationWitnesses();
      const result = await checkDirectoryWitnesses(anchor, directories, authorizeNextEffect);
      if (result === 'CHANGED' && (await authorizeMissingRoot())) finishGap(DIRECTORY_SCAN_ERROR_ENTRY_DRIFT);
      if (result !== 'UNCHANGED') return;
    }

    let provenMissing = missingCandidates;
    if (mount !== null && missingCandidates.length > 0) {
      if (!authorizeNextEffect()) return;
      let deleted: ReadonlySet<string> = new Set();
      try {
        if (smb !== null) deleted = await smb.deleted(missingCandidates);
      } catch {
        signal.throwIfAborted();
      }
      provenMissing = missingCandidates.filter(({ relativePath }) => deleted.has(relativePath));
      if (provenMissing.length !== missingCandidates.length) {
        counts.gap += missingCandidates.length - provenMissing.length;
        lastErrorCode ??= DIRECTORY_SCAN_ERROR_ENTRY_DRIFT;
      }
    }
    if (mount !== null || counts.gap === 0) {
      for (const missing of provenMissing) {
        if (mount === null && counts.gap > 0) break;
        if (!authorizeNextEffect()) return;
        // The ScanCut's frozen root identity must hold at every deletion; a
        // mid-scan swapped root invalidates each MISSING observation, so the
        // whole operation degrades without deleting further.
        if (!(await authorizeMissingRoot())) return;
        try {
          if (mount === null) anchor.assertMissingPathNotReappeared(missing.relativePath);
          else if (!anchor.valid() || directoryScan.smbMount(anchor.parent(anchor.root))?.source !== mount.source) throw new Error('SMB mount root changed');
        } catch {
          finishGap(DIRECTORY_SCAN_ERROR_ENTRY_DRIFT);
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
            prior: missing,
          });
          counts.gap += 1;
          lastErrorCode = error instanceof Error ? error.name : 'DIRECTORY_DELETE_FAILED';
        }
        context.checkpoint();
      }
    }

    // Retire absent entries and recovered directory gaps only after Source
    // deletion have finished without a gap. Keep checks bounded by the existing
    // page size, and recheck claim/permission/deadline at every synchronous write.
    if (counts.gap === 0) {
      for (let index = 0; index < sourceLessReceiptPaths.length; index++) {
        if (!authorizeNextEffect()) return;
        if (index % DIRECTORY_RECONCILE_ENTRY_PAGE_SIZE === 0 && !(await authorizeMissingRoot())) return;
        try {
          anchor.assertSourceLessReceiptCanBePruned(sourceLessReceiptPaths[index]!);
        } catch {
          finishGap(DIRECTORY_SCAN_ERROR_ENTRY_DRIFT);
          return;
        }
        repository.deleteDirectoryEntry(binding.bindingId, sourceLessReceiptPaths[index]!);
        if ((index + 1) % DIRECTORY_RECONCILE_ENTRY_PAGE_SIZE === 0) await yieldToEventLoop();
      }
    }

    finish(counts.gap > 0 ? 'COMPLETED_WITH_GAPS' : 'COMPLETED');
  } finally {
    anchor.close();
  }
}
