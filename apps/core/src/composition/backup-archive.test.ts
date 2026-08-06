import { createCipheriv, randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { InMemorySecureCredentialStore } from '../platform/platform-adapter.js';
import {
  BACKUP_FORMAT_VERSION,
  BACKUP_KEY_ACCOUNT,
  BACKUP_KEY_SERVICE,
  BackupArchiveIncompatible,
  BackupArchiveInvalid,
  BackupKeyInvalid,
  BackupKeyMissing,
  decodeBackupArchive,
  encodeBackupArchive,
  ensureBackupKey,
  readBackupKey,
  type BackupManifest,
} from './backup-archive.js';

function makeManifest(overrides: Partial<BackupManifest> = {}): BackupManifest {
  return {
    formatVersion: BACKUP_FORMAT_VERSION,
    createdAtMs: 1_760_000_000_000,
    installationId: 'installation-1',
    maxMigrationVersion: 10,
    inventory: {
      projects: 2,
      sources: 3,
      sourceRevisions: 9,
      pendingInboxEvents: 1,
      deletionTombstones: 4,
      dataUseGrants: 2,
    },
    ...overrides,
  };
}

describe('backup archive format', () => {
  it('round-trips manifest and database bytes', () => {
    const key = randomBytes(32);
    const manifest = makeManifest();
    const databaseBytes = randomBytes(4096);
    const archive = encodeBackupArchive(key, manifest, databaseBytes);
    const decoded = decodeBackupArchive(key, archive, 10);
    expect(decoded.manifest).toEqual(manifest);
    expect(Buffer.compare(decoded.databaseBytes, databaseBytes)).toBe(0);
  });

  it('produces a fresh nonce per archive (same input encrypts differently)', () => {
    const key = randomBytes(32);
    const databaseBytes = randomBytes(128);
    const first = encodeBackupArchive(key, makeManifest(), databaseBytes);
    const second = encodeBackupArchive(key, makeManifest(), databaseBytes);
    expect(Buffer.compare(first, second)).not.toBe(0);
  });

  it('rejects a wrong key as an invalid archive', () => {
    const archive = encodeBackupArchive(randomBytes(32), makeManifest(), randomBytes(64));
    expect(() => decodeBackupArchive(randomBytes(32), archive, 10)).toThrow(BackupArchiveInvalid);
  });

  it('rejects a tampered ciphertext byte', () => {
    const key = randomBytes(32);
    const archive = encodeBackupArchive(key, makeManifest(), randomBytes(64));
    archive[archive.length - 1] = (archive[archive.length - 1] as number) ^ 0xff;
    expect(() => decodeBackupArchive(key, archive, 10)).toThrow(BackupArchiveInvalid);
  });

  it('rejects a foreign file and a truncated archive', () => {
    const key = randomBytes(32);
    expect(() => decodeBackupArchive(key, Buffer.from('not a backup'), 10)).toThrow(
      BackupArchiveInvalid,
    );
    const archive = encodeBackupArchive(key, makeManifest(), randomBytes(64));
    expect(() => decodeBackupArchive(key, archive.subarray(0, 20), 10)).toThrow(
      BackupArchiveInvalid,
    );
  });

  it('rejects a forged manifest length prefix', () => {
    const key = randomBytes(32);
    const manifest = makeManifest();
    // Hand-build a plaintext whose manifest length runs past the payload.
    const manifestBytes = Buffer.from(JSON.stringify(manifest), 'utf8');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(manifestBytes.length + 65_536);
    const plaintext = Buffer.concat([length, manifestBytes, randomBytes(32)]);
    const nonce = randomBytes(12);
    // Encrypt through the public encoder path is not possible for a forged
    // plaintext, so craft the archive manually with the same layout.
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const archive = Buffer.concat([Buffer.from('SAPBK01', 'ascii'), nonce, cipher.getAuthTag(), ciphertext]);
    expect(() => decodeBackupArchive(key, archive, 10)).toThrow(BackupArchiveInvalid);
  });

  it('rejects an unknown format version as incompatible, not invalid', () => {
    const key = randomBytes(32);
    const future = makeManifest();
    const archive = encodeBackupArchive(
      key,
      { ...future, formatVersion: 2 } as unknown as BackupManifest,
      randomBytes(64),
    );
    expect(() => decodeBackupArchive(key, archive, 10)).toThrow(BackupArchiveIncompatible);
  });

  it('rejects a backup from a newer schema as incompatible', () => {
    const key = randomBytes(32);
    const archive = encodeBackupArchive(key, makeManifest({ maxMigrationVersion: 99 }), randomBytes(64));
    expect(() => decodeBackupArchive(key, archive, 10)).toThrow(BackupArchiveIncompatible);
  });

  it('rejects a structurally corrupt manifest', () => {
    const key = randomBytes(32);
    const manifest = makeManifest();
    const tampered = { ...manifest, inventory: { projects: 'many' } };
    const archive = encodeBackupArchive(key, tampered as unknown as BackupManifest, randomBytes(64));
    expect(() => decodeBackupArchive(key, archive, 10)).toThrow(BackupArchiveInvalid);
  });

  it('never leaks the manifest or database bytes into the ciphertext', () => {
    const key = randomBytes(32);
    const databaseBytes = Buffer.from('SOURCE-OF-TRUTH-CONTENT-MARKER'.repeat(16), 'utf8');
    const archive = encodeBackupArchive(key, makeManifest(), databaseBytes);
    expect(archive.includes('SOURCE-OF-TRUTH-CONTENT-MARKER')).toBe(false);
    expect(archive.includes('installation-1')).toBe(false);
  });
});

describe('backup key in the secure credential store', () => {
  it('creates the key once and reuses it', async () => {
    const store = new InMemorySecureCredentialStore();
    const first = await ensureBackupKey(store);
    const second = await ensureBackupKey(store);
    expect(Buffer.compare(first, second)).toBe(0);
    expect(first.length).toBe(32);
    expect(await store.read(BACKUP_KEY_SERVICE, BACKUP_KEY_ACCOUNT)).not.toBeNull();
  });

  it('readBackupKey fails closed when the key is missing', async () => {
    const store = new InMemorySecureCredentialStore();
    await expect(readBackupKey(store)).rejects.toThrow(BackupKeyMissing);
  });

  it('readBackupKey rejects a corrupt stored value', async () => {
    const store = new InMemorySecureCredentialStore();
    await store.create(BACKUP_KEY_SERVICE, BACKUP_KEY_ACCOUNT, 'too-short');
    await expect(readBackupKey(store)).rejects.toThrow(BackupKeyInvalid);
  });

  it('ensureBackupKey rejects a corrupt stored value instead of rotating it', async () => {
    const store = new InMemorySecureCredentialStore();
    await store.create(BACKUP_KEY_SERVICE, BACKUP_KEY_ACCOUNT, 'not-a-key');
    await expect(ensureBackupKey(store)).rejects.toThrow(BackupKeyInvalid);
  });
});
