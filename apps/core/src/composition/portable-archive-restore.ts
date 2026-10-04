import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { openDatabase } from './database-platform-policy.js';
import { runMigrations, highestAvailableMigrationVersion } from '../adapters/sqlite/migrations.js';
import type { PortableRestoreOperationStore, PortableRestoreOperationView } from '../modules/data-lifecycle/portable-restore-operation-contract.js';
import type { ApplicationAdmissionGate } from '../support/request-quiescence.js';
import type { WebSessionBootstrap } from './web-session-bootstrap.js';
import type { WebSessions } from './web-sessions.js';
import { dataGenerationDatabasePath, prepareDataGenerationRoot } from './data-generation-materializer.js';
import type { ActivePair } from './installation-lifecycle-contract.js';
import type { InstallationLifecycleLockBaton } from './installation-lifecycle-lock.js';
import type { InstallationLifecycleStore } from './installation-lifecycle-store.js';
import type { InstallLayout } from './install-layout.js';
import { removeLifecycleDataGeneration } from './lifecycle-owned-artifact-cleanup.js';
import { baselinePortableArchiveCryptoPolicy, type PortableArchiveCryptoPolicy } from './portable-archive-format.js';
import { readPortableArchive, type PortableArchiveSemanticReadReceipt } from './portable-archive-reader.js';
import { runPortableRestoreReadPass } from './portable-restore-read-pass.js';
import { PortableRestoreActivationCoordinator, portableRestoreHandoffDigest } from './portable-restore-activation.js';
import { inspectPortableRestoreTarget, type PortableRestoreTargetInspection } from './portable-restore-empty-target.js';
import { attestPortableStagingGeneration } from './portable-staging-attestation.js';
import { restorePortableArchiveToStaging } from './portable-staging-restore.js';
import type { ReadModelPublicationStrategy } from './read-model-publication.js';

export class PortableArchiveRestoreError extends Error {
  readonly code = 'PORTABLE_ARCHIVE_RESTORE_INVALID';
  constructor(detail: string) {
    super(`PORTABLE_ARCHIVE_RESTORE_INVALID: ${detail}`);
    this.name = 'PortableArchiveRestoreError';
  }
}

const invalid = (detail: string): PortableArchiveRestoreError => new PortableArchiveRestoreError(detail);

function derivedUuid(domain: string, operationId: string): string {
  const bytes = createHash('sha256').update(`sapilume-portable-restore/${domain}/v1\0${operationId}`, 'utf8').digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function bindingId(operationId: string): string {
  return createHash('sha256').update(`sapilume-portable-restore/binding/v1\0${operationId}`, 'utf8').digest('hex');
}

function generationPathToken(dataGenerationId: string): string {
  return createHash('sha256').update(`sapilume-portable-restore/generation-path/v1\0${dataGenerationId}`, 'utf8').digest('hex');
}

export function portableRestoreStagingIdentity(operationId: string): {
  readonly dataGenerationId: string;
  readonly activePairBindingId: string;
  readonly generationPathToken: string;
} {
  const dataGenerationId = derivedUuid('data-generation', operationId);
  return Object.freeze({
    dataGenerationId,
    activePairBindingId: bindingId(operationId),
    generationPathToken: generationPathToken(dataGenerationId),
  });
}

function validateArchive(receipt: PortableArchiveSemanticReadReceipt, targetDatabaseSchemaVersion: number): void {
  if (
    receipt.databaseSchemaVersion < 29 ||
    receipt.databaseSchemaVersion > targetDatabaseSchemaVersion ||
    !Number.isSafeInteger(receipt.restoreEpoch) ||
    receipt.restoreEpoch < 0
  ) {
    throw invalid('archive schema or restore epoch is unsupported');
  }
}

function targetPair(input: {
  readonly previous: ActivePair;
  readonly operationId: string;
  readonly dataDir: string;
  readonly dataDirIdentity: ActivePair['dataDirIdentity'];
  readonly restoreEpoch: number;
  readonly schemaVersion: number;
}): ActivePair {
  return Object.freeze({
    ...input.previous,
    pairId: derivedUuid('pair', input.operationId),
    dataGenerationId: derivedUuid('data-generation', input.operationId),
    activePairBindingId: bindingId(input.operationId),
    dataDir: input.dataDir,
    dataDirIdentity: input.dataDirIdentity,
    schemaVersion: input.schemaVersion,
    restoreEpoch: input.restoreEpoch,
  });
}

export interface PortableRestorePreview {
  readonly operationId: string;
  readonly previewBindingDigest: string;
  readonly archiveFileBytes: number;
  readonly targetDatabaseSchemaVersion: number;
  readonly archive: PortableArchiveSemanticReadReceipt;
  readonly target: PortableRestoreTargetInspection;
}

export interface PortableRestoreAccepted {
  readonly operationId: string;
  readonly state: 'ACCEPTED_FOR_RESTART';
  readonly reconnect: true;
}

export class PortableArchiveRestoreCoordinator {
  private readonly activation: PortableRestoreActivationCoordinator;
  private readonly cryptoPolicy: PortableArchiveCryptoPolicy;

  constructor(
    private readonly dependencies: {
      readonly database: import('../adapters/sqlite/database.js').SqliteDatabase;
      readonly operations: PortableRestoreOperationStore;
      readonly lifecycleStore: InstallationLifecycleStore;
      readonly lifecycleBaton: InstallationLifecycleLockBaton;
      readonly lifecyclePair: ActivePair;
      readonly layout: Pick<InstallLayout, 'generationsRoot'>;
      readonly migrationsDir: string;
      readonly installationId: string;
      readonly controlCenterPort: number;
      readonly dataDir: string;
      readonly sqliteBusyTimeoutMs: number;
      readonly sessions: WebSessions;
      readonly sessionBootstrap: WebSessionBootstrap;
      readonly admissionGate: ApplicationAdmissionGate;
      readonly drainOwnerWrites: () => Promise<void>;
      readonly resumeOwnerWrites: () => void;
      readonly scheduleGracefulExit: () => void;
      readonly cryptoPolicy?: PortableArchiveCryptoPolicy | undefined;
      readonly readModelPublication: ReadModelPublicationStrategy;
    },
  ) {
    this.cryptoPolicy = dependencies.cryptoPolicy ?? baselinePortableArchiveCryptoPolicy;
    this.activation = new PortableRestoreActivationCoordinator(dependencies.lifecycleStore, dependencies.operations);
  }

  async preview(input: {
    readonly userId: string;
    readonly archivePath: string;
    readonly passphrase: string;
    readonly nowMs: number;
  }): Promise<PortableRestorePreview> {
    const lifecycle = this.requirePreviewLifecycle();
    const operationId = randomUUID();
    const inspected = await runPortableRestoreReadPass({
      dataDir: this.dependencies.dataDir,
      operationId,
      pass: 'restore-preview',
      requestedPath: input.archivePath,
      sqliteBusyTimeoutMs: this.dependencies.sqliteBusyTimeoutMs,
      consume: ({ chunks, inventory, relationships }) =>
        readPortableArchive({
          cryptoPolicy: this.cryptoPolicy,
          chunks,
          passphrase: input.passphrase,
          inventory,
          relationships,
        }),
    });
    const targetDatabaseSchemaVersion = highestAvailableMigrationVersion(this.dependencies.migrationsDir);
    validateArchive(inspected.result, targetDatabaseSchemaVersion);
    this.discardExistingOperation(input.userId, input.nowMs);
    const target = inspectPortableRestoreTarget({
      database: this.dependencies.database,
      currentRestoreOperationId: null,
    });
    if (target.bootstrapUserId !== input.userId) throw invalid('request user is not the exact empty bootstrap user');
    const nextRestoreEpoch = Math.max(this.dependencies.lifecyclePair.restoreEpoch, inspected.result.restoreEpoch) + 1;
    if (!Number.isSafeInteger(nextRestoreEpoch)) throw invalid('next restore epoch is unsafe');
    const operation = this.dependencies.operations.createPreviewed({
      operationId,
      userId: input.userId,
      archiveFileIdentity: inspected.identity,
      expectedStoreRevision: lifecycle.launcherControl.storeRevision,
      expectedActivePairRevision: lifecycle.launcherControl.activePairRevision,
      targetEmptyStateDigest: target.targetEmptyDigest,
      targetRestoreEpoch: this.dependencies.lifecyclePair.restoreEpoch,
      nextRestoreEpoch,
      createdAtMs: input.nowMs,
    });
    return Object.freeze({
      operationId,
      previewBindingDigest: operation.previewBindingDigest,
      archiveFileBytes: Number(BigInt(operation.archiveFileIdentity.sizeBytesDecimal)),
      targetDatabaseSchemaVersion,
      archive: inspected.result,
      target,
    });
  }

  cancel(input: { readonly userId: string; readonly operationId: string; readonly nowMs: number }): void {
    const operation = this.dependencies.operations.find(input.operationId);
    if (
      operation === null ||
      operation.userId !== input.userId ||
      operation.state !== 'PREVIEWED' ||
      !this.dependencies.operations.remove(operation.operationId, operation.userId, operation.updatedAtMs)
    ) {
      throw invalid('restore preview is absent or no longer cancellable');
    }
  }

  async confirm(input: {
    readonly userId: string;
    readonly operationId: string;
    readonly previewBindingDigest: string;
    readonly archivePath: string;
    readonly passphrase: string;
    readonly nowMs: number;
  }): Promise<PortableRestoreAccepted> {
    let operation = this.requireOperation(input);
    const confirmation = await this.authenticate(input, operation);
    const schemaVersion = highestAvailableMigrationVersion(this.dependencies.migrationsDir);
    validateArchive(confirmation, schemaVersion);
    if (Math.max(operation.targetRestoreEpoch, confirmation.restoreEpoch) + 1 !== operation.nextRestoreEpoch) {
      throw invalid('authenticated archive restore epoch differs from preview');
    }
    if (operation.state === 'PREVIEWED') {
      this.dependencies.sessions.revokeAll();
      this.dependencies.sessionBootstrap.invalidateTickets();
      const target = this.inspectTarget(operation.operationId);
      if (
        !this.dependencies.operations.confirm({
          operationId: operation.operationId,
          expectedPreviewBindingDigest: input.previewBindingDigest,
          archiveFileIdentity: operation.archiveFileIdentity,
          targetEmptyStateDigest: target.targetEmptyDigest,
          confirmedAtMs: input.nowMs,
        })
      )
        throw invalid('preview confirmation binding changed');
      operation = this.requireOperation(input);
    }
    const { pair, freshAttestation } = await this.ensureValidatedTarget(operation, input, confirmation, schemaVersion);
    operation = this.dependencies.operations.find(operation.operationId)!;
    const staging =
      freshAttestation ??
      attestPortableStagingGeneration({
        pair,
        installationId: this.dependencies.installationId,
        controlCenterPort: this.dependencies.controlCenterPort,
        restore: {
          archive: confirmation,
          restoreEpoch: operation.nextRestoreEpoch,
          checks: {
            quickCheck: 'PASSED',
            foreignKeyCheck: 'PASSED',
            ownerReferentialCheck: 'PASSED',
            portableRoundTripCheck: 'PASSED',
            dbBindingCheck: 'PASSED',
          },
        },
        validatedAtMs: operation.confirmedAtMs!,
      });
    const handoff = portableRestoreHandoffDigest({
      operation,
      previousPair: this.dependencies.lifecyclePair,
      targetPair: pair,
      stagingValidationReceipt: staging,
    });
    if (operation.state === 'VALIDATED') {
      if (!this.dependencies.operations.prepareHandoff(operation.operationId, handoff, input.nowMs)) throw invalid('handoff preparation changed');
      operation = this.dependencies.operations.find(operation.operationId)!;
    }
    if (operation.state !== 'HANDOFF_PREPARED' && operation.state !== 'HANDED_OFF') throw invalid('restore is not handoff prepared');
    if (operation.handoffDigest !== handoff) throw invalid('recovered handoff digest differs');

    this.dependencies.admissionGate.close();
    let accepted = false;
    try {
      try {
        await this.activation.accept({
          operationId: operation.operationId,
          targetPair: pair,
          stagingValidationReceipt: staging,
          baton: this.dependencies.lifecycleBaton,
          nowMs: input.nowMs,
          drainMutations: this.dependencies.drainOwnerWrites,
          recheckEmptyTargetDigest: () => this.inspectTarget(operation.operationId).targetEmptyDigest,
        });
        accepted = true;
      } catch (error) {
        try {
          this.failUnacceptedHandoff(operation.operationId, pair, input.nowMs);
        } catch (cleanupError) {
          const detail = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
          throw new AggregateError([error, cleanupError], `portable restore handoff and cleanup both failed: ${detail}`);
        }
        throw error;
      }
    } finally {
      if (!accepted) {
        this.dependencies.admissionGate.open();
        this.dependencies.resumeOwnerWrites();
      }
    }
    return Object.freeze({ operationId: operation.operationId, state: 'ACCEPTED_FOR_RESTART', reconnect: true });
  }

  /** The HTTP adapter calls this only after the accepted response has left Fastify. */
  finishAcceptedResponse(): void {
    this.dependencies.scheduleGracefulExit();
  }

  private failUnacceptedHandoff(operationId: string, pair: ActivePair, nowMs: number): void {
    const lifecycle = this.dependencies.lifecycleStore.read();
    if (
      lifecycle === null ||
      lifecycle.coordinatorPayload.currentOperation !== null ||
      lifecycle.coordinatorPayload.terminalReceipts.some((receipt) => receipt.operationId === operationId) ||
      lifecycle.launcherControl.operationControl !== null ||
      lifecycle.launcherControl.applicationBarrier.mode !== 'OPEN' ||
      lifecycle.launcherControl.installationState.mode !== 'ACTIVE' ||
      lifecycle.launcherControl.installationState.activePair.pairId !== this.dependencies.lifecyclePair.pairId
    ) {
      throw invalid('cannot prove that lifecycle declined the restore baton');
    }
    if (!this.dependencies.operations.markCleanupPending(operationId, 'HANDOFF_PREPARATION_FAILED', nowMs)) {
      throw invalid('handoff cleanup transition changed');
    }
    removeLifecycleDataGeneration(pair, this.dependencies.layout);
    if (!this.dependencies.operations.failAfterCleanup(operationId, 'HANDOFF_PREPARATION_FAILED', nowMs)) {
      throw invalid('handoff cleanup completion changed');
    }
  }

  private discardExistingOperation(userId: string, nowMs: number): void {
    let operation = this.dependencies.operations.findForUser(userId);
    if (operation === null) return;
    const lifecycle = this.dependencies.lifecycleStore.read();
    const accepted = lifecycle?.coordinatorPayload.currentOperation;
    if (accepted?.operationId === operation.operationId) {
      throw invalid('existing restore operation is owned by the installation lifecycle');
    }
    if (operation.state === 'HANDED_OFF') {
      const terminal = lifecycle?.coordinatorPayload.terminalReceipts.find(({ operationId }) => operationId === operation!.operationId);
      if (terminal === undefined || terminal.kind !== 'PORTABLE_RESTORE_ACTIVATION' || terminal.outcome === 'COMPLETED') {
        throw invalid('handed-off restore has no reusable terminal failure receipt');
      }
    }
    if (operation.stagingDataGenerationId !== null) {
      if (!['CLEANUP_PENDING', 'FAILED', 'HANDED_OFF'].includes(operation.state)) {
        if (!this.dependencies.operations.markCleanupPending(operation.operationId, 'RESTORE_REPLACED', nowMs)) {
          throw invalid('existing restore cleanup transition changed');
        }
        operation = this.dependencies.operations.find(operation.operationId)!;
      }
      const dataGenerationId = operation.stagingDataGenerationId;
      if (dataGenerationId === null) throw invalid('existing restore lost its staging identity');
      const expectedDataDir = join(this.dependencies.layout.generationsRoot, 'data', dataGenerationId);
      if (existsSync(expectedDataDir)) {
        const root = prepareDataGenerationRoot({
          generationsRoot: this.dependencies.layout.generationsRoot,
          dataGenerationId,
          activePairBindingId: bindingId(operation.operationId),
          installationId: this.dependencies.installationId,
          controlCenterPort: this.dependencies.controlCenterPort,
          platform: this.dependencies.lifecyclePair.platform,
        });
        removeLifecycleDataGeneration(
          targetPair({
            previous: this.dependencies.lifecyclePair,
            operationId: operation.operationId,
            ...root,
            restoreEpoch: operation.nextRestoreEpoch,
            schemaVersion: highestAvailableMigrationVersion(this.dependencies.migrationsDir),
          }),
          this.dependencies.layout,
        );
      }
    }
    if (!this.dependencies.operations.remove(operation.operationId, operation.userId, operation.updatedAtMs)) {
      throw invalid('existing restore operation changed during cleanup');
    }
  }

  private requirePreviewLifecycle() {
    const current = this.dependencies.lifecycleStore.read();
    if (
      current === null ||
      current.launcherControl.installationState.mode !== 'ACTIVE' ||
      current.launcherControl.applicationBarrier.mode !== 'OPEN' ||
      current.launcherControl.operationControl !== null ||
      current.coordinatorPayload.currentOperation !== null ||
      current.launcherControl.installationState.activePair.pairId !== this.dependencies.lifecyclePair.pairId
    ) {
      throw invalid('installation lifecycle is not available for restore preview');
    }
    return current;
  }

  private requireOperation(input: {
    readonly operationId: string;
    readonly userId: string;
    readonly previewBindingDigest: string;
  }): PortableRestoreOperationView {
    const operation = this.dependencies.operations.find(input.operationId);
    if (
      operation === null ||
      operation.userId !== input.userId ||
      operation.previewBindingDigest !== input.previewBindingDigest ||
      !['PREVIEWED', 'CONFIRMED', 'STAGING', 'VALIDATED', 'HANDOFF_PREPARED', 'HANDED_OFF'].includes(operation.state)
    ) {
      throw invalid('restore operation is absent or unavailable');
    }
    return operation;
  }

  private inspectTarget(operationId: string): PortableRestoreTargetInspection {
    const target = inspectPortableRestoreTarget({
      database: this.dependencies.database,
      currentRestoreOperationId: operationId,
    });
    const operation = this.dependencies.operations.find(operationId);
    if (operation === null || target.targetEmptyDigest !== operation.targetEmptyStateDigest || target.bootstrapUserId !== operation.userId)
      throw invalid('empty target changed');
    return target;
  }

  private async authenticate(
    input: { readonly operationId: string; readonly archivePath: string; readonly passphrase: string },
    operation: PortableRestoreOperationView,
  ): Promise<PortableArchiveSemanticReadReceipt> {
    const inspected = await runPortableRestoreReadPass({
      dataDir: this.dependencies.dataDir,
      operationId: input.operationId,
      pass: 'restore-confirm',
      requestedPath: input.archivePath,
      expectedIdentity: operation.archiveFileIdentity,
      sqliteBusyTimeoutMs: this.dependencies.sqliteBusyTimeoutMs,
      consume: ({ chunks, inventory, relationships }) =>
        readPortableArchive({
          cryptoPolicy: this.cryptoPolicy,
          chunks,
          passphrase: input.passphrase,
          inventory,
          relationships,
        }),
    });
    return inspected.result;
  }

  private async ensureValidatedTarget(
    operation: PortableRestoreOperationView,
    input: {
      readonly operationId: string;
      readonly archivePath: string;
      readonly passphrase: string;
      readonly nowMs: number;
    },
    confirmation: PortableArchiveSemanticReadReceipt,
    schemaVersion: number,
  ): Promise<{ readonly pair: ActivePair; readonly freshAttestation: ReturnType<typeof attestPortableStagingGeneration> | null }> {
    const staging = portableRestoreStagingIdentity(operation.operationId);
    const { dataGenerationId, activePairBindingId, generationPathToken: pathToken } = staging;
    if (operation.state === 'CONFIRMED') {
      if (
        !this.dependencies.operations.beginStaging({
          operationId: operation.operationId,
          stagingDataGenerationId: dataGenerationId,
          stagingGenerationPathToken: pathToken,
          nowMs: input.nowMs,
        })
      )
        throw invalid('staging allocation changed');
      operation = this.dependencies.operations.find(operation.operationId)!;
    }
    if (operation.stagingDataGenerationId !== dataGenerationId || operation.stagingGenerationPathToken !== pathToken) {
      throw invalid('staging identity differs from the deterministic operation target');
    }
    if (operation.state === 'VALIDATED' || operation.state === 'HANDOFF_PREPARED' || operation.state === 'HANDED_OFF') {
      const expectedDataDir = join(this.dependencies.layout.generationsRoot, 'data', dataGenerationId);
      if (!existsSync(expectedDataDir)) throw invalid('handoff-prepared staging generation is absent');
      const root = prepareDataGenerationRoot({
        generationsRoot: this.dependencies.layout.generationsRoot,
        dataGenerationId,
        activePairBindingId,
        installationId: this.dependencies.installationId,
        controlCenterPort: this.dependencies.controlCenterPort,
        platform: this.dependencies.lifecyclePair.platform,
      });
      const pair = targetPair({
        previous: this.dependencies.lifecyclePair,
        operationId: operation.operationId,
        ...root,
        restoreEpoch: operation.nextRestoreEpoch,
        schemaVersion,
      });
      return { pair, freshAttestation: null };
    }
    if (operation.state !== 'STAGING') throw invalid('staging state is invalid');
    const expectedDataDir = join(this.dependencies.layout.generationsRoot, 'data', dataGenerationId);
    if (existsSync(expectedDataDir)) {
      const existingRoot = prepareDataGenerationRoot({
        generationsRoot: this.dependencies.layout.generationsRoot,
        dataGenerationId,
        activePairBindingId,
        installationId: this.dependencies.installationId,
        controlCenterPort: this.dependencies.controlCenterPort,
        platform: this.dependencies.lifecyclePair.platform,
      });
      removeLifecycleDataGeneration(
        targetPair({
          previous: this.dependencies.lifecyclePair,
          operationId: operation.operationId,
          ...existingRoot,
          restoreEpoch: operation.nextRestoreEpoch,
          schemaVersion,
        }),
        this.dependencies.layout,
      );
    }
    const root = prepareDataGenerationRoot({
      generationsRoot: this.dependencies.layout.generationsRoot,
      dataGenerationId,
      activePairBindingId,
      installationId: this.dependencies.installationId,
      controlCenterPort: this.dependencies.controlCenterPort,
      platform: this.dependencies.lifecyclePair.platform,
    });
    const pair = targetPair({
      previous: this.dependencies.lifecyclePair,
      operationId: operation.operationId,
      ...root,
      restoreEpoch: operation.nextRestoreEpoch,
      schemaVersion,
    });
    let database: ReturnType<typeof openDatabase> | null = null;
    try {
      const databasePath = dataGenerationDatabasePath(root.dataDir);
      database = openDatabase(databasePath, this.dependencies.sqliteBusyTimeoutMs);
      runMigrations(database, this.dependencies.migrationsDir);
      const restored = await runPortableRestoreReadPass({
        dataDir: this.dependencies.dataDir,
        operationId: input.operationId,
        pass: 'restore-stage',
        requestedPath: input.archivePath,
        expectedIdentity: operation.archiveFileIdentity,
        sqliteBusyTimeoutMs: this.dependencies.sqliteBusyTimeoutMs,
        consume: ({ chunks, inventory, relationships }) =>
          restorePortableArchiveToStaging({
            cryptoPolicy: this.cryptoPolicy,
            database: database!,
            readModelPublication: this.dependencies.readModelPublication,
            chunks,
            passphrase: input.passphrase,
            inventory,
            relationships,
            restoredAtMs: operation.confirmedAtMs!,
            targetRestoreEpoch: operation.targetRestoreEpoch,
            installation: {
              installationId: this.dependencies.installationId,
              controlCenterPort: this.dependencies.controlCenterPort,
              dataGenerationId,
              activePairBindingId,
            },
          }),
      });
      if (
        restored.result.restoreEpoch !== operation.nextRestoreEpoch ||
        restored.result.archive.publicHeader.archiveId !== confirmation.publicHeader.archiveId
      ) {
        throw invalid('staging restore differs from confirmed archive');
      }
      database.disableWriteAheadLog();
      database.close();
      database = null;
      const attested = attestPortableStagingGeneration({
        pair,
        installationId: this.dependencies.installationId,
        controlCenterPort: this.dependencies.controlCenterPort,
        restore: restored.result,
        validatedAtMs: operation.confirmedAtMs!,
      });
      if (attested.restoreEpoch !== operation.nextRestoreEpoch) throw invalid('staging attestation restore epoch differs');
      if (operation.state === 'STAGING' && !this.dependencies.operations.markValidated(operation.operationId, input.nowMs)) {
        throw invalid('validated transition changed');
      }
      return { pair, freshAttestation: attested };
    } catch (error) {
      if (database?.isOpen) database.close();
      const live = this.dependencies.operations.find(operation.operationId);
      if (live !== null && ['STAGING', 'VALIDATED'].includes(live.state)) {
        this.dependencies.operations.markCleanupPending(operation.operationId, 'STAGING_VALIDATION_FAILED', input.nowMs);
        try {
          if (existsSync(root.dataDir)) removeLifecycleDataGeneration(pair, this.dependencies.layout);
          this.dependencies.operations.failAfterCleanup(operation.operationId, 'STAGING_VALIDATION_FAILED', input.nowMs);
        } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], 'portable staging restore and cleanup both failed');
        }
      }
      throw error;
    }
  }
}
