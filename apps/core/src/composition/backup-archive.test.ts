import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import {
  BACKUP_CHUNK_SIZE_BYTES,
  BACKUP_FORMAT_VERSION,
  BACKUP_KEY_ACCOUNT,
  BACKUP_KEY_SERVICE,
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
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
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

describe('SAPBK02 chunked archive', () => {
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

  it('streams multiple authenticated chunks and validates the final manifest', async () => {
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
    expect(written).toMatchObject({ formatVersion: BACKUP_FORMAT_VERSION, chunkCount: 2 });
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
