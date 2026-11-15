import { artifactMaterializationRetirements } from './artifact-materialization-retirement.js';
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import { verifyRootIdentityV1 } from './fs-target-discipline.js';
import type { InstallLayout } from './install-layout.js';
import { derivedUuid, finishResourceScope, invalid, recoverLegacyPreSwitchState, releaseHeldResources } from './installation-lifecycle-baseline-support.js';
import type { InstallationLifecycleLockBaton } from './installation-lifecycle-lock.js';
import type { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import {
  type LegacyDataPreparation,
  type LegacyDataPreparationPort,
  LegacyDataPreparationSchema,
  type LegacyDataRetainedResource,
} from './legacy-data-preparation-contract.js';
import { retireLegacyDataPreparation } from './legacy-data-preparation-retirement.js';

const exact = (left: unknown, right: unknown): boolean => canonicalJsonScj1(left, invalid) === canonicalJsonScj1(right, invalid);

/** Narrow access to the original PREPARING owner; it never retains a second Store projection. */
export class BaselineDataPreparation implements LegacyDataPreparationPort {
  private retained: LegacyDataRetainedResource | null = null;

  constructor(
    private readonly store: InstallationLifecycleStore,
    private readonly operationId: string,
    private readonly control: InstallationLifecycleLockBaton,
    private readonly legacy: { readonly core: { isHeld(): boolean }; readonly installer: { isHeld(): boolean } },
  ) {}

  private current() {
    if (!this.control.isHeld() || !this.legacy.core.isHeld() || !this.legacy.installer.isHeld()) throw invalid('baseline preparation lost its three locks');
    const value = this.store.read();
    const operation = value?.coordinatorPayload.currentOperation;
    if (value === null || operation?.kind !== 'BASELINE_ADOPT' || operation.operationId !== this.operationId) {
      throw invalid('baseline preparation operation changed');
    }
    return { value, operation };
  }

  read(): ReturnType<LegacyDataPreparationPort['read']> {
    const { value, operation } = this.current();
    const state = value.launcherControl.installationState;
    if (operation.phasePayload.phase === 'PREPARING') {
      if (
        state.mode !== 'LIFECYCLE_PREPARING' ||
        value.launcherControl.applicationBarrier.mode !== 'CLOSED' ||
        value.launcherControl.operationControl?.status !== 'RUNNING' ||
        operation.phasePayload.targetPairRef !== null
      ) {
        throw invalid('baseline preparation is outside its closed unadopted state');
      }
      return { intent: operation.phasePayload.dataStaging ?? null, adoptedRoot: null };
    }
    if (state.mode !== 'ACTIVE') throw invalid('adopted baseline pair is absent');
    return { intent: null, adoptedRoot: state.activePair.dataDirIdentity };
  }

  assertTarget(input: Parameters<LegacyDataPreparationPort['assertTarget']>[0]): void {
    const { value } = this.current();
    if (
      input.dataGenerationId !== derivedUuid(this.operationId, 'data') ||
      input.activePairBindingId !== createHash('sha256').update(`sapilume-baseline/binding\0${this.operationId}`, 'utf8').digest('hex') ||
      input.installationId !== value.launcherControl.installationId ||
      input.controlCenterPort !== value.launcherControl.controlCenterPort
    ) {
      throw invalid('baseline materialization target differs from its durable operation');
    }
  }

  replace(expected: LegacyDataPreparation | null, next: LegacyDataPreparation | null): void {
    const state = this.read();
    if (state.adoptedRoot !== null || !exact(state.intent, expected)) throw invalid('baseline preparation intent changed');
    if (next !== null) LegacyDataPreparationSchema.parse(next);
    if (expected !== null && next !== null) {
      if (
        !exact(expected.sourceDatabase, next.sourceDatabase) ||
        !exact(expected.sourceRootIdentity, next.sourceRootIdentity) ||
        !exact(expected.parentIdentity, next.parentIdentity) ||
        !exact(expected.publishedIdentity ?? null, next.publishedIdentity ?? null) ||
        (expected.disposition === 'DISCARD' && next.disposition !== 'DISCARD')
      ) {
        throw invalid('live baseline intent cannot replace its frozen source or parent');
      }
      if (expected.writer !== null && next.writer !== null && !exact(expected.writer, next.writer)) throw invalid('baseline writer cannot be replaced');
    }
    if (expected !== null && next === null && (expected.disposition !== 'DISCARD' || expected.writer !== null)) {
      throw invalid('baseline intent must be discarded and its writer settled before retirement');
    }
    const { value } = this.current();
    this.store.compareAndSwap(value.launcherControl.storeRevision, this.control, (latest) => {
      const operation = latest.coordinatorPayload.currentOperation;
      if (
        operation?.kind !== 'BASELINE_ADOPT' ||
        operation.operationId !== this.operationId ||
        operation.phasePayload.phase !== 'PREPARING' ||
        !exact(operation.phasePayload.dataStaging ?? null, expected) ||
        !this.legacy.core.isHeld() ||
        !this.legacy.installer.isHeld()
      ) {
        throw invalid('baseline preparation changed before its durable update');
      }
      return {
        ...latest,
        launcherControl: { ...latest.launcherControl, storeRevision: latest.launcherControl.storeRevision + 1 },
        coordinatorPayload: {
          ...latest.coordinatorPayload,
          currentOperation: {
            ...operation,
            phasePayload: { ...operation.phasePayload, dataStaging: next },
          },
        },
      };
    });
  }

  /** Called under all three locks, before legacy settlement, census, or SQLite open. */
  settlePreviousWriter(sourceRoot: string): void {
    const { intent } = this.read();
    if (intent === null) return;
    verifyRootIdentityV1(sourceRoot, intent.sourceRootIdentity, invalid, intent.sourceRootIdentity.platform);
    const source = lstatSync(join(sourceRoot, 'sapilume.db'), { bigint: true });
    if (!source.isFile() || source.isSymbolicLink() || source.nlink !== 1n || source.ino.toString(10) !== intent.sourceDatabase.inodeDecimal) {
      throw invalid('baseline source identity changed before settlement');
    }
    if (intent.writer === null) return;
    const identity = secureNativeFiles.windowsProcessIdentity(intent.writer.pid);
    if (identity === intent.writer.processIdentity) throw invalid('baseline backup writer is still alive');
    this.replace(intent, { ...intent, writer: null });
  }

  retainRetirement(resource: LegacyDataRetainedResource): void {
    // Resource responsibility must survive a Store read failure or lost lock identity.
    // Only later durable mutations require revalidating the operation and its locks.
    if (this.retained !== null) throw invalid('baseline materialization already retains a database');
    this.retained = resource;
  }

  get hasRetainedResource(): boolean {
    return this.retained !== null;
  }

  async closeRetainedResource(): Promise<void> {
    const resource = this.retained;
    if (resource === null) return;
    if (resource.childSettlement !== null) await resource.childSettlement;
    resource.database.close();
    if (resource.database.isOpen) throw invalid('baseline materialization database remained open');
    const { intent } = this.read();
    if (intent?.writer != null) this.replace(intent, { ...intent, writer: null });
    this.retained = null;
  }
}

export class BaselineMaterializationRetirementPending extends Error {
  constructor(
    readonly retirement: Promise<void>,
    primary: unknown,
  ) {
    super('BASELINE_MATERIALIZATION_RETIREMENT_PENDING', { cause: primary });
    this.name = 'BaselineMaterializationRetirementPending';
  }
}

/** Keeps the original baseline scope alive until its retained database and artifact readers are really retired. */
export async function finishBaselinePreparationScope(input: {
  readonly failure: { readonly error: unknown } | null;
  readonly preparation: BaselineDataPreparation | null;
  readonly canRecover: boolean;
  readonly locks: Parameters<typeof releaseHeldResources>[0];
  readonly layout: InstallLayout;
  readonly operationId: string | null;
  readonly recovery: Omit<Parameters<typeof recoverLegacyPreSwitchState>[0], 'primaryFailure'>;
}): Promise<void> {
  const finish = async (): Promise<unknown[]> => {
    const failures: unknown[] = [];
    if (input.failure !== null && input.preparation !== null && input.canRecover && input.operationId !== null) {
      try {
        retireLegacyDataPreparation({
          legacyRoot: input.layout.dataDir,
          generationsRoot: input.layout.generationsRoot,
          dataGenerationId: derivedUuid(input.operationId, 'data'),
          preparation: input.preparation,
        });
      } catch (error) {
        failures.push(error);
      }
    }
    failures.push(...releaseHeldResources(input.locks));
    if (input.failure !== null && input.canRecover) {
      try {
        await recoverLegacyPreSwitchState({ ...input.recovery, primaryFailure: input.failure.error });
      } catch (error) {
        if (error instanceof AggregateError && error.errors[0] === input.failure.error) failures.push(...error.errors.slice(1));
        else failures.push(error);
      }
    }
    return failures;
  };
  const artifacts = artifactMaterializationRetirements(input.failure?.error);
  if (artifacts.inspectionIncomplete) throw new Error('ARTIFACT_RETIREMENT_ERROR_INSPECTION_INCOMPLETE', { cause: input.failure?.error });
  if (input.preparation?.hasRetainedResource || artifacts.retirements.length > 0) {
    const primary = input.failure?.error ?? invalid('baseline materialization retained resources without a failure');
    const settlements = artifacts.retirements.map((item) => item.retirement);
    if (input.preparation?.hasRetainedResource) settlements.push(input.preparation.closeRetainedResource());
    const retirement = Promise.allSettled(settlements).then(async (outcomes) => {
      const failures: unknown[] = outcomes.flatMap((outcome) => (outcome.status === 'rejected' ? [outcome.reason] : []));
      // A database close failure leaves a physical owner; do not release its locks.
      if (!input.preparation?.hasRetainedResource) failures.push(...(await finish()));
      if (failures.length > 0) throw new AggregateError([primary, ...failures], 'baseline deferred retirement failed');
    });
    // The original caller still observes this same promise through the pending error.
    void retirement.catch(() => undefined);
    throw new AggregateError([primary, new BaselineMaterializationRetirementPending(retirement, primary)], 'baseline resource retirement remains pending');
  }
  finishResourceScope(input.failure, await finish(), 'baseline adoption and resource cleanup both failed');
}

export function pendingBaselineMaterializationRetirements(error: unknown): {
  readonly retirements: readonly BaselineMaterializationRetirementPending[];
  readonly inspectionIncomplete: boolean;
} {
  const queue = [error];
  const seen = new Set<object>();
  const retirements = new Map<Promise<void>, BaselineMaterializationRetirementPending>();
  let visited = 0;
  let scheduled = 1;
  while (queue.length > 0 && visited < 64) {
    const next = queue.shift();
    visited += 1;
    if (next === null || typeof next !== 'object' || seen.has(next)) continue;
    seen.add(next);
    if (next instanceof BaselineMaterializationRetirementPending) retirements.set(next.retirement, next);
    const append = (child: unknown): boolean => {
      if (scheduled >= 64) return false;
      scheduled += 1;
      queue.push(child);
      return true;
    };
    if (next instanceof Error && !append(next.cause)) return { retirements: [...retirements.values()], inspectionIncomplete: true };
    if (next instanceof AggregateError) {
      for (const child of next.errors) {
        if (!append(child)) return { retirements: [...retirements.values()], inspectionIncomplete: true };
      }
    }
  }
  return { retirements: [...retirements.values()], inspectionIncomplete: queue.length > 0 };
}
