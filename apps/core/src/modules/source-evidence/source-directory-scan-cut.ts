import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { directoryScan } from '../../platform/directory-scan.js';
import { openSmbDirectoryWitness } from '../../platform/smb-directory-witness.js';
import {
  DIRECTORY_SCAN_ERROR_ENUMERATION,
  DIRECTORY_SCAN_ERROR_PARSER_FINGERPRINT,
  DIRECTORY_SCAN_ERROR_ROOT_UNAVAILABLE,
  type DirectoryBindingRecord,
  type DirectoryRootReadPort,
  type DirectoryScanOperationRecord,
} from './source-directory-contract.js';
import type { DirectoryScanAnchor, ObservedDirectory } from './source-directory-scan-anchor.js';
import type { SourceEvidenceRepository } from './source-evidence-persistence-contract.js';
import { SourceEvidenceStateCorrupt } from './source-evidence-values.js';
import { directoryParserFingerprint } from './source-import-formats.js';

const WITNESS_CHECK_QUANTUM = 256;

/** Freeze the directory identity under the existing grant, including a certified SMB remount. */
export async function openDirectoryReconcileCut(input: {
  readonly binding: DirectoryBindingRecord;
  readonly operation: DirectoryScanOperationRecord;
  readonly repository: SourceEvidenceRepository;
  readonly rootRead: DirectoryRootReadPort;
  readonly signal: AbortSignal;
  readonly checkpoint: () => void;
  readonly authorizeNextEffect: () => boolean;
  readonly finishGap: (code: string) => void;
}) {
  const { binding, operation, repository, rootRead, signal, checkpoint, authorizeNextEffect, finishGap } = input;
  // A lost or replaced root suspends the binding (owner rule, not a second
  // permission) and ends the scan as one blocking gap: nothing was observed,
  // so nothing may be deleted.
  const rootStats = await rootRead.read(binding.rootPath);
  checkpoint();
  const originalRoot =
    rootStats.kind === 'DIRECTORY' &&
    (operation.rootDev === null || rootStats.dev === operation.rootDev) &&
    (operation.rootIno === null || rootStats.ino === operation.rootIno);
  if (!originalRoot && binding.smbRootIdentity === undefined) {
    repository.transact(() => {
      repository.updateDirectoryBindingState(binding.bindingId, 'SUSPENDED', Date.now());
      finishGap(DIRECTORY_SCAN_ERROR_ROOT_UNAVAILABLE);
    });
    return null;
  }
  if (rootStats.kind !== 'DIRECTORY') {
    finishGap(DIRECTORY_SCAN_ERROR_ROOT_UNAVAILABLE);
    return null;
  }

  const authorizeMissingRoot = async (): Promise<boolean> => {
    const rootNow = await rootRead.read(binding.rootPath);
    if (!authorizeNextEffect()) return false;
    if (rootNow.kind !== 'DIRECTORY' || rootNow.dev !== rootStats.dev || rootNow.ino !== rootStats.ino) {
      if (binding.smbRootIdentity === undefined) repository.updateDirectoryBindingState(binding.bindingId, 'SUSPENDED', Date.now());
      finishGap(DIRECTORY_SCAN_ERROR_ROOT_UNAVAILABLE);
      return false;
    }
    return true;
  };

  // The frozen parser fingerprint is a real fence: a format-truth change
  // between request and execution voids the whole ScanCut, never one entry.
  if (directoryParserFingerprint() !== operation.parserFingerprint) {
    finishGap(DIRECTORY_SCAN_ERROR_PARSER_FINGERPRINT);
    return null;
  }

  let mount: ReturnType<typeof directoryScan.smbMount> = null;
  try {
    if (process.platform === 'darwin') {
      const root = directoryScan.open(binding.rootPath, rootStats.dev, rootStats.ino);
      try {
        mount = directoryScan.smbMount(root);
      } finally {
        directoryScan.close(root);
      }
    }
  } catch {
    finishGap(DIRECTORY_SCAN_ERROR_ENUMERATION);
    return null;
  }
  const smb = mount?.path === binding.rootPath ? openSmbDirectoryWitness(mount.source, binding, operation, rootStats.dev, signal) : null;
  if (binding.smbRootIdentity !== undefined && smb === null) {
    finishGap(DIRECTORY_SCAN_ERROR_ROOT_UNAVAILABLE);
    return null;
  }
  if (smb !== null) {
    if (!authorizeNextEffect()) return null;
    let identity: string;
    try {
      identity = await smb.bind();
    } catch {
      signal.throwIfAborted();
      finishGap(DIRECTORY_SCAN_ERROR_ROOT_UNAVAILABLE);
      return null;
    }
    if (!(await authorizeMissingRoot())) return null;
    if (binding.smbRootIdentity === undefined && !repository.bindDirectorySmbIdentity(binding.bindingId, identity)) {
      throw new SourceEvidenceStateCorrupt();
    }
  }
  return { rootStats, mount, smb, authorizeMissingRoot };
}

export async function checkDirectoryWitnesses(
  anchor: DirectoryScanAnchor,
  directories: Iterable<ObservedDirectory>,
  canContinue: () => boolean,
): Promise<'UNCHANGED' | 'CHANGED' | 'STOPPED'> {
  let checked = 0;
  for (const directory of directories) {
    if (!canContinue()) return 'STOPPED';
    try {
      anchor.assertDirectoryWitnessUnchanged(directory);
    } catch {
      return 'CHANGED';
    }
    if (++checked % WITNESS_CHECK_QUANTUM === 0) await yieldToEventLoop();
  }
  if (!canContinue()) return 'STOPPED';
  return anchor.witnessChanged() ? 'CHANGED' : 'UNCHANGED';
}
