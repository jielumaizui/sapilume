import { createCipheriv, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import { runAllCleanups } from '../support/resource-cleanup.js';
import {
  BACKUP_CHUNK_SIZE_BYTES,
  BACKUP_FORMAT_VERSION,
  BACKUP_KEY_ACCOUNT,
  BACKUP_KEY_SERVICE,
  BackupArchiveHandleClosureFailed,
  type BackupArchiveIncompatible,
  BackupAuthenticationFailed,
  BackupKeyInvalid,
  BackupKeyMissing,
  ensureBackupKey,
  inspectBackupArchive,
  openOwnerOnlyOutputFile,
  readBackupKey,
  restoreBackupArchiveToFile,
  writeBackupArchive,
} from './backup-archive.js';

const directories: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-sapbk02-'));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  runAllCleanups(
    'backup archive fixture cleanup failed',
    directories
      .splice(0)
      .reverse()
      .map((directory) => () => rmSync(directory, { recursive: true, force: true })),
  );
});

function manifest() {
  return {
    schemaVersion: 1,
    createdAtMs: 1_760_000_000_000,
    installationId: 'installation-1',
    inventory: {
      sources: 2,
      sourceRevisions: 3,
      cognitions: 4,
      pendingOwnerWork: 5,
      deletionTombstones: 6,
      dataUseGrants: 7,
    },
  } as const;
}

const BACKUP_ARCHIVE_MULTIPHASE_TEST_OPTIONS = process.platform === 'win32' ? { timeout: 3 * 5_000 } : {};

describe('SAPBK02 chunked archive', () => {
  it.each(['empty', 'deep-root', 'unknown-field'] as const)('classifies an authenticated invalid manifest as a domain error (%s)', async (invalidKind) => {
    const root = temporaryDirectory();
    const databasePath = join(root, 'source.db');
    const archivePath = join(root, 'invalid-manifest.sapbk');
    const key = randomBytes(32);
    writeFileSync(databasePath, Buffer.from('archive framing fixture'));
    const written = await writeBackupArchive({ key, databasePath, archivePath, manifest: manifest() });
    const deep = `${'['.repeat(30_000)}0${']'.repeat(30_000)}`;
    const rawManifest = invalidKind === 'empty' ? '{}' : invalidKind === 'deep-root' ? deep : `${JSON.stringify(written).slice(0, -1)},"unknown":${deep}}`;
    const archive = readFileSync(archivePath);
    const header = archive.subarray(0, 40);
    const finalOffset = 40 + 44 + archive.readUInt32BE(40 + 12);
    expect(archive[finalOffset]).toBe(0x7f);
    const metadata = Buffer.from(archive.subarray(finalOffset, finalOffset + 16));
    metadata.writeUInt32BE(Buffer.byteLength(rawManifest), 12);
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(Buffer.concat([header, metadata]));
    const ciphertext = Buffer.concat([cipher.update(rawManifest, 'utf8'), cipher.final()]);
    const invalid = Buffer.concat([archive.subarray(0, finalOffset), metadata, nonce, cipher.getAuthTag(), ciphertext]);
    writeFileSync(archivePath, invalid);
    await expect(inspectBackupArchive({ key, archivePath, maxSchemaVersion: 1 })).rejects.toMatchObject({
      code: 'BACKUP_ARCHIVE_INVALID',
      message: expect.stringContaining('manifest failed validation'),
    });
    expect(readFileSync(archivePath)).toEqual(invalid);
    expect(readFileSync(databasePath, 'utf8')).toBe('archive framing fixture');
  });

  it('preserves Windows sealing and close failures in order', async () => {
    const primary = new Error('seal failed');
    const cleanup = new Error('close failed');
    await expect(
      openOwnerOnlyOutputFile({
        openFile: async () => ({
          close: async () => {
            throw cleanup;
          },
        }),
        windows: true,
        seal: () => {
          throw primary;
        },
      }),
    ).rejects.toMatchObject({ errors: [primary, cleanup], closeFailures: [{ owner: 'destination', error: cleanup }] });
  });

  it('closes a newly opened output when Windows owner-only sealing fails', async () => {
    const failure = new Error('seal failed');
    let closed = false;

    await expect(
      openOwnerOnlyOutputFile({
        openFile: () =>
          Promise.resolve({
            close: () => {
              closed = true;
              return Promise.resolve();
            },
          }),
        windows: true,
        seal: () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
    expect(closed).toBe(true);
  });

  it('streams multiple authenticated chunks and validates the final manifest', BACKUP_ARCHIVE_MULTIPHASE_TEST_OPTIONS, async () => {
    const directory = temporaryDirectory();
    const databasePath = join(directory, 'source.db');
    const archivePath = join(directory, 'backup.sapbk');
    const restoredPath = join(directory, 'restored.db');
    const database = randomBytes(BACKUP_CHUNK_SIZE_BYTES + 19_337);
    const key = randomBytes(32);
    const writeProgress: number[] = [];
    const restoreProgress: number[] = [];
    writeFileSync(databasePath, database);

    const written = await writeBackupArchive({
      key,
      databasePath,
      archivePath,
      manifest: manifest(),
      onProgress: (processed) => writeProgress.push(processed),
    });
    expect(written).toMatchObject({ formatVersion: BACKUP_FORMAT_VERSION, chunkCount: 2, schemaFamily: 'sapilume-global-v1', payloadKind: 'RUNTIME' });
    await expect(inspectBackupArchive({ key, archivePath, maxSchemaVersion: 1 })).resolves.toEqual(written);
    const restored = await restoreBackupArchiveToFile({
      key,
      archivePath,
      databasePath: restoredPath,
      maxSchemaVersion: 1,
      onProgress: (processed) => restoreProgress.push(processed),
    });
    expect(restored).toEqual(written);
    expect(readFileSync(restoredPath)).toEqual(database);
    expect(writeProgress).toEqual([0, BACKUP_CHUNK_SIZE_BYTES, database.byteLength]);
    expect(restoreProgress[0]).toBe(0);
    expect(restoreProgress.at(-1)).toBeGreaterThan(database.byteLength);
  });

  it.each([
    { name: 'source', failedOwners: ['source'] as const },
    { name: 'destination', failedOwners: ['destination'] as const },
    { name: 'both handles', failedOwners: ['source', 'destination'] as const },
  ])('rejects a completed archive when $name close fails after attempting both handles', async ({ failedOwners }) => {
    const directory = temporaryDirectory();
    const databasePath = join(directory, 'source.db');
    const archivePath = join(directory, 'backup.sapbk');
    const closeErrors = new Map(failedOwners.map((owner) => [owner, new Error(`${owner} close failed`)]));
    const closeAttempts: string[] = [];
    writeFileSync(databasePath, randomBytes(512));

    let observed: unknown;
    try {
      await writeBackupArchive(
        { key: randomBytes(32), databasePath, archivePath, manifest: manifest() },
        {
          closeHandle: async (handle, owner) => {
            closeAttempts.push(owner);
            await handle.close();
            const failure = closeErrors.get(owner);
            if (failure !== undefined) throw failure;
          },
        },
      );
    } catch (error) {
      observed = error;
    }

    expect(closeAttempts).toEqual(['source', 'destination']);
    expect(observed).toBeInstanceOf(BackupArchiveHandleClosureFailed);
    const failure = observed as BackupArchiveHandleClosureFailed;
    expect(failure.closeFailures.map((entry) => entry.owner)).toEqual(failedOwners);
    expect(failure.errors).toEqual(failedOwners.map((owner) => closeErrors.get(owner)));
  });

  it('keeps the body failure primary while aggregating both close failures', async () => {
    const directory = temporaryDirectory();
    const databasePath = join(directory, 'source.db');
    const archivePath = join(directory, 'backup.sapbk');
    const primary = new Error('archive body failed');
    const sourceClose = new Error('source close failed');
    const destinationClose = new Error('destination close failed');
    const closeAttempts: string[] = [];
    writeFileSync(databasePath, randomBytes(512));

    let observed: unknown;
    try {
      await writeBackupArchive(
        {
          key: randomBytes(32),
          databasePath,
          archivePath,
          manifest: manifest(),
          onProgress: () => {
            throw primary;
          },
        },
        {
          closeHandle: async (handle, owner) => {
            closeAttempts.push(owner);
            await handle.close();
            throw owner === 'source' ? sourceClose : destinationClose;
          },
        },
      );
    } catch (error) {
      observed = error;
    }

    expect(closeAttempts).toEqual(['source', 'destination']);
    expect(observed).toBeInstanceOf(BackupArchiveHandleClosureFailed);
    const failure = observed as BackupArchiveHandleClosureFailed;
    expect(failure.cause).toBe(primary);
    expect(failure.errors).toEqual([primary, sourceClose, destinationClose]);
    expect(failure.closeFailures.map((entry) => entry.owner)).toEqual(['source', 'destination']);
  });

  it('returns one authentication error for a wrong key or tampered record', async () => {
    const directory = temporaryDirectory();
    const source = join(directory, 'source.db');
    const archive = join(directory, 'backup.sapbk');
    writeFileSync(source, randomBytes(512));
    const key = randomBytes(32);
    await writeBackupArchive({ key, databasePath: source, archivePath: archive, manifest: manifest() });

    await expect(
      restoreBackupArchiveToFile({
        key: randomBytes(32),
        archivePath: archive,
        databasePath: join(directory, 'wrong.db'),
        maxSchemaVersion: 1,
      }),
    ).rejects.toBeInstanceOf(BackupAuthenticationFailed);

    const bytes = readFileSync(archive);
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
    writeFileSync(archive, bytes);
    await expect(
      restoreBackupArchiveToFile({
        key,
        archivePath: archive,
        databasePath: join(directory, 'tampered.db'),
        maxSchemaVersion: 1,
      }),
    ).rejects.toBeInstanceOf(BackupAuthenticationFailed);
  });

  it('rejects SAPBK01 as an unsupported family without a compatibility reader', async () => {
    const directory = temporaryDirectory();
    const legacy = join(directory, 'legacy.sapbk');
    writeFileSync(legacy, Buffer.concat([Buffer.from('SAPBK01', 'ascii'), Buffer.alloc(64)]));
    await expect(
      restoreBackupArchiveToFile({
        key: randomBytes(32),
        archivePath: legacy,
        databasePath: join(directory, 'legacy.db'),
        maxSchemaVersion: 1,
      }),
    ).rejects.toMatchObject({
      code: 'BACKUP_SCHEMA_FAMILY_UNSUPPORTED',
    } satisfies Partial<BackupArchiveIncompatible>);
  });
});

describe('backup key ownership', () => {
  it('creates slot-1 once and reuses it', async () => {
    const store = new InMemorySecureCredentialStore();
    const first = await ensureBackupKey(store);
    expect(await ensureBackupKey(store)).toEqual(first);
    expect(await store.read(BACKUP_KEY_SERVICE, BACKUP_KEY_ACCOUNT)).not.toBeNull();
  });

  it('fails closed for a missing or corrupt key', async () => {
    const missing = new InMemorySecureCredentialStore();
    await expect(readBackupKey(missing)).rejects.toBeInstanceOf(BackupKeyMissing);
    await missing.create(BACKUP_KEY_SERVICE, BACKUP_KEY_ACCOUNT, 'invalid');
    await expect(readBackupKey(missing)).rejects.toBeInstanceOf(BackupKeyInvalid);
  });
});
