import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../adapters/sqlite/database.js';
import type { PortableRestoreOperationStore } from '../modules/data-lifecycle/portable-restore-operation-contract.js';
import { runAllCleanups } from '../support/resource-cleanup.js';
import { portableTestArchive } from '../test-support/portable-archive-test-support.js';
import { createPortableRestoreFixture } from '../test-support/portable-restore-fixture.js';
import { prepareDataGenerationRoot } from './data-generation-materializer.js';
import { portableRestoreStagingIdentity } from './portable-archive-restore.js';
import type { WebSessions } from './web-sessions.js';

const fixtures: ReturnType<typeof createPortableRestoreFixture>[] = [];

/**
 * The real staging writer seals the owner-only database leaf on Windows; a
 * test that simulates crash-partial bytes must reproduce that DACL so the
 * lifecycle cleanup owner accepts its own fixture. No-op off Windows.
 */
const sealOwnerOnly = (path: string): void => {
  if (process.platform === 'win32') secureNativeFiles.sealWindowsOwnerOnlyPath(path, false);
};

afterEach(() => {
  runAllCleanups(
    'portable archive restore fixture cleanup failed',
    fixtures
      .splice(0)
      .reverse()
      .map((ownedFixture) => ownedFixture.cleanup),
  );
});

function fixture(restoreEpoch = 0) {
  const value = createPortableRestoreFixture({ restoreEpoch });
  fixtures.push(value);
  return value;
}

function operationStore(store: PortableRestoreOperationStore, overrides: Partial<PortableRestoreOperationStore>): PortableRestoreOperationStore {
  return new Proxy(store, {
    get(target, property) {
      const override = overrides[property as keyof PortableRestoreOperationStore];
      if (override !== undefined) return override;
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

async function preview(value: ReturnType<typeof fixture>) {
  writeFileSync(value.archivePath, await portableTestArchive(), { mode: 0o600 });
  return value.coordinator.preview({
    userId: value.userId,
    archivePath: value.archivePath,
    passphrase: 'portable restore passphrase',
    nowMs: 10,
  });
}

function confirmInput(value: ReturnType<typeof fixture>, result: Awaited<ReturnType<typeof preview>>) {
  return {
    userId: value.userId,
    operationId: result.operationId,
    previewBindingDigest: result.previewBindingDigest,
    archivePath: value.archivePath,
    passphrase: 'portable restore passphrase',
    nowMs: 11,
  };
}

describe('portable archive restore coordinator', () => {
  it('reuses the immutable default archive corpus without sharing mutable bytes', async () => {
    const first = await portableTestArchive();
    const second = await portableTestArchive();
    expect(first).not.toBe(second);
    expect(first).toEqual(second);
    first.fill(0);
    await expect(portableTestArchive()).resolves.toEqual(second);
  });

  describe('preview and activation transitions', () => {
    let value: ReturnType<typeof fixture>;
    beforeEach(() => {
      value = fixture();
    });

    it('cancels or replaces one preview without leaving a second durable operation', async () => {
      const first = await preview(value);
      value.coordinator.cancel({ userId: value.userId, operationId: first.operationId, nowMs: 11 });
      expect(value.operations.find(first.operationId)).toBeNull();

      const second = await preview(value);
      const third = await value.coordinator.preview({
        userId: value.userId,
        archivePath: value.archivePath,
        passphrase: 'portable restore passphrase',
        nowMs: 12,
      });
      expect(value.operations.find(second.operationId)).toBeNull();
      expect(value.operations.findForUser(value.userId)?.operationId).toBe(third.operationId);
      value.database.close();
    });

    it('authenticates twice, restores a disjoint generation, and hands one exact baton to lifecycle', async () => {
      writeFileSync(value.archivePath, await portableTestArchive(), { mode: 0o600 });
      const preview = await value.coordinator.preview({
        userId: value.userId,
        archivePath: value.archivePath,
        passphrase: 'portable restore passphrase',
        nowMs: 10,
      });
      expect(preview.archive.restoreEpoch).toBe(4);
      const accepted = await value.coordinator.confirm({
        userId: value.userId,
        operationId: preview.operationId,
        previewBindingDigest: preview.previewBindingDigest,
        archivePath: value.archivePath,
        passphrase: 'portable restore passphrase',
        nowMs: 11,
      });
      expect(accepted).toEqual({ operationId: preview.operationId, state: 'ACCEPTED_FOR_RESTART', reconnect: true });
      expect(value.gracefulExit()).toBe(false);
      value.coordinator.finishAcceptedResponse();
      expect(value.operations.find(preview.operationId)?.state).toBe('HANDED_OFF');
      expect(value.database.get<{ count: number }>('SELECT COUNT(*) AS count FROM app_web_sessions')?.count).toBe(0);
      const lifecycle = value.lifecycleStore.read()!;
      expect(lifecycle.coordinatorPayload.currentOperation).toMatchObject({
        operationId: preview.operationId,
        kind: 'PORTABLE_RESTORE_ACTIVATION',
        phasePayload: { phase: 'PREPARED' },
      });
      const target = lifecycle.launcherControl.launcherView!.targetPair;
      expect(target.dataGenerationId).not.toBe(value.pair.dataGenerationId);
      expect(target.executableGenerationId).toBe(value.pair.executableGenerationId);
      expect(target.restoreEpoch).toBe(5);
      const restored = openDatabase(join(target.dataDir, 'sapilume.db'), 5_000);
      try {
        expect(restored.get('SELECT user_id FROM uc_users')).toEqual({ user_id: 'archive-user' });
        expect(restored.get<{ count: number }>('SELECT COUNT(*) AS count FROM dl_portable_restore_operations')?.count).toBe(0);
      } finally {
        restored.close();
      }
      expect(value.gracefulExit()).toBe(true);
      value.database.close();
    });
  });

  it('rejects a replaced archive before creating a staging generation', async () => {
    const value = fixture();
    writeFileSync(value.archivePath, await portableTestArchive(), { mode: 0o600 });
    const preview = await value.coordinator.preview({
      userId: value.userId,
      archivePath: value.archivePath,
      passphrase: 'portable restore passphrase',
      nowMs: 10,
    });
    writeFileSync(value.archivePath, await portableTestArchive('another valid portable passphrase'), {
      flag: 'w',
      mode: 0o600,
    });
    await expect(
      value.coordinator.confirm({
        userId: value.userId,
        operationId: preview.operationId,
        previewBindingDigest: preview.previewBindingDigest,
        archivePath: value.archivePath,
        passphrase: 'another valid portable passphrase',
        nowMs: 11,
      }),
    ).rejects.toThrow();
    expect(value.operations.find(preview.operationId)?.state).toBe('PREVIEWED');
    value.database.close();
  });

  it('advances from the greater target epoch instead of allowing an older archive to lower the fence', async () => {
    const value = fixture(8);
    writeFileSync(value.archivePath, await portableTestArchive(), { mode: 0o600 });
    const preview = await value.coordinator.preview({
      userId: value.userId,
      archivePath: value.archivePath,
      passphrase: 'portable restore passphrase',
      nowMs: 10,
    });
    await value.coordinator.confirm({
      userId: value.userId,
      operationId: preview.operationId,
      previewBindingDigest: preview.previewBindingDigest,
      archivePath: value.archivePath,
      passphrase: 'portable restore passphrase',
      nowMs: 11,
    });
    expect(value.lifecycleStore.read()!.launcherControl.launcherView?.targetPair.restoreEpoch).toBe(9);
    value.database.close();
  });

  it.each(['CONFIRMED', 'STAGING'] as const)('recovers the durable %s phase without a second target owner', async (state) => {
    const value = fixture();
    const result = await preview(value);
    const operation = value.operations.find(result.operationId)!;
    value.sessions.revokeAll();
    expect(
      value.operations.confirm({
        operationId: operation.operationId,
        expectedPreviewBindingDigest: operation.previewBindingDigest,
        archiveFileIdentity: operation.archiveFileIdentity,
        targetEmptyStateDigest: operation.targetEmptyStateDigest,
        confirmedAtMs: 11,
      }),
    ).toBe(true);
    if (state === 'STAGING') {
      const staging = portableRestoreStagingIdentity(operation.operationId);
      expect(
        value.operations.beginStaging({
          operationId: operation.operationId,
          stagingDataGenerationId: staging.dataGenerationId,
          stagingGenerationPathToken: staging.generationPathToken,
          nowMs: 12,
        }),
      ).toBe(true);
      const root = prepareDataGenerationRoot({
        generationsRoot: join(value.pair.dataDir, '..', '..'),
        dataGenerationId: staging.dataGenerationId,
        activePairBindingId: staging.activePairBindingId,
        installationId: value.lifecycleStore.read()!.launcherControl.installationId,
        controlCenterPort: value.lifecycleStore.read()!.launcherControl.controlCenterPort,
        platform: value.pair.platform,
      });
      writeFileSync(join(root.dataDir, 'sapilume.db'), 'partial-crash-bytes', { mode: 0o600 });
      sealOwnerOnly(join(root.dataDir, 'sapilume.db'));
    }
    await expect(
      value.makeCoordinator().confirm({
        ...confirmInput(value, result),
        nowMs: state === 'STAGING' ? 13 : 11,
      }),
    ).resolves.toMatchObject({
      state: 'ACCEPTED_FOR_RESTART',
      reconnect: true,
    });
    expect(value.operations.find(result.operationId)?.state).toBe('HANDED_OFF');
    value.database.close();
  });

  it.each([
    ['VALIDATED', false],
    ['HANDOFF_PREPARED', false],
    ['VALIDATED', true],
    ['HANDOFF_PREPARED', true],
  ] as const)('reattests the %s crash state with corrupted staging=%s before accepting the same baton', async (crashState, corruptStaging) => {
    const value = fixture();
    const result = await preview(value);
    const crash = new Error(`simulated hard crash at ${crashState}`);
    const originalPrepare = value.operations.prepareHandoff.bind(value.operations);
    const crashingStore = operationStore(value.operations, {
      prepareHandoff: (...args) => {
        if (crashState === 'HANDOFF_PREPARED') originalPrepare(...args);
        throw crash;
      },
    });
    await expect(value.makeCoordinator({ operations: crashingStore }).confirm(confirmInput(value, result))).rejects.toBe(crash);
    expect(value.operations.find(result.operationId)?.state).toBe(crashState);
    if (corruptStaging) {
      const stagingId = value.operations.find(result.operationId)!.stagingDataGenerationId!;
      writeFileSync(join(value.pair.dataDir, '..', stagingId, 'sapilume.db'), 'corrupted-during-crash');
      await expect(value.makeCoordinator().confirm(confirmInput(value, result))).rejects.toThrow();
      expect(value.operations.find(result.operationId)?.state).toBe(crashState);
      expect(value.lifecycleStore.read()!.coordinatorPayload.currentOperation).toBeNull();
      return;
    }
    await expect(value.makeCoordinator().confirm(confirmInput(value, result))).resolves.toMatchObject({
      state: 'ACCEPTED_FOR_RESTART',
      reconnect: true,
    });
    expect(value.operations.find(result.operationId)?.state).toBe('HANDED_OFF');
    value.database.close();
  });

  it('keeps a session-revoke crash PREVIEWED and resumes only after a new authenticated confirmation', async () => {
    const value = fixture();
    const result = await preview(value);
    let crashOnce = true;
    const sessions = new Proxy<WebSessions>(value.sessions, {
      get(target, property) {
        if (property === 'revokeAll')
          return () => {
            const revoked = target.revokeAll();
            if (crashOnce) {
              crashOnce = false;
              throw new Error('simulated crash after session revoke');
            }
            return revoked;
          };
        const member = Reflect.get(target, property);
        return typeof member === 'function' ? member.bind(target) : member;
      },
    });
    await expect(value.makeCoordinator({ sessions }).confirm(confirmInput(value, result))).rejects.toThrow('simulated crash after session revoke');
    expect(value.operations.find(result.operationId)?.state).toBe('PREVIEWED');
    expect(value.database.get<{ count: number }>('SELECT COUNT(*) AS count FROM app_web_sessions')?.count).toBe(0);
    await expect(value.makeCoordinator({ sessions }).confirm(confirmInput(value, result))).resolves.toMatchObject({
      state: 'ACCEPTED_FOR_RESTART',
      reconnect: true,
    });
    value.database.close();
  });

  it('reopens lifecycle admission and removes a rejected handoff generation instead of retry-looping', async () => {
    const value = fixture();
    const result = await preview(value);
    const originalPrepare = value.operations.prepareHandoff.bind(value.operations);
    const driftingStore = operationStore(value.operations, {
      prepareHandoff: (...args) => {
        const prepared = originalPrepare(...args);
        const stagingId = value.operations.find(result.operationId)!.stagingDataGenerationId!;
        writeFileSync(join(value.pair.dataDir, '..', stagingId, 'sapilume.db'), 'drifted-after-validation', {
          flag: 'w',
          mode: 0o600,
        });
        return prepared;
      },
    });
    await expect(value.makeCoordinator({ operations: driftingStore }).confirm(confirmInput(value, result))).rejects.toThrow('receipt no longer attests');
    expect(value.operations.find(result.operationId)).toMatchObject({
      state: 'FAILED',
      failureCode: 'HANDOFF_PREPARATION_FAILED',
      stagingDataGenerationId: null,
    });
    expect(value.lifecycleStore.read()!).toMatchObject({
      launcherControl: { applicationBarrier: { mode: 'OPEN' }, operationControl: null },
      coordinatorPayload: { currentOperation: null },
    });
    expect(existsSync(join(value.pair.dataDir, '..', portableRestoreStagingIdentity(result.operationId).dataGenerationId))).toBe(false);
    value.database.close();
  });
});
