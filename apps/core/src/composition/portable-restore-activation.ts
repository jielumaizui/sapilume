import { createHash } from 'node:crypto';

import type { PortableRestoreOperationStore, PortableRestoreOperationView } from '../modules/data-lifecycle/portable-restore-operation-contract.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import {
  parseCurrentInstallationLifecyclePayload,
  PortableStagingValidationReceiptSchema,
  type ActivePair,
  type CurrentInstallationLifecyclePayload,
} from './installation-lifecycle-contract.js';
import type { InstallationLifecycleLockBaton } from './installation-lifecycle-lock.js';
import { type InstallationLifecycleStore, InstallationLifecycleStoreInvalid } from './installation-lifecycle-store.js';
import { attestLifecycleOperationArtifact, publishLifecycleOperationArtifact, removeLifecycleOperationArtifact } from './lifecycle-operation-artifact.js';
import { attestPortableStagingReceipt } from './portable-staging-attestation.js';

type StagingReceipt = ReturnType<typeof PortableStagingValidationReceiptSchema.parse>;

const invalid = (detail: string): Error => new Error(`PORTABLE_RESTORE_ACTIVATION_INVALID: ${detail}`);

function digest(value: unknown): string {
  return createHash('sha256')
    .update(Buffer.from(canonicalJsonScj1(value, invalid), 'utf8'))
    .digest('hex');
}

function pairRef(pair: ActivePair): { readonly pairId: string; readonly pairSha256: string } {
  return Object.freeze({ pairId: pair.pairId, pairSha256: digest(pair) });
}

export function portableRestoreHandoffDigest(input: {
  readonly operation: Pick<
    PortableRestoreOperationView,
    | 'operationId'
    | 'userId'
    | 'archiveFileIdentity'
    | 'targetEmptyStateDigest'
    | 'expectedStoreRevision'
    | 'expectedActivePairRevision'
    | 'targetRestoreEpoch'
    | 'nextRestoreEpoch'
  >;
  readonly previousPair: ActivePair;
  readonly targetPair: ActivePair;
  readonly stagingValidationReceipt: StagingReceipt;
}): string {
  return digest({
    schema: 'PORTABLE_RESTORE_HANDOFF_V1',
    operationId: input.operation.operationId,
    userId: input.operation.userId,
    archiveFileIdentity: input.operation.archiveFileIdentity,
    targetEmptyStateDigest: input.operation.targetEmptyStateDigest,
    expectedStoreRevision: input.operation.expectedStoreRevision,
    expectedActivePairRevision: input.operation.expectedActivePairRevision,
    targetRestoreEpoch: input.operation.targetRestoreEpoch,
    nextRestoreEpoch: input.operation.nextRestoreEpoch,
    previousPair: input.previousPair,
    targetPair: input.targetPair,
    stagingValidationReceipt: input.stagingValidationReceipt,
  });
}

export interface PortableRestoreActivationReceipt {
  readonly store: CurrentInstallationLifecyclePayload;
  readonly oldDatabaseMarkedHandedOff: boolean;
}

/**
 * Transfers one restore baton from the old DB to the sole installation
 * lifecycle owner. The old row becomes a non-authoritative projection at the
 * PREPARED CAS and is never consulted to decide activation again.
 */
export class PortableRestoreActivationCoordinator {
  constructor(
    private readonly store: InstallationLifecycleStore,
    private readonly operations: PortableRestoreOperationStore,
  ) {}

  async accept(input: {
    readonly operationId: string;
    readonly targetPair: ActivePair;
    readonly stagingValidationReceipt: StagingReceipt;
    readonly baton: InstallationLifecycleLockBaton;
    readonly nowMs: number;
    readonly drainMutations: () => Promise<void>;
    readonly recheckEmptyTargetDigest: () => string;
  }): Promise<PortableRestoreActivationReceipt> {
    const operation = this.requireOperation(input.operationId);
    let current = this.readOrMigrate(operation, input.baton);
    const accepted = current.coordinatorPayload.currentOperation;
    const terminal = current.coordinatorPayload.terminalReceipts.find(({ operationId }) => operationId === operation.operationId);
    if (terminal !== undefined) {
      if (terminal.kind !== 'PORTABLE_RESTORE_ACTIVATION') throw invalid('terminal receipt kind differs from the restore operation');
      if (terminal.outcome !== 'COMPLETED') throw invalid(`restore activation already ended as ${terminal.outcome}`);
      return Object.freeze({
        store: current,
        oldDatabaseMarkedHandedOff: this.markOldDatabaseHandedOff(operation, input.nowMs),
      });
    }
    if (accepted !== null) {
      if (
        accepted.kind !== 'PORTABLE_RESTORE_ACTIVATION' ||
        accepted.operationId !== operation.operationId ||
        accepted.phasePayload.handoffDigest !== operation.handoffDigest ||
        current.launcherControl.operationControl?.operationId !== operation.operationId ||
        current.launcherControl.operationControl.kindToken !== 'PORTABLE_RESTORE_ACTIVATION' ||
        current.launcherControl.operationControl.status !== 'RUNNING'
      ) {
        throw invalid('another lifecycle operation owns the store');
      }
      attestLifecycleOperationArtifact({
        descriptor: accepted.phasePayload.operationArtifact,
        operationId: accepted.operationId,
        kind: accepted.kind,
        operationsRoot: current.coordinatorPayload.roots.operationsRoot,
      });
      return Object.freeze({
        store: current,
        oldDatabaseMarkedHandedOff: this.markOldDatabaseHandedOff(operation, input.nowMs),
      });
    }
    if (operation.state === 'HANDED_OFF') {
      throw invalid('old DB is inert but the lifecycle owner has no matching operation or terminal receipt');
    }
    let artifact: ReturnType<typeof publishLifecycleOperationArtifact> | null = null;
    try {
      current = await this.closeBarrier(current, operation, input);
      const state = current.launcherControl.installationState;
      if (state.mode !== 'ACTIVE') throw invalid('restore target is not an active empty installation');
      const previousPair = state.activePair;
      const receipt = PortableStagingValidationReceiptSchema.parse(input.stagingValidationReceipt);
      this.assertHandoff(operation, current, previousPair, input.targetPair, receipt);
      const handoffDigest = portableRestoreHandoffDigest({
        operation,
        previousPair,
        targetPair: input.targetPair,
        stagingValidationReceipt: receipt,
      });
      if (handoffDigest !== operation.handoffDigest) throw invalid('old DB handoff digest differs from the exact lifecycle facts');
      const facts = {
        schema: 'PORTABLE_RESTORE_FACTS_V2' as const,
        operationId: operation.operationId,
        archiveFileIdentity: operation.archiveFileIdentity,
        emptyTargetDigest: operation.targetEmptyStateDigest,
        handoffDigest,
        previousPair,
        targetPair: input.targetPair,
        stagingValidationReceipt: receipt,
      };
      artifact = publishLifecycleOperationArtifact({
        operationId: operation.operationId,
        kind: 'PORTABLE_RESTORE_ACTIVATION',
        operationsRoot: current.coordinatorPayload.roots.operationsRoot,
        entries: [
          {
            path: 'facts.scj1',
            contentSchema: 'PORTABLE_RESTORE_FACTS_V2',
            content: Buffer.from(canonicalJsonScj1(facts, invalid), 'utf8'),
          },
        ],
        platform: previousPair.platform,
      });
      attestPortableStagingReceipt(input.targetPair, receipt);
      const baseStoreRevision = current.launcherControl.storeRevision;
      current = this.store.compareAndSwap(baseStoreRevision, input.baton, (value) => {
        const live = value.launcherControl;
        if (
          value.coordinatorPayload.currentOperation !== null ||
          live.operationControl !== null ||
          live.applicationBarrier.mode !== 'CLOSED' ||
          live.applicationBarrier.reason !== this.barrierReason(operation.operationId) ||
          live.installationState.mode !== 'ACTIVE' ||
          digest(live.installationState.activePair) !== digest(previousPair) ||
          live.activePairRevision !== operation.expectedActivePairRevision
        ) {
          throw invalid('lifecycle facts changed before PREPARED CAS');
        }
        return parseCurrentInstallationLifecyclePayload({
          ...value,
          launcherControl: {
            ...live,
            storeRevision: baseStoreRevision + 1,
            launcherView: {
              targetPair: input.targetPair,
              previousPair,
              activationPhase: 'PREPARED',
              operationId: operation.operationId,
              baseActivePairRevision: live.activePairRevision,
              launchAttempt: null,
            },
            operationControl: {
              operationId: operation.operationId,
              kindToken: 'PORTABLE_RESTORE_ACTIVATION',
              status: 'RUNNING',
              updatedAtMs: input.nowMs,
            },
          },
          coordinatorPayload: {
            ...value.coordinatorPayload,
            currentOperation: {
              operationId: operation.operationId,
              kind: 'PORTABLE_RESTORE_ACTIVATION',
              phasePayload: {
                schema: 'PORTABLE_RESTORE_ACTIVATION_PHASE_V2',
                phase: 'PREPARED',
                baseStoreRevision,
                operationArtifact: artifact,
                previousPairRef: pairRef(previousPair),
                targetPairRef: pairRef(input.targetPair),
                handoffDigest,
                activationReceipt: null,
              },
            },
          },
        });
      });
    } catch (error) {
      try {
        this.rollbackUnacceptedPreparation(operation, input.baton, artifact, input.nowMs);
      } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], 'portable restore preparation and rollback both failed');
      }
      throw error;
    }
    return Object.freeze({
      store: current,
      oldDatabaseMarkedHandedOff: this.markOldDatabaseHandedOff(operation, input.nowMs),
    });
  }

  private rollbackUnacceptedPreparation(
    operation: PortableRestoreOperationView,
    baton: InstallationLifecycleLockBaton,
    artifact: ReturnType<typeof publishLifecycleOperationArtifact> | null,
    nowMs: number,
  ): void {
    const current = this.store.read();
    if (current === null) throw invalid('lifecycle store disappeared during prepare rollback');
    if (
      current.coordinatorPayload.currentOperation !== null ||
      current.coordinatorPayload.terminalReceipts.some(({ operationId }) => operationId === operation.operationId)
    ) {
      return;
    }
    const barrier = current.launcherControl.applicationBarrier;
    const reason = this.barrierReason(operation.operationId);
    if (artifact !== null)
      removeLifecycleOperationArtifact({
        descriptor: artifact,
        operationId: operation.operationId,
        kind: 'PORTABLE_RESTORE_ACTIVATION',
        operationsRoot: current.coordinatorPayload.roots.operationsRoot,
      });
    if (barrier.mode === 'OPEN') return;
    if (!['DRAINING', 'CLOSED'].includes(barrier.mode) || barrier.reason !== reason || current.launcherControl.operationControl !== null) {
      throw invalid('prepare rollback cannot prove ownership of the application barrier');
    }
    this.store.compareAndSwap(current.launcherControl.storeRevision, baton, (value) => ({
      ...value,
      launcherControl: {
        ...value.launcherControl,
        storeRevision: value.launcherControl.storeRevision + 1,
        applicationBarrier: {
          mode: 'OPEN',
          revision: value.launcherControl.applicationBarrier.revision + 1,
          reason: 'PORTABLE_RESTORE_PREPARE_FAILED',
          sinceMs: nowMs,
        },
      },
    }));
  }

  private requireOperation(operationId: string): PortableRestoreOperationView {
    const operation = this.operations.find(operationId);
    if (
      operation === null ||
      !['HANDOFF_PREPARED', 'HANDED_OFF'].includes(operation.state) ||
      operation.handoffDigest === null ||
      operation.stagingDataGenerationId === null
    ) {
      throw invalid('old DB operation is not handoff prepared');
    }
    return operation;
  }

  private readOrMigrate(operation: PortableRestoreOperationView, baton: InstallationLifecycleLockBaton): CurrentInstallationLifecyclePayload {
    try {
      const current = this.store.read();
      if (current === null) throw invalid('lifecycle store is absent');
      return current;
    } catch (error) {
      if (!(error instanceof InstallationLifecycleStoreInvalid)) throw error;
      return this.store.migrateV1ToV2(operation.expectedStoreRevision, baton);
    }
  }

  private async closeBarrier(
    initial: CurrentInstallationLifecyclePayload,
    operation: PortableRestoreOperationView,
    input: {
      readonly baton: InstallationLifecycleLockBaton;
      readonly nowMs: number;
      readonly drainMutations: () => Promise<void>;
      readonly recheckEmptyTargetDigest: () => string;
    },
  ): Promise<CurrentInstallationLifecyclePayload> {
    let current = initial;
    const reason = this.barrierReason(operation.operationId);
    if (current.launcherControl.applicationBarrier.mode === 'OPEN') {
      if (
        ![operation.expectedStoreRevision, operation.expectedStoreRevision + 1].includes(current.launcherControl.storeRevision) ||
        current.launcherControl.activePairRevision !== operation.expectedActivePairRevision ||
        current.launcherControl.operationControl !== null ||
        current.coordinatorPayload.currentOperation !== null
      ) {
        throw invalid('previewed lifecycle revision drifted before barrier close');
      }
      current = this.store.compareAndSwap(current.launcherControl.storeRevision, input.baton, (value) => ({
        ...value,
        launcherControl: {
          ...value.launcherControl,
          storeRevision: value.launcherControl.storeRevision + 1,
          applicationBarrier: {
            mode: 'DRAINING',
            revision: value.launcherControl.applicationBarrier.revision + 1,
            reason,
            sinceMs: input.nowMs,
          },
        },
      }));
    }
    if (current.launcherControl.applicationBarrier.reason !== reason || !['DRAINING', 'CLOSED'].includes(current.launcherControl.applicationBarrier.mode)) {
      throw invalid('restore does not own the application barrier');
    }
    if (current.launcherControl.applicationBarrier.mode === 'DRAINING') {
      await input.drainMutations();
      if (input.recheckEmptyTargetDigest() !== operation.targetEmptyStateDigest) {
        throw invalid('empty target digest drifted while draining');
      }
      current = this.store.compareAndSwap(current.launcherControl.storeRevision, input.baton, (value) => {
        if (value.launcherControl.applicationBarrier.mode !== 'DRAINING' || value.launcherControl.applicationBarrier.reason !== reason)
          throw invalid('draining barrier changed');
        return {
          ...value,
          launcherControl: {
            ...value.launcherControl,
            storeRevision: value.launcherControl.storeRevision + 1,
            applicationBarrier: {
              mode: 'CLOSED',
              revision: value.launcherControl.applicationBarrier.revision + 1,
              reason,
              sinceMs: input.nowMs,
            },
          },
        };
      });
    }
    if (input.recheckEmptyTargetDigest() !== operation.targetEmptyStateDigest) {
      throw invalid('empty target digest drifted after barrier close');
    }
    return current;
  }

  private assertHandoff(
    operation: PortableRestoreOperationView,
    current: CurrentInstallationLifecyclePayload,
    previousPair: ActivePair,
    targetPair: ActivePair,
    receipt: StagingReceipt,
  ): void {
    if (
      current.launcherControl.activePairRevision !== operation.expectedActivePairRevision ||
      previousPair.restoreEpoch !== operation.targetRestoreEpoch ||
      targetPair.restoreEpoch !== operation.nextRestoreEpoch ||
      operation.stagingDataGenerationId !== targetPair.dataGenerationId ||
      receipt.dataGenerationId !== targetPair.dataGenerationId
    ) {
      throw invalid('restore epochs, revisions or staging generation are inconsistent');
    }
  }

  private markOldDatabaseHandedOff(operation: PortableRestoreOperationView, nowMs: number): boolean {
    if (operation.state === 'HANDED_OFF') return true;
    try {
      if (this.operations.markHandedOff(operation.operationId, nowMs)) return true;
      return this.operations.find(operation.operationId)?.state === 'HANDED_OFF';
    } catch {
      return false;
    }
  }

  private barrierReason(operationId: string): string {
    return `PORTABLE_RESTORE_ACTIVATION:${operationId}`;
  }
}
