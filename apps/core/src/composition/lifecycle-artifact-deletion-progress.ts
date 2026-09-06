import { createHash } from 'node:crypto';
import type { AuthorizedArtifactTreeDeletionProgress } from './artifact-materializer.js';
import type { InstallationLifecycleLockBaton } from './installation-lifecycle-lock.js';
import type { CurrentInstallationLifecyclePayload } from './installation-lifecycle-contract.js';
import { InstallationLifecycleStore } from './installation-lifecycle-store.js';

type DeletionOperationKind = 'INSTALL' | 'UNINSTALL';

const invalid = (detail: string): Error => new Error(`LIFECYCLE_ARTIFACT_DELETION_PROGRESS_INVALID: ${detail}`);
const compareUtf8 = (left: string, right: string): number => Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));

function operation(current: CurrentInstallationLifecyclePayload, kind: DeletionOperationKind) {
  const value = current.coordinatorPayload.currentOperation;
  if (value?.kind !== kind || current.launcherControl.operationControl?.operationId !== value.operationId) {
    throw invalid('durable lifecycle operation is absent or changed');
  }
  return value;
}

export function artifactDeletionNextOrdinal(input: {
  readonly current: CurrentInstallationLifecyclePayload;
  readonly kind: DeletionOperationKind;
  readonly objectRef: string;
  readonly inventorySha256: string;
}): number | null {
  const value = operation(input.current, input.kind);
  const item = value.phasePayload.artifactDeletionProgress?.items.find(({ objectRef }) => objectRef === input.objectRef);
  if (item === undefined) return null;
  if (item.inventorySha256 !== input.inventorySha256) throw invalid('inventory binding changed for an existing deletion checkpoint');
  return item.nextOrdinal;
}

/** The sole store owner for the compact (inventory digest, remaining suffix) receipt. */
export function checkpointArtifactDeletion(input: {
  readonly store: InstallationLifecycleStore;
  readonly current: CurrentInstallationLifecyclePayload;
  readonly baton: InstallationLifecycleLockBaton;
  readonly kind: DeletionOperationKind;
  readonly objectRef: string;
  readonly inventorySha256: string;
  readonly nextOrdinal: number;
}): CurrentInstallationLifecyclePayload {
  if (!Number.isSafeInteger(input.nextOrdinal) || input.nextOrdinal < 0) throw invalid('next ordinal is invalid');
  const before = artifactDeletionNextOrdinal(input);
  if (before !== null && input.nextOrdinal !== before + 1) {
    if (input.nextOrdinal === before) return input.current;
    throw invalid('deletion checkpoint did not advance by exactly one item');
  }
  if (before === null && input.nextOrdinal !== 0) throw invalid('deletion checkpoint was not initialized before advancement');
  return input.store.compareAndSwap(input.current.launcherControl.storeRevision, input.baton, (current) => {
    const currentOperation = operation(current, input.kind);
    const progress = currentOperation.phasePayload.artifactDeletionProgress ?? {
      schema: 'LIFECYCLE_ARTIFACT_DELETION_PROGRESS_V1' as const,
      items: [],
    };
    const existing = progress.items.find(({ objectRef }) => objectRef === input.objectRef);
    if (
      (before === null && existing !== undefined) ||
      (before !== null && (existing?.inventorySha256 !== input.inventorySha256 || existing.nextOrdinal !== before))
    ) {
      throw invalid('deletion checkpoint changed during compare-and-swap');
    }
    const items = [
      ...progress.items.filter(({ objectRef }) => objectRef !== input.objectRef),
      { objectRef: input.objectRef, inventorySha256: input.inventorySha256, nextOrdinal: input.nextOrdinal },
    ].sort((left, right) => compareUtf8(left.objectRef, right.objectRef));
    return {
      ...current,
      launcherControl: {
        ...current.launcherControl,
        storeRevision: current.launcherControl.storeRevision + 1,
        operationControl: {
          ...current.launcherControl.operationControl!,
          updatedAtMs: Date.now(),
        },
      },
      coordinatorPayload: {
        ...current.coordinatorPayload,
        currentOperation: {
          ...currentOperation,
          phasePayload: {
            ...currentOperation.phasePayload,
            artifactDeletionProgress: {
              schema: 'LIFECYCLE_ARTIFACT_DELETION_PROGRESS_V1',
              items,
            },
          },
        },
      },
    };
  });
}

export function runArtifactDeletionWithProgress(input: {
  readonly store: InstallationLifecycleStore;
  readonly current: CurrentInstallationLifecyclePayload;
  readonly baton: InstallationLifecycleLockBaton;
  readonly kind: DeletionOperationKind;
  readonly objectRef: string;
  readonly inventoryBytes?: Uint8Array | undefined;
  readonly inventorySha256?: string | undefined;
  readonly remove: (progress: AuthorizedArtifactTreeDeletionProgress) => void;
}): CurrentInstallationLifecyclePayload {
  const inventorySha256 = input.inventorySha256 ?? (input.inventoryBytes === undefined ? '' : createHash('sha256').update(input.inventoryBytes).digest('hex'));
  if (!/^[0-9a-f]{64}$/u.test(inventorySha256)) throw invalid('inventory digest is invalid');
  let current = input.current;
  let nextOrdinal = artifactDeletionNextOrdinal({ current, kind: input.kind, objectRef: input.objectRef, inventorySha256 });
  if (nextOrdinal === null) {
    current = checkpointArtifactDeletion({
      store: input.store,
      current,
      baton: input.baton,
      kind: input.kind,
      objectRef: input.objectRef,
      inventorySha256,
      nextOrdinal: 0,
    });
    nextOrdinal = 0;
  }
  input.remove({
    nextOrdinal,
    checkpoint: (next) => {
      current = checkpointArtifactDeletion({
        store: input.store,
        current,
        baton: input.baton,
        kind: input.kind,
        objectRef: input.objectRef,
        inventorySha256,
        nextOrdinal: next,
      });
    },
  });
  return current;
}
