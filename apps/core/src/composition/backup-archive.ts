import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { z } from 'zod';
import {
  SecureCredentialAlreadyExists,
  type SecureCredentialStore,
} from '../platform/platform-adapter.js';

/**
 * Encrypted same-machine backup archive (F0-10). Layout:
 *
 *   [magic "SAPBK01"][12B nonce][16B GCM tag][AES-256-GCM ciphertext]
 *
 * The plaintext is `[4B big-endian manifest length][manifest JSON][SQLite
 * snapshot bytes]`. The 256-bit key lives only in the OS credential store
 * (Keychain) under a fixed same-user account: the archive is a same-machine
 * artifact, and a fixed account keeps restore possible even when the live
 * database (which records the installation id) is unreadable.
 */
export const BACKUP_KEY_SERVICE = 'com.sapilume.backup';
export const BACKUP_KEY_ACCOUNT = 'local-backup-key';
export const BACKUP_ARCHIVE_EXTENSION = '.sapbk';
export const BACKUP_FORMAT_VERSION = 1;

const MAGIC = Buffer.from('SAPBK01', 'ascii');
const NONCE_BYTES = 12;
const KEY_BYTES = 32;
const MANIFEST_LENGTH_BYTES = 4;
const MAX_MANIFEST_BYTES = 1024 * 1024;

export const BackupInventorySchema = z
  .object({
    projects: z.number().int().nonnegative(),
    sources: z.number().int().nonnegative(),
    sourceRevisions: z.number().int().nonnegative(),
    pendingInboxEvents: z.number().int().nonnegative(),
    deletionTombstones: z.number().int().nonnegative(),
    /** F1-02+ archives record the scoped grant count; older manifests read as null. */
    dataUseGrants: z.number().int().nonnegative().nullable().default(null),
  })
  .strict();
export type BackupInventory = z.infer<typeof BackupInventorySchema>;

export const BackupManifestSchema = z
  .object({
    formatVersion: z.literal(BACKUP_FORMAT_VERSION),
    createdAtMs: z.number().int().positive(),
    installationId: z.string().min(1),
    maxMigrationVersion: z.number().int().nonnegative(),
    inventory: BackupInventorySchema,
  })
  .strict();
export type BackupManifest = z.infer<typeof BackupManifestSchema>;

/** No backup key exists in the credential store; restore is impossible. */
export class BackupKeyMissing extends Error {
  readonly code = 'BACKUP_KEY_MISSING';

  constructor() {
    super('no Sapilume backup key exists in the OS credential store');
    this.name = 'BackupKeyMissing';
  }
}

/** The stored backup key is corrupt; it is never silently rotated. */
export class BackupKeyInvalid extends Error {
  readonly code = 'BACKUP_KEY_INVALID';

  constructor() {
    super(
      'the stored Sapilume backup key is corrupt; to reset it, delete the "com.sapilume.backup" ' +
        'item in Keychain Access (existing backups stay unrestorable)',
    );
    this.name = 'BackupKeyInvalid';
  }
}

/** Wrong key, tampering, truncation or structural corruption. */
export class BackupArchiveInvalid extends Error {
  readonly code = 'BACKUP_ARCHIVE_INVALID';

  constructor(detail: string) {
    super(`backup archive is invalid: ${detail}`);
    this.name = 'BackupArchiveInvalid';
  }
}

/** The archive is intact but this core version cannot consume it. */
export class BackupArchiveIncompatible extends Error {
  readonly code = 'BACKUP_ARCHIVE_INCOMPATIBLE';

  constructor(detail: string) {
    super(`backup archive is incompatible: ${detail}`);
    this.name = 'BackupArchiveIncompatible';
  }
}

function decodeKey(secret: string): Buffer {
  const key = Buffer.from(secret, 'base64url');
  if (key.length !== KEY_BYTES) {
    throw new BackupKeyInvalid();
  }
  return key;
}

/**
 * Reads the backup key, creating it on first use. A concurrent creator wins
 * the race; both sides end up with the same stored key.
 */
export async function ensureBackupKey(store: SecureCredentialStore): Promise<Buffer> {
  const existing = await store.read(BACKUP_KEY_SERVICE, BACKUP_KEY_ACCOUNT);
  if (existing !== null) {
    return decodeKey(existing);
  }
  const key = randomBytes(KEY_BYTES);
  try {
    await store.create(BACKUP_KEY_SERVICE, BACKUP_KEY_ACCOUNT, key.toString('base64url'));
    return key;
  } catch (error) {
    if (!(error instanceof SecureCredentialAlreadyExists)) {
      throw error;
    }
  }
  const raced = await store.read(BACKUP_KEY_SERVICE, BACKUP_KEY_ACCOUNT);
  if (raced === null) {
    throw new BackupKeyMissing();
  }
  return decodeKey(raced);
}

/** Reads the backup key for restore; never creates one. */
export async function readBackupKey(store: SecureCredentialStore): Promise<Buffer> {
  const existing = await store.read(BACKUP_KEY_SERVICE, BACKUP_KEY_ACCOUNT);
  if (existing === null) {
    throw new BackupKeyMissing();
  }
  return decodeKey(existing);
}

export function encodeBackupArchive(
  key: Buffer,
  manifest: BackupManifest,
  databaseBytes: Buffer,
): Buffer {
  const manifestBytes = Buffer.from(JSON.stringify(manifest), 'utf8');
  const length = Buffer.alloc(MANIFEST_LENGTH_BYTES);
  length.writeUInt32BE(manifestBytes.byteLength, 0);
  const plaintext = Buffer.concat([length, manifestBytes, databaseBytes]);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([MAGIC, nonce, cipher.getAuthTag(), ciphertext]);
}

/**
 * Authenticates and decodes an archive. Any authentication or structural
 * failure is BACKUP_ARCHIVE_INVALID; a well-formed archive this core cannot
 * consume is BACKUP_ARCHIVE_INCOMPATIBLE. Callers pass the highest migration
 * version this build can apply.
 */
export function decodeBackupArchive(
  key: Buffer,
  archive: Buffer,
  maxAvailableMigrationVersion: number,
): { manifest: BackupManifest; databaseBytes: Buffer } {
  const headerBytes = MAGIC.length + NONCE_BYTES + 16 + MANIFEST_LENGTH_BYTES;
  if (archive.length < headerBytes || !archive.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new BackupArchiveInvalid('not a Sapilume backup archive');
  }
  const nonce = archive.subarray(MAGIC.length, MAGIC.length + NONCE_BYTES);
  const tag = archive.subarray(MAGIC.length + NONCE_BYTES, MAGIC.length + NONCE_BYTES + 16);
  const ciphertext = archive.subarray(MAGIC.length + NONCE_BYTES + 16);
  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new BackupArchiveInvalid('decryption failed (wrong key or corrupted archive)');
  }
  if (plaintext.length < MANIFEST_LENGTH_BYTES) {
    throw new BackupArchiveInvalid('manifest missing');
  }
  const manifestLength = plaintext.readUInt32BE(0);
  if (
    manifestLength > MAX_MANIFEST_BYTES ||
    plaintext.length < MANIFEST_LENGTH_BYTES + manifestLength
  ) {
    throw new BackupArchiveInvalid('manifest length is implausible');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      plaintext.subarray(MANIFEST_LENGTH_BYTES, MANIFEST_LENGTH_BYTES + manifestLength).toString('utf8'),
    );
  } catch {
    throw new BackupArchiveInvalid('manifest is not valid JSON');
  }
  const coarse = z.object({ formatVersion: z.number().int() }).safeParse(parsed);
  if (!coarse.success) {
    throw new BackupArchiveInvalid('manifest has no format version');
  }
  if (coarse.data.formatVersion !== BACKUP_FORMAT_VERSION) {
    throw new BackupArchiveIncompatible(
      `format version ${coarse.data.formatVersion} is not supported by this build`,
    );
  }
  const manifest = BackupManifestSchema.safeParse(parsed);
  if (!manifest.success) {
    throw new BackupArchiveInvalid('manifest failed validation');
  }
  if (manifest.data.maxMigrationVersion > maxAvailableMigrationVersion) {
    throw new BackupArchiveIncompatible(
      `backup schema v${manifest.data.maxMigrationVersion} is newer than this build (v${maxAvailableMigrationVersion})`,
    );
  }
  return {
    manifest: manifest.data,
    databaseBytes: plaintext.subarray(MANIFEST_LENGTH_BYTES + manifestLength),
  };
}
