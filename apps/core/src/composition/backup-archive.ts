import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { lstat, open, stat } from 'node:fs/promises';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { z } from 'zod';
import { GLOBAL_SCHEMA_FAMILY, GLOBAL_SCHEMA_PAYLOAD_KIND } from '../adapters/sqlite/migrations.js';
import { SecureCredentialAlreadyExists, type SecureCredentialStore } from '../platform/platform-adapter.js';
import { canonicalJson as canonicalJsonShared } from '../support/canonical-json.js';

export const BACKUP_KEY_SERVICE = 'com.sapilume.backup';
export const BACKUP_KEY_ACCOUNT = 'local-backup-key/v1';
export const BACKUP_ARCHIVE_EXTENSION = '.sapbk';
export const BACKUP_FORMAT_VERSION = 2;
export const BACKUP_MAGIC = Buffer.from('SAPBK02\0', 'ascii');
export const BACKUP_CHUNK_SIZE_BYTES = 1_048_576;
export const MAX_BACKUP_DATABASE_BYTES = 8 * 1024 * 1024 * 1024;

const LEGACY_MAGIC = Buffer.from('SAPBK01', 'ascii');
const HEADER_BYTES = 40;
const RECORD_HEADER_BYTES = 44;
const RECORD_METADATA_BYTES = 16;
const FINAL_MANIFEST_MAX_BYTES = 65_536;
const KEY_BYTES = 32;
const CIPHER_SUITE = 1;
const KEY_SLOT = 1;
const DATABASE_CHUNK = 0x01;
const FINAL_MANIFEST = 0x7f;
const ARCHIVE_IO_SEGMENT_BYTES = 16 * 1024;
const NONCE_GENERATION_ATTEMPTS = 32;

interface ClosableOutputHandle {
  close(): Promise<void>;
}

type BackupArchiveFileHandle = Awaited<ReturnType<typeof open>>;
type BackupArchiveHandleOwner = 'source' | 'destination';

export interface BackupArchiveWriterDependencies {
  readonly closeHandle: (handle: BackupArchiveFileHandle, owner: BackupArchiveHandleOwner) => Promise<void>;
}

const backupArchiveWriterDependencies: BackupArchiveWriterDependencies = {
  closeHandle: (handle) => handle.close(),
};
const NO_BACKUP_ARCHIVE_PRIMARY = Symbol('NO_BACKUP_ARCHIVE_PRIMARY');

export class BackupArchiveHandleClosureFailed extends AggregateError {
  readonly code = 'BACKUP_ARCHIVE_HANDLE_CLOSURE_FAILED';
  readonly closeFailures: readonly Readonly<{ owner: BackupArchiveHandleOwner; error: unknown }>[];

  constructor(primary: unknown | typeof NO_BACKUP_ARCHIVE_PRIMARY, closeFailures: readonly Readonly<{ owner: BackupArchiveHandleOwner; error: unknown }>[]) {
    super(
      primary === NO_BACKUP_ARCHIVE_PRIMARY ? closeFailures.map((failure) => failure.error) : [primary, ...closeFailures.map((failure) => failure.error)],
      'backup archive handle closure failed',
      primary === NO_BACKUP_ARCHIVE_PRIMARY ? undefined : { cause: primary },
    );
    this.name = 'BackupArchiveHandleClosureFailed';
    this.closeFailures = Object.freeze([...closeFailures]);
  }
}

/** Internal owner for opening and immediately sealing one Windows output file. */
export async function openOwnerOnlyOutputFile<T extends ClosableOutputHandle>(input: {
  readonly openFile: () => Promise<T>;
  readonly windows: boolean;
  readonly seal: () => void;
}): Promise<T> {
  const handle = await input.openFile();
  try {
    if (input.windows) input.seal();
    return handle;
  } catch (error) {
    try {
      await handle.close();
    } catch (closeError) {
      if (!input.windows) throw closeError;
      throw new BackupArchiveHandleClosureFailed(error, [{ owner: 'destination', error: closeError }]);
    }
    throw error;
  }
}

export const BackupInventorySchema = z
  .object({
    sources: z.number().int().nonnegative(),
    sourceRevisions: z.number().int().nonnegative(),
    cognitions: z.number().int().nonnegative(),
    pendingOwnerWork: z.number().int().nonnegative(),
    deletionTombstones: z.number().int().nonnegative(),
    dataUseGrants: z.number().int().nonnegative(),
  })
  .strict();
export type BackupInventory = z.infer<typeof BackupInventorySchema>;

export const BackupManifestSchema = z
  .object({
    formatVersion: z.literal(BACKUP_FORMAT_VERSION),
    payloadKind: z.string().min(1),
    schemaFamily: z.string().min(1),
    schemaVersion: z.number().int().positive(),
    createdAtMs: z.number().int().positive(),
    installationId: z.string().min(1),
    cipherKeySlot: z.literal(KEY_SLOT),
    cipherSuite: z.literal('AES-256-GCM-CHUNKED'),
    chunkSizeBytes: z.literal(BACKUP_CHUNK_SIZE_BYTES),
    chunkCount: z.number().int().nonnegative(),
    databaseByteLength: z.number().int().positive().max(MAX_BACKUP_DATABASE_BYTES),
    databaseSha256: z.string().regex(/^[a-f0-9]{64}$/),
    inventory: BackupInventorySchema,
  })
  .strict();
export type BackupManifest = z.infer<typeof BackupManifestSchema>;

export type BackupManifestInput = Omit<
  BackupManifest,
  'formatVersion' | 'payloadKind' | 'schemaFamily' | 'cipherKeySlot' | 'cipherSuite' | 'chunkSizeBytes' | 'chunkCount' | 'databaseByteLength' | 'databaseSha256'
>;

export class BackupKeyMissing extends Error {
  readonly code = 'BACKUP_KEY_MISSING';
  constructor() {
    super('no Sapilume backup key exists in the OS credential store');
    this.name = 'BackupKeyMissing';
  }
}

export class BackupKeyInvalid extends Error {
  readonly code = 'BACKUP_KEY_INVALID';
  constructor() {
    super('the stored Sapilume backup key is corrupt');
    this.name = 'BackupKeyInvalid';
  }
}

export class BackupArchiveInvalid extends Error {
  readonly code = 'BACKUP_ARCHIVE_INVALID';
  constructor(detail: string) {
    super(`backup archive is invalid: ${detail}`);
    this.name = 'BackupArchiveInvalid';
  }
}

export class BackupAuthenticationFailed extends Error {
  readonly code = 'BACKUP_AUTHENTICATION_FAILED';
  constructor() {
    super('backup archive authentication failed');
    this.name = 'BackupAuthenticationFailed';
  }
}

export type BackupArchiveIncompatibleCode = 'BACKUP_SCHEMA_FAMILY_UNSUPPORTED' | 'BACKUP_SCHEMA_VERSION_UNSUPPORTED';

export class BackupArchiveIncompatible extends Error {
  constructor(
    readonly code: BackupArchiveIncompatibleCode,
    detail: string,
  ) {
    super(`backup archive is incompatible: ${detail}`);
    this.name = 'BackupArchiveIncompatible';
  }
}

export class BackupResourceLimitExceeded extends Error {
  readonly code = 'BACKUP_RESOURCE_LIMIT_EXCEEDED';
  constructor(detail: string) {
    super(`backup resource limit exceeded: ${detail}`);
    this.name = 'BackupResourceLimitExceeded';
  }
}

function decodeKey(secret: string): Buffer {
  const key = Buffer.from(secret, 'base64url');
  if (key.length !== KEY_BYTES) throw new BackupKeyInvalid();
  return key;
}

export async function ensureBackupKey(store: SecureCredentialStore): Promise<Buffer> {
  const existing = await store.read(BACKUP_KEY_SERVICE, BACKUP_KEY_ACCOUNT);
  if (existing !== null) return decodeKey(existing);
  const key = randomBytes(KEY_BYTES);
  try {
    await store.create(BACKUP_KEY_SERVICE, BACKUP_KEY_ACCOUNT, key.toString('base64url'));
    return key;
  } catch (error) {
    if (!(error instanceof SecureCredentialAlreadyExists)) throw error;
  }
  const raced = await store.read(BACKUP_KEY_SERVICE, BACKUP_KEY_ACCOUNT);
  if (raced === null) throw new BackupKeyMissing();
  return decodeKey(raced);
}

export async function readBackupKey(store: SecureCredentialStore): Promise<Buffer> {
  const existing = await store.read(BACKUP_KEY_SERVICE, BACKUP_KEY_ACCOUNT);
  if (existing === null) throw new BackupKeyMissing();
  return decodeKey(existing);
}

function canonicalJson(value: unknown): string {
  return canonicalJsonShared(value, (detail) => new BackupArchiveInvalid(detail));
}

function buildHeader(archiveId = randomBytes(16)): Buffer {
  const header = Buffer.alloc(HEADER_BYTES);
  BACKUP_MAGIC.copy(header, 0);
  header.writeUInt8(BACKUP_FORMAT_VERSION, 8);
  header.writeUInt8(CIPHER_SUITE, 9);
  header.writeUInt16BE(HEADER_BYTES, 10);
  header.writeUInt32BE(KEY_SLOT, 12);
  archiveId.copy(header, 16);
  header.writeUInt32BE(BACKUP_CHUNK_SIZE_BYTES, 32);
  return header;
}

function parseHeader(header: Buffer): void {
  if (header.subarray(0, LEGACY_MAGIC.length).equals(LEGACY_MAGIC)) {
    throw new BackupArchiveIncompatible('BACKUP_SCHEMA_FAMILY_UNSUPPORTED', 'SAPBK01 archives are not runtime-restorable');
  }
  if (
    header.length !== HEADER_BYTES ||
    !header.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC) ||
    header.readUInt8(8) !== BACKUP_FORMAT_VERSION ||
    header.readUInt8(9) !== CIPHER_SUITE ||
    header.readUInt16BE(10) !== HEADER_BYTES ||
    header.readUInt32BE(12) !== KEY_SLOT ||
    header.readUInt32BE(32) !== BACKUP_CHUNK_SIZE_BYTES ||
    header.readUInt32BE(36) !== 0
  ) {
    throw new BackupArchiveInvalid('header is not canonical SAPBK02');
  }
}

function recordMetadata(kind: number, index: bigint, ciphertextLength: number): Buffer {
  const metadata = Buffer.alloc(RECORD_METADATA_BYTES);
  metadata.writeUInt8(kind, 0);
  metadata.writeBigUInt64BE(index, 4);
  metadata.writeUInt32BE(ciphertextLength, 12);
  return metadata;
}

function encryptRecord(key: Buffer, header: Buffer, kind: number, index: bigint, plaintext: Buffer, nonce: Buffer): readonly Buffer[] {
  const metadata = recordMetadata(kind, index, plaintext.length);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.concat([header, metadata]));
  const ciphertext = cipher.update(plaintext);
  const final = cipher.final();
  if (ciphertext.length + final.length !== plaintext.length) {
    throw new BackupArchiveInvalid('ciphertext length is not canonical');
  }
  return final.length === 0 ? [metadata, nonce, cipher.getAuthTag(), ciphertext] : [metadata, nonce, cipher.getAuthTag(), ciphertext, final];
}

async function writeExactly(handle: Awaited<ReturnType<typeof open>>, buffer: Buffer): Promise<void> {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset);
    if (bytesWritten === 0) throw new BackupArchiveInvalid('archive write made no progress');
    offset += bytesWritten;
  }
}

async function writeExactlyAt(handle: Awaited<ReturnType<typeof open>>, buffer: Buffer, position: number): Promise<void> {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset, position + offset);
    if (bytesWritten === 0) throw new BackupArchiveInvalid('archive write made no progress');
    offset += bytesWritten;
  }
}

async function writeRecordAt(handle: Awaited<ReturnType<typeof open>>, buffers: readonly Buffer[], position: number): Promise<number> {
  let nextPosition = position;
  for (const buffer of buffers) {
    await writeExactlyAt(handle, buffer, nextPosition);
    nextPosition += buffer.length;
  }
  return nextPosition;
}

async function readExactly(handle: Awaited<ReturnType<typeof open>>, buffer: Buffer, position: number, allowEof = false): Promise<boolean> {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, position + offset);
    if (bytesRead === 0) {
      if (allowEof && offset === 0) return false;
      throw new BackupArchiveInvalid('archive is truncated');
    }
    offset += bytesRead;
  }
  return true;
}

export async function writeBackupArchive(
  input: {
    key: Buffer;
    databasePath: string;
    archivePath: string;
    manifest: BackupManifestInput;
    onProgress?: ((processedBytes: number, totalBytes: number) => void) | undefined;
  },
  dependencies: BackupArchiveWriterDependencies = backupArchiveWriterDependencies,
): Promise<BackupManifest> {
  if (input.key.length !== KEY_BYTES) throw new BackupKeyInvalid();
  const databaseStat = await stat(input.databasePath);
  if (!databaseStat.isFile() || databaseStat.size <= 0) {
    throw new BackupArchiveInvalid('SQLite snapshot is missing or empty');
  }
  if (databaseStat.size > MAX_BACKUP_DATABASE_BYTES) {
    throw new BackupResourceLimitExceeded(`database exceeds ${MAX_BACKUP_DATABASE_BYTES} bytes`);
  }
  const header = buildHeader();
  const source = await open(input.databasePath, 'r');
  let destination: Awaited<ReturnType<typeof open>>;
  try {
    destination = await openOwnerOnlyOutputFile({
      openFile: () => open(input.archivePath, 'wx', 0o600),
      windows: process.platform === 'win32',
      seal: () => secureNativeFiles.sealWindowsOwnerOnlyPath(input.archivePath, false),
    });
  } catch (error) {
    try {
      await source.close();
    } catch (closeError) {
      if (process.platform !== 'win32') throw closeError;
      throw new BackupArchiveHandleClosureFailed(error, [{ owner: 'source', error: closeError }]);
    }
    throw error;
  }
  let databaseByteLength = 0;
  let chunkCount = 0;
  let archivePosition = 0;
  let primaryFailure: unknown | typeof NO_BACKUP_ARCHIVE_PRIMARY = NO_BACKUP_ARCHIVE_PRIMARY;
  try {
    const hash = createHash('sha256');
    const usedNonces = new Set<string>();
    const nextNonce = (): Buffer => {
      for (let attempt = 0; attempt < NONCE_GENERATION_ATTEMPTS; attempt += 1) {
        const nonce = randomBytes(12);
        const key = nonce.toString('hex');
        if (usedNonces.has(key)) continue;
        usedNonces.add(key);
        return nonce;
      }
      throw new BackupArchiveInvalid('unique archive nonce generation exhausted');
    };
    input.onProgress?.(0, databaseStat.size);
    await writeExactlyAt(destination, header, archivePosition);
    archivePosition += header.length;
    const ioSegments = [Buffer.allocUnsafe(ARCHIVE_IO_SEGMENT_BYTES), Buffer.allocUnsafe(ARCHIVE_IO_SEGMENT_BYTES)] as const;
    while (databaseByteLength < databaseStat.size) {
      const recordBytes = Math.min(BACKUP_CHUNK_SIZE_BYTES, databaseStat.size - databaseByteLength);
      const metadata = recordMetadata(DATABASE_CHUNK, BigInt(chunkCount), recordBytes);
      const nonce = nextNonce();
      const cipher = createCipheriv('aes-256-gcm', input.key, nonce);
      cipher.setAAD(Buffer.concat([header, metadata]));
      const recordPosition = archivePosition;
      const recordHeader = Buffer.alloc(RECORD_HEADER_BYTES);
      await writeExactlyAt(destination, recordHeader, recordPosition);
      let recordOffset = 0;
      let currentSegment: 0 | 1 = 0;
      await readExactly(source, ioSegments[0].subarray(0, Math.min(ARCHIVE_IO_SEGMENT_BYTES, recordBytes)), databaseByteLength);
      while (recordOffset < recordBytes) {
        const segmentBytes = Math.min(ARCHIVE_IO_SEGMENT_BYTES, recordBytes - recordOffset);
        const plaintext = ioSegments[currentSegment].subarray(0, segmentBytes);
        hash.update(plaintext);
        const ciphertext = cipher.update(plaintext);
        if (ciphertext.length !== plaintext.length) throw new BackupArchiveInvalid('ciphertext length is not canonical');
        const nextOffset = recordOffset + segmentBytes;
        const nextSegment: 0 | 1 = currentSegment === 0 ? 1 : 0;
        const writing = writeExactlyAt(destination, ciphertext, recordPosition + RECORD_HEADER_BYTES + recordOffset);
        if (nextOffset < recordBytes) {
          const next = ioSegments[nextSegment].subarray(0, Math.min(ARCHIVE_IO_SEGMENT_BYTES, recordBytes - nextOffset));
          const reading = readExactly(source, next, databaseByteLength + nextOffset);
          // Cleanup must not close either file while the other I/O is still pending.
          const results = await Promise.allSettled([writing, reading]);
          const failures = results.filter((result) => result.status === 'rejected').map((result) => result.reason);
          if (failures.length === 1) throw failures[0];
          if (failures.length > 1) throw new AggregateError(failures, 'archive overlapping I/O failed');
        } else {
          await writing;
        }
        recordOffset = nextOffset;
        currentSegment = nextSegment;
      }
      const final = cipher.final();
      if (final.length !== 0) throw new BackupArchiveInvalid('ciphertext length is not canonical');
      metadata.copy(recordHeader, 0);
      nonce.copy(recordHeader, RECORD_METADATA_BYTES);
      cipher.getAuthTag().copy(recordHeader, RECORD_METADATA_BYTES + 12);
      await writeExactlyAt(destination, recordHeader, recordPosition);
      databaseByteLength += recordBytes;
      chunkCount += 1;
      archivePosition += RECORD_HEADER_BYTES + recordBytes;
      input.onProgress?.(databaseByteLength, databaseStat.size);
    }
    const manifest = BackupManifestSchema.parse({
      ...input.manifest,
      formatVersion: BACKUP_FORMAT_VERSION,
      payloadKind: GLOBAL_SCHEMA_PAYLOAD_KIND,
      schemaFamily: GLOBAL_SCHEMA_FAMILY,
      cipherKeySlot: KEY_SLOT,
      cipherSuite: 'AES-256-GCM-CHUNKED',
      chunkSizeBytes: BACKUP_CHUNK_SIZE_BYTES,
      chunkCount,
      databaseByteLength,
      databaseSha256: hash.digest('hex'),
    });
    const manifestBytes = Buffer.from(canonicalJson(manifest), 'utf8');
    if (manifestBytes.length === 0 || manifestBytes.length > FINAL_MANIFEST_MAX_BYTES) {
      throw new BackupArchiveInvalid('manifest exceeds the fixed record budget');
    }
    archivePosition = await writeRecordAt(
      destination,
      encryptRecord(input.key, header, FINAL_MANIFEST, BigInt(chunkCount), manifestBytes, nextNonce()),
      archivePosition,
    );
    if (archivePosition !== (await destination.stat()).size) throw new BackupArchiveInvalid('archive length is not canonical');
    await destination.sync();
    return manifest;
  } catch (error) {
    primaryFailure = error;
    throw error;
  } finally {
    const owners = ['source', 'destination'] as const;
    const handles = [source, destination] as const;
    const results = await Promise.allSettled(
      owners.map(async (owner, index) => {
        await dependencies.closeHandle(handles[index]!, owner);
      }),
    );
    const closeFailures = results.flatMap((result, index) => (result.status === 'rejected' ? [{ owner: owners[index]!, error: result.reason } as const] : []));
    if (closeFailures.length > 0) throw new BackupArchiveHandleClosureFailed(primaryFailure, closeFailures);
  }
}

async function consumeBackupArchive(input: {
  key: Buffer;
  archivePath: string;
  maxSchemaVersion: number;
  onDatabaseChunk?: ((chunk: Buffer) => Promise<void>) | undefined;
  onProgress?: ((processedBytes: number, totalBytes: number) => void) | undefined;
}): Promise<BackupManifest> {
  if (input.key.length !== KEY_BYTES) throw new BackupKeyInvalid();
  const archiveStat = await lstat(input.archivePath);
  const maxArchiveBytes = MAX_BACKUP_DATABASE_BYTES + 16 * 1024 * 1024;
  if (!archiveStat.isFile() || archiveStat.isSymbolicLink() || archiveStat.nlink !== 1 || archiveStat.size > maxArchiveBytes) {
    throw new BackupResourceLimitExceeded(`archive exceeds ${maxArchiveBytes} bytes`);
  }
  const source = await open(input.archivePath, 'r');
  let primaryFailure: unknown | typeof NO_BACKUP_ARCHIVE_PRIMARY = NO_BACKUP_ARCHIVE_PRIMARY;
  try {
    const hash = createHash('sha256');
    let position = 0;
    let databaseByteLength = 0;
    let expectedIndex = 0;
    let sawShortChunk = false;
    const seenNonces = new Set<string>();
    const ciphertextSegment = Buffer.allocUnsafe(ARCHIVE_IO_SEGMENT_BYTES);
    const plaintextRecord = Buffer.allocUnsafe(BACKUP_CHUNK_SIZE_BYTES);
    input.onProgress?.(0, archiveStat.size);
    const header = Buffer.alloc(HEADER_BYTES);
    await readExactly(source, header, position);
    parseHeader(header);
    position += HEADER_BYTES;
    for (;;) {
      const recordHeader = Buffer.alloc(RECORD_HEADER_BYTES);
      await readExactly(source, recordHeader, position);
      position += RECORD_HEADER_BYTES;
      const metadata = recordHeader.subarray(0, RECORD_METADATA_BYTES);
      const kind = metadata.readUInt8(0);
      const flags = metadata.readUInt8(1);
      const reserved = metadata.readUInt16BE(2);
      const index = metadata.readBigUInt64BE(4);
      const ciphertextLength = metadata.readUInt32BE(12);
      if (flags !== 0 || reserved !== 0 || index !== BigInt(expectedIndex)) {
        throw new BackupArchiveInvalid('record metadata is not canonical or sequential');
      }
      const limit = kind === DATABASE_CHUNK ? BACKUP_CHUNK_SIZE_BYTES : FINAL_MANIFEST_MAX_BYTES;
      if (ciphertextLength === 0 || ciphertextLength > limit) {
        throw new BackupArchiveInvalid('record length exceeds its fixed budget');
      }
      let plaintext: Buffer;
      try {
        const nonce = recordHeader.subarray(16, 28);
        const nonceKey = nonce.toString('hex');
        if (seenNonces.has(nonceKey)) throw new BackupAuthenticationFailed();
        seenNonces.add(nonceKey);
        const decipher = createDecipheriv('aes-256-gcm', input.key, nonce);
        decipher.setAAD(Buffer.concat([header, metadata]));
        decipher.setAuthTag(recordHeader.subarray(28, 44));
        let recordOffset = 0;
        while (recordOffset < ciphertextLength) {
          const segmentBytes = Math.min(ciphertextSegment.length, ciphertextLength - recordOffset);
          const ciphertext = ciphertextSegment.subarray(0, segmentBytes);
          await readExactly(source, ciphertext, position + recordOffset);
          const decrypted = decipher.update(ciphertext);
          if (decrypted.length !== ciphertext.length) throw new BackupAuthenticationFailed();
          decrypted.copy(plaintextRecord, recordOffset);
          recordOffset += segmentBytes;
        }
        const final = decipher.final();
        if (final.length !== 0) throw new BackupAuthenticationFailed();
        plaintext = plaintextRecord.subarray(0, ciphertextLength);
      } catch (error) {
        if (error instanceof BackupAuthenticationFailed) throw error;
        throw new BackupAuthenticationFailed();
      }
      position += ciphertextLength;
      if (kind === DATABASE_CHUNK) {
        if (sawShortChunk) throw new BackupArchiveInvalid('only the last database chunk may be short');
        sawShortChunk = plaintext.length < BACKUP_CHUNK_SIZE_BYTES;
        databaseByteLength += plaintext.length;
        if (databaseByteLength > MAX_BACKUP_DATABASE_BYTES) {
          throw new BackupResourceLimitExceeded('decrypted database exceeds the product cap');
        }
        hash.update(plaintext);
        await input.onDatabaseChunk?.(plaintext);
        input.onProgress?.(position, archiveStat.size);
        expectedIndex += 1;
        continue;
      }
      if (kind !== FINAL_MANIFEST) throw new BackupArchiveInvalid('unknown record kind');
      let parsed: unknown;
      const rawManifest = plaintext.toString('utf8');
      try {
        parsed = JSON.parse(rawManifest);
      } catch {
        throw new BackupArchiveInvalid('manifest is not valid JSON');
      }
      const result = BackupManifestSchema.safeParse(parsed);
      if (!result.success) throw new BackupArchiveInvalid('manifest failed validation');
      if (canonicalJson(parsed) !== rawManifest) {
        throw new BackupArchiveInvalid('manifest is not canonical JCS JSON');
      }
      const manifest = result.data;
      if (manifest.schemaFamily !== GLOBAL_SCHEMA_FAMILY || manifest.payloadKind !== GLOBAL_SCHEMA_PAYLOAD_KIND) {
        throw new BackupArchiveIncompatible('BACKUP_SCHEMA_FAMILY_UNSUPPORTED', `${manifest.schemaFamily}/${manifest.payloadKind} is not runtime-restorable`);
      }
      if (manifest.schemaVersion > input.maxSchemaVersion) {
        throw new BackupArchiveIncompatible('BACKUP_SCHEMA_VERSION_UNSUPPORTED', `schema v${manifest.schemaVersion} is newer than this build`);
      }
      if (manifest.chunkCount !== expectedIndex || manifest.databaseByteLength !== databaseByteLength || manifest.databaseSha256 !== hash.digest('hex')) {
        throw new BackupAuthenticationFailed();
      }
      const trailing = Buffer.alloc(1);
      if (await readExactly(source, trailing, position, true)) {
        throw new BackupArchiveInvalid('trailing bytes after the final manifest');
      }
      input.onProgress?.(archiveStat.size, archiveStat.size);
      return manifest;
    }
  } catch (error) {
    primaryFailure = error;
    throw error;
  } finally {
    try {
      await source.close();
    } catch (closeError) {
      if (process.platform !== 'win32') throw closeError;
      throw new BackupArchiveHandleClosureFailed(primaryFailure, [{ owner: 'source', error: closeError }]);
    }
  }
}

/** Authenticates the complete bounded SAPBK02 stream and manifest without materializing database plaintext. */
export function inspectBackupArchive(input: {
  readonly key: Buffer;
  readonly archivePath: string;
  readonly maxSchemaVersion: number;
}): Promise<BackupManifest> {
  return consumeBackupArchive(input);
}

export async function restoreBackupArchiveToFile(input: {
  key: Buffer;
  archivePath: string;
  databasePath: string;
  maxSchemaVersion: number;
  onProgress?: ((processedBytes: number, totalBytes: number) => void) | undefined;
}): Promise<BackupManifest> {
  const destination = await openOwnerOnlyOutputFile({
    openFile: () => open(input.databasePath, 'wx', 0o600),
    windows: process.platform === 'win32',
    seal: () => secureNativeFiles.sealWindowsOwnerOnlyPath(input.databasePath, false),
  });
  let primaryFailure: unknown | typeof NO_BACKUP_ARCHIVE_PRIMARY = NO_BACKUP_ARCHIVE_PRIMARY;
  try {
    const manifest = await consumeBackupArchive({
      key: input.key,
      archivePath: input.archivePath,
      maxSchemaVersion: input.maxSchemaVersion,
      onProgress: input.onProgress,
      onDatabaseChunk: (chunk) => writeExactly(destination, chunk),
    });
    await destination.sync();
    return manifest;
  } catch (error) {
    primaryFailure = error;
    throw error;
  } finally {
    try {
      await destination.close();
    } catch (closeError) {
      if (process.platform !== 'win32') throw closeError;
      throw new BackupArchiveHandleClosureFailed(primaryFailure, [{ owner: 'destination', error: closeError }]);
    }
  }
}
