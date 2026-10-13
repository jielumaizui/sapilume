import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createSecretKey,
  hkdfSync,
  type KeyObject,
  randomBytes,
  scrypt,
  timingSafeEqual,
} from 'node:crypto';
import { PORTABLE_ARCHIVE_MAX_BYTES } from '../modules/data-lifecycle/portable-archive-limits.js';
import { isPortableArchivePassphrase } from '../modules/data-lifecycle/portable-archive-passphrase.js';
import { canonicalJsonScj1, parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import { settleAsyncIterators } from './async-iterator-settlement.js';

export type PortableArchiveCryptoKey = Buffer | KeyObject;

export interface PortableArchiveCryptoPolicy {
  protectBorrowedKey(key: Buffer): PortableArchiveCryptoKey;
  protectDerivedKey(derived: Buffer): PortableArchiveCryptoKey;
  disposeKey(key: PortableArchiveCryptoKey): void;
}

export const baselinePortableArchiveCryptoPolicy: PortableArchiveCryptoPolicy = {
  protectBorrowedKey: (key) => createSecretKey(key),
  protectDerivedKey: (derived) => derived,
  disposeKey: (key) => {
    if (Buffer.isBuffer(key)) key.fill(0);
  },
};

export { isPortableArchivePassphrase } from '../modules/data-lifecycle/portable-archive-passphrase.js';

const MAGIC = Buffer.from('SAPPA01\0', 'ascii');
const PUBLIC_HEADER_MAX_BYTES = 16 * 1024;
const FRAME_PLAINTEXT_MAX_BYTES = 1024 * 1024;
const ARCHIVE_MAX_BYTES = PORTABLE_ARCHIVE_MAX_BYTES;
const FRAME_MAX_COUNT = 1_048_576;
const OWNER_IDS = ['user-control', 'data-lifecycle', 'source-evidence', 'cognition'] as const;
const SCRYPT = Object.freeze({ name: 'scrypt', N: 131072, r: 8, p: 1, dkLen: 32, maxmem: 256 * 1024 * 1024 });

const FRAME_KINDS = {
  OWNER_METADATA: 0x01,
  OWNER_DATA: 0x02,
  CONTENT: 0x03,
  INVENTORY_CHUNK: 0x04,
  ROOT_INDEX: 0x05,
  EOF: 0x06,
} as const;

const FRAME_KIND_BY_ID = new Map<number, PortableArchiveFrameKind>(Object.entries(FRAME_KINDS).map(([kind, id]) => [id, kind as PortableArchiveFrameKind]));

export type PortableArchiveFrameKind = keyof typeof FRAME_KINDS;

export interface PortableArchiveFrame {
  readonly kind: PortableArchiveFrameKind;
  readonly ownerOrdinal: number;
  readonly plaintext: Uint8Array;
}

/** Authenticated physical frame bytes are exposed only to the semantic codec. */
export interface PortableArchivePhysicalFrame {
  readonly frame: PortableArchiveFrame;
  readonly globalSequence: number;
  readonly header: Buffer;
  readonly ciphertext: Buffer;
  readonly tag: Buffer;
}

/** Derived once per archive before any public owner frame is emitted. */
export interface PortableArchiveFrameContext {
  readonly publicHeader: PortablePublicHeader;
  readonly publicHeaderDigest: string;
  /** Valid only while the frame factory is running; it must not be retained. */
  readonly originAliasKey: Buffer;
}

export interface PortablePublicHeader {
  readonly format: 'SAPPA01';
  readonly formatVersion: 1;
  readonly kdf: typeof SCRYPT;
  readonly aead: 'AES-256-GCM';
  readonly hkdf: 'HKDF-SHA256';
  readonly salt: string;
  readonly archiveId: string;
}

export interface PortableArchiveWriteReceipt {
  readonly publicHeader: PortablePublicHeader;
  readonly publicHeaderDigest: string;
  readonly frameCount: number;
  readonly bytesWritten: number;
}

export interface PortableArchiveReadReceipt {
  readonly publicHeader: PortablePublicHeader;
  readonly publicHeaderDigest: string;
  readonly frameCount: number;
  readonly bytesRead: number;
}

export class PortableArchiveFormatError extends Error {
  readonly code = 'PORTABLE_ARCHIVE_FORMAT_INVALID';

  constructor() {
    super('portable archive is invalid or cannot be authenticated');
    this.name = 'PortableArchiveFormatError';
  }
}

function invalid(): never {
  throw new PortableArchiveFormatError();
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) invalid();
}

async function yieldToApplication(signal: AbortSignal | undefined): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  throwIfAborted(signal);
}

function assertSafeInteger(value: number, maximum: number): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) invalid();
}

function passphraseBytes(passphrase: string): Buffer {
  if (!isPortableArchivePassphrase(passphrase)) invalid();
  return Buffer.from(passphrase.normalize('NFC'), 'utf8');
}

function exactBase64url(value: string, length: number): Buffer {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) invalid();
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.length !== length || decoded.toString('base64url') !== value) invalid();
  return decoded;
}

function exactObject(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid();
  const object = value as Record<string, unknown>;
  if (Object.keys(object).sort().join('\0') !== [...keys].sort().join('\0')) invalid();
  return object;
}

function headerFromBytes(bytes: Buffer): { header: PortablePublicHeader; digest: Buffer } {
  if (bytes.length === 0 || bytes.length > PUBLIC_HEADER_MAX_BYTES) invalid();
  let decoded: unknown;
  try {
    decoded = parseCanonicalJsonScj1(bytes, () => new PortableArchiveFormatError());
  } catch {
    invalid();
  }
  const object = exactObject(decoded, ['aead', 'archiveId', 'format', 'formatVersion', 'hkdf', 'kdf', 'salt']);
  const kdf = exactObject(object.kdf, ['N', 'dkLen', 'maxmem', 'name', 'p', 'r']);
  if (
    object.format !== 'SAPPA01' ||
    object.formatVersion !== 1 ||
    object.aead !== 'AES-256-GCM' ||
    object.hkdf !== 'HKDF-SHA256' ||
    kdf.name !== SCRYPT.name ||
    kdf.N !== SCRYPT.N ||
    kdf.r !== SCRYPT.r ||
    kdf.p !== SCRYPT.p ||
    kdf.dkLen !== SCRYPT.dkLen ||
    kdf.maxmem !== SCRYPT.maxmem ||
    typeof object.salt !== 'string' ||
    typeof object.archiveId !== 'string'
  )
    invalid();
  exactBase64url(object.salt, 32);
  exactBase64url(object.archiveId, 16);
  return {
    header: {
      format: 'SAPPA01',
      formatVersion: 1,
      kdf: SCRYPT,
      aead: 'AES-256-GCM',
      hkdf: 'HKDF-SHA256',
      salt: object.salt,
      archiveId: object.archiveId,
    },
    digest: createHash('sha256').update(bytes).digest(),
  };
}

function createHeader(salt: Buffer, archiveId: Buffer): { header: PortablePublicHeader; bytes: Buffer; digest: Buffer } {
  if (salt.length !== 32 || archiveId.length !== 16) invalid();
  const header: PortablePublicHeader = {
    format: 'SAPPA01',
    formatVersion: 1,
    kdf: SCRYPT,
    aead: 'AES-256-GCM',
    hkdf: 'HKDF-SHA256',
    salt: salt.toString('base64url'),
    archiveId: archiveId.toString('base64url'),
  };
  const bytes = Buffer.from(
    canonicalJsonScj1(header, () => new PortableArchiveFormatError()),
    'utf8',
  );
  if (bytes.length > PUBLIC_HEADER_MAX_BYTES) invalid();
  return { header, bytes, digest: createHash('sha256').update(bytes).digest() };
}

function deriveMasterKey(passphrase: Buffer, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(passphrase, salt, SCRYPT.dkLen, SCRYPT, (error, key) => {
      if (error !== null) reject(error);
      else resolve(Buffer.from(key));
    });
  });
}

function deriveKey(masterKey: Buffer, headerDigest: Buffer, label: string): Buffer {
  const labelBytes = Buffer.from(label, 'utf8');
  if (labelBytes.length > 0xffff) invalid();
  const info = Buffer.allocUnsafe(2 + labelBytes.length);
  info.writeUInt16BE(labelBytes.length, 0);
  labelBytes.copy(info, 2);
  return Buffer.from(hkdfSync('sha256', masterKey, headerDigest, info, 32));
}

function ownerId(ownerOrdinal: number): string {
  if (!Number.isInteger(ownerOrdinal) || ownerOrdinal < 0 || ownerOrdinal >= OWNER_IDS.length) invalid();
  return OWNER_IDS[ownerOrdinal]!;
}

function isOwnerFrame(kind: PortableArchiveFrameKind): boolean {
  return kind === 'OWNER_METADATA' || kind === 'OWNER_DATA' || kind === 'CONTENT';
}

function frameDomain(kind: PortableArchiveFrameKind, ownerOrdinal: number): string {
  if (isOwnerFrame(kind)) {
    if (kind === 'CONTENT' && ownerOrdinal !== 2) invalid();
    ownerId(ownerOrdinal);
    return `owner/${ownerOrdinal}/${FRAME_KINDS[kind].toString(16).padStart(2, '0')}`;
  }
  if (ownerOrdinal !== 0xffff) invalid();
  return `global/${FRAME_KINDS[kind].toString(16).padStart(2, '0')}`;
}

/** Per-archive key material: no key escapes an active reader or writer. */
class ArchiveFrameKeyMaterial {
  private readonly frameKeys = new Map<string, PortableArchiveCryptoKey>();
  private readonly nonceKeys = new Map<string, PortableArchiveCryptoKey>();

  constructor(
    private readonly masterKey: Buffer,
    private readonly headerDigest: Buffer,
    private readonly cryptoPolicy: PortableArchiveCryptoPolicy,
  ) {}

  frameKey(kind: PortableArchiveFrameKind, ownerOrdinal: number): PortableArchiveCryptoKey {
    const label = isOwnerFrame(kind) ? `sapilume-portable/v1/frame-key/${ownerId(ownerOrdinal)}` : 'sapilume-portable/v1/manifest-key';
    return this.keyFor(this.frameKeys, label);
  }

  nonceKey(domain: string): PortableArchiveCryptoKey {
    return this.keyFor(this.nonceKeys, `sapilume-portable/v1/nonce-key/${domain}`);
  }

  dispose(): void {
    for (const key of this.frameKeys.values()) this.cryptoPolicy.disposeKey(key);
    for (const key of this.nonceKeys.values()) this.cryptoPolicy.disposeKey(key);
    this.frameKeys.clear();
    this.nonceKeys.clear();
  }

  private keyFor(keys: Map<string, PortableArchiveCryptoKey>, label: string): PortableArchiveCryptoKey {
    const existing = keys.get(label);
    if (existing !== undefined) return existing;
    const derived = deriveKey(this.masterKey, this.headerDigest, label);
    const key = this.cryptoPolicy.protectDerivedKey(derived);
    keys.set(label, key);
    return key;
  }
}

function expectedNonce(nonceKey: PortableArchiveCryptoKey, archiveId: Buffer, domain: string, domainSequence: number): Buffer {
  assertSafeInteger(domainSequence, Number.MAX_SAFE_INTEGER);
  const domainBytes = Buffer.from(domain, 'utf8');
  if (domainBytes.length > 0xffff) invalid();
  const input = Buffer.allocUnsafe(16 + 2 + domainBytes.length + 8);
  archiveId.copy(input, 0);
  input.writeUInt16BE(domainBytes.length, 16);
  domainBytes.copy(input, 18);
  input.writeBigUInt64BE(BigInt(domainSequence), 18 + domainBytes.length);
  return createHmac('sha256', nonceKey).update(input).digest().subarray(0, 12);
}

function frameHeader(input: {
  kind: PortableArchiveFrameKind;
  ownerOrdinal: number;
  globalSequence: number;
  domainSequence: number;
  plaintextLength: number;
  nonce: Buffer;
}): Buffer {
  assertSafeInteger(input.globalSequence, Number.MAX_SAFE_INTEGER);
  assertSafeInteger(input.domainSequence, Number.MAX_SAFE_INTEGER);
  assertSafeInteger(input.plaintextLength, FRAME_PLAINTEXT_MAX_BYTES);
  if (!Number.isInteger(input.ownerOrdinal) || input.ownerOrdinal < 0 || input.ownerOrdinal > 0xffff || input.nonce.length !== 12) invalid();
  const bytes = Buffer.allocUnsafe(40);
  bytes.writeUInt8(FRAME_KINDS[input.kind], 0);
  bytes.writeUInt8(0, 1);
  bytes.writeUInt16BE(input.ownerOrdinal, 2);
  bytes.writeBigUInt64BE(BigInt(input.globalSequence), 4);
  bytes.writeBigUInt64BE(BigInt(input.domainSequence), 12);
  bytes.writeUInt32BE(input.plaintextLength, 20);
  bytes.writeUInt32BE(input.plaintextLength, 24);
  input.nonce.copy(bytes, 28);
  return bytes;
}

function assertScj1Frame(kind: PortableArchiveFrameKind, plaintext: Buffer): void {
  if (kind !== 'OWNER_METADATA' && kind !== 'INVENTORY_CHUNK' && kind !== 'ROOT_INDEX' && kind !== 'EOF') return;
  try {
    parseCanonicalJsonScj1(plaintext, () => new PortableArchiveFormatError());
  } catch {
    invalid();
  }
}

type FormatPhase = 'METADATA' | 'OWNER_DATA' | 'CONTENT' | 'INVENTORY' | 'ROOT' | 'DONE';

class FrameOrder {
  private phase: FormatPhase = 'METADATA';
  private nextMetadataOrdinal = 0;
  private previousOwnerDataOrdinal = 0;
  private inventoryCount = 0;

  accept(frame: PortableArchiveFrame): void {
    if (!Number.isInteger(frame.ownerOrdinal) || frame.ownerOrdinal < 0 || frame.ownerOrdinal > 0xffff) invalid();
    if (this.phase === 'METADATA') {
      if (frame.kind !== 'OWNER_METADATA' || frame.ownerOrdinal !== this.nextMetadataOrdinal) invalid();
      this.nextMetadataOrdinal += 1;
      if (this.nextMetadataOrdinal === OWNER_IDS.length) this.phase = 'OWNER_DATA';
      return;
    }
    if (this.phase === 'OWNER_DATA' && frame.kind === 'OWNER_DATA') {
      ownerId(frame.ownerOrdinal);
      if (frame.ownerOrdinal < this.previousOwnerDataOrdinal) invalid();
      this.previousOwnerDataOrdinal = frame.ownerOrdinal;
      return;
    }
    if ((this.phase === 'OWNER_DATA' || this.phase === 'CONTENT') && frame.kind === 'CONTENT') {
      if (frame.ownerOrdinal !== 2) invalid();
      this.phase = 'CONTENT';
      return;
    }
    if ((this.phase === 'OWNER_DATA' || this.phase === 'CONTENT' || this.phase === 'INVENTORY') && frame.kind === 'INVENTORY_CHUNK') {
      if (frame.ownerOrdinal !== 0xffff) invalid();
      this.phase = 'INVENTORY';
      this.inventoryCount += 1;
      return;
    }
    if (this.phase === 'INVENTORY' && frame.kind === 'ROOT_INDEX' && frame.ownerOrdinal === 0xffff && this.inventoryCount > 0) {
      this.phase = 'ROOT';
      return;
    }
    if (this.phase === 'ROOT' && frame.kind === 'EOF' && frame.ownerOrdinal === 0xffff) {
      this.phase = 'DONE';
      return;
    }
    invalid();
  }

  finish(): void {
    if (this.phase !== 'DONE') invalid();
  }
}

function asFrames(input: AsyncIterable<PortableArchiveFrame> | Iterable<PortableArchiveFrame>): AsyncIterable<PortableArchiveFrame> {
  return Symbol.asyncIterator in input
    ? (input as AsyncIterable<PortableArchiveFrame>)
    : (async function* (): AsyncIterable<PortableArchiveFrame> {
        yield* input as Iterable<PortableArchiveFrame>;
      })();
}

function asByteChunks(input: AsyncIterable<Uint8Array> | Iterable<Uint8Array>): AsyncIterable<Uint8Array> {
  return Symbol.asyncIterator in input
    ? (input as AsyncIterable<Uint8Array>)
    : (async function* (): AsyncIterable<Uint8Array> {
        yield* input as Iterable<Uint8Array>;
      })();
}

class ArchiveByteReader {
  private current: Buffer | undefined;
  private offset = 0;
  private bytesReceived = 0;

  constructor(private readonly chunks: AsyncIterator<Uint8Array>) {}

  get bytesRead(): number {
    return this.bytesReceived;
  }

  async readExact(length: number, permitEnd = false): Promise<Buffer | undefined> {
    if (!Number.isSafeInteger(length) || length < 0) invalid();
    const output = Buffer.allocUnsafe(length);
    let outputOffset = 0;
    while (outputOffset < length) {
      if (!(await this.ensureCurrent())) {
        if (permitEnd && outputOffset === 0) return undefined;
        invalid();
      }
      const current = this.current!;
      const available = current.length - this.offset;
      const copied = Math.min(available, length - outputOffset);
      current.copy(output, outputOffset, this.offset, this.offset + copied);
      this.offset += copied;
      outputOffset += copied;
    }
    if (this.offset === this.current!.length) {
      this.current = undefined;
      this.offset = 0;
    }
    return output;
  }

  private async ensureCurrent(): Promise<boolean> {
    while (this.current === undefined || this.offset === this.current.length) {
      const next = await this.chunks.next();
      if (next.done) return false;
      if (!(next.value instanceof Uint8Array)) invalid();
      // Frame reads copy only bounded protocol units. Holding a zero-copy view
      // here prevents a hostile but valid upstream chunk from being duplicated
      // at archive scale before its declared frame length is checked.
      const current = Buffer.from(next.value.buffer, next.value.byteOffset, next.value.byteLength);
      if (current.length > ARCHIVE_MAX_BYTES - this.bytesReceived) invalid();
      this.bytesReceived += current.length;
      this.current = current;
      this.offset = 0;
    }
    return true;
  }
}

/** Internal encrypted-frame primitive. It does not validate SAPPA01 logical semantics. */
export async function writePortableArchiveFrames(input: {
  readonly passphrase: string;
  readonly frames:
    | AsyncIterable<PortableArchiveFrame>
    | Iterable<PortableArchiveFrame>
    | ((
        context: PortableArchiveFrameContext,
      ) =>
        | AsyncIterable<PortableArchiveFrame>
        | Iterable<PortableArchiveFrame>
        | Promise<AsyncIterable<PortableArchiveFrame> | Iterable<PortableArchiveFrame>>);
  readonly write: (bytes: Buffer) => Promise<void>;
  readonly afterFrame?: (frame: PortableArchivePhysicalFrame) => Promise<void>;
  readonly signal?: AbortSignal | undefined;
  readonly cryptoPolicy?: PortableArchiveCryptoPolicy | undefined;
  readonly salt?: Uint8Array | undefined;
  readonly archiveId?: Uint8Array | undefined;
}): Promise<PortableArchiveWriteReceipt> {
  throwIfAborted(input.signal);
  const salt = Buffer.from(input.salt ?? randomBytes(32));
  const archiveId = Buffer.from(input.archiveId ?? randomBytes(16));
  const passphrase = passphraseBytes(input.passphrase);
  const created = createHeader(salt, archiveId);
  const prefix = Buffer.allocUnsafe(MAGIC.length + 4);
  MAGIC.copy(prefix);
  prefix.writeUInt32BE(created.bytes.length, MAGIC.length);
  let bytesWritten = prefix.length + created.bytes.length;
  let masterKey: Buffer;
  try {
    masterKey = await deriveMasterKey(passphrase, salt);
  } finally {
    passphrase.fill(0);
  }
  const domainSequences = new Map<string, number>();
  const order = new FrameOrder();
  let frameCount = 0;
  const originAliasKey = deriveKey(masterKey, created.digest, 'sapilume-portable/v1/origin-alias-key');
  const keyMaterial = new ArchiveFrameKeyMaterial(masterKey, created.digest, input.cryptoPolicy ?? baselinePortableArchiveCryptoPolicy);
  try {
    const frames =
      typeof input.frames === 'function'
        ? await input.frames(
            Object.freeze({
              publicHeader: created.header,
              publicHeaderDigest: created.digest.toString('hex'),
              originAliasKey,
            }),
          )
        : input.frames;
    // The semantic writer performs its bounded projection validation while
    // constructing the frame source. Do not leave even a public prefix behind
    // if that admission fails.
    await input.write(prefix);
    throwIfAborted(input.signal);
    await input.write(created.bytes);
    for await (const frame of asFrames(frames)) {
      throwIfAborted(input.signal);
      if (frameCount >= FRAME_MAX_COUNT) invalid();
      const plaintext = Buffer.from(frame.plaintext);
      try {
        if (plaintext.length > FRAME_PLAINTEXT_MAX_BYTES) invalid();
        assertScj1Frame(frame.kind, plaintext);
        order.accept(frame);
        const domain = frameDomain(frame.kind, frame.ownerOrdinal);
        const domainSequence = domainSequences.get(domain) ?? 0;
        domainSequences.set(domain, domainSequence + 1);
        const nonce = expectedNonce(keyMaterial.nonceKey(domain), archiveId, domain, domainSequence);
        const header = frameHeader({
          kind: frame.kind,
          ownerOrdinal: frame.ownerOrdinal,
          globalSequence: frameCount,
          domainSequence,
          plaintextLength: plaintext.length,
          nonce,
        });
        const cipher = createCipheriv('aes-256-gcm', keyMaterial.frameKey(frame.kind, frame.ownerOrdinal), nonce, {
          authTagLength: 16,
        });
        cipher.setAAD(Buffer.concat([header, created.digest]));
        const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
        const tag = cipher.getAuthTag();
        try {
          if (ciphertext.length !== plaintext.length || tag.length !== 16) invalid();
          if (header.length + ciphertext.length + tag.length > ARCHIVE_MAX_BYTES - bytesWritten) invalid();
          await input.write(header);
          throwIfAborted(input.signal);
          await input.write(ciphertext);
          throwIfAborted(input.signal);
          await input.write(tag);
          await input.afterFrame?.({
            frame: { kind: frame.kind, ownerOrdinal: frame.ownerOrdinal, plaintext },
            globalSequence: frameCount,
            header,
            ciphertext,
            tag,
          });
          bytesWritten += header.length + ciphertext.length + tag.length;
        } finally {
          ciphertext.fill(0);
          tag.fill(0);
        }
      } finally {
        plaintext.fill(0);
      }
      frameCount += 1;
      await yieldToApplication(input.signal);
    }
    order.finish();
    return {
      publicHeader: created.header,
      publicHeaderDigest: created.digest.toString('hex'),
      frameCount,
      bytesWritten,
    };
  } finally {
    keyMaterial.dispose();
    originAliasKey.fill(0);
    masterKey.fill(0);
  }
}

/** Internal encrypted-frame primitive. It does not validate SAPPA01 logical semantics. */
export async function readPortableArchiveFrames(input: {
  readonly chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>;
  readonly passphrase: string;
  readonly onFrame: (frame: PortableArchiveFrame) => Promise<void>;
  readonly onPhysicalFrame?: (frame: PortableArchivePhysicalFrame) => Promise<void>;
  readonly signal?: AbortSignal | undefined;
  readonly cryptoPolicy?: PortableArchiveCryptoPolicy | undefined;
}): Promise<PortableArchiveReadReceipt> {
  throwIfAborted(input.signal);
  const chunkIterator = asByteChunks(input.chunks)[Symbol.asyncIterator]();
  const reader = new ArchiveByteReader(chunkIterator);
  const primaryFailures: unknown[] = [];
  try {
    const magic = await reader.readExact(MAGIC.length);
    if (!magic!.equals(MAGIC)) invalid();
    const headerLengthBytes = await reader.readExact(4);
    const headerLength = headerLengthBytes!.readUInt32BE(0);
    if (headerLength === 0 || headerLength > PUBLIC_HEADER_MAX_BYTES) invalid();
    const parsedHeader = headerFromBytes((await reader.readExact(headerLength))!);
    const salt = exactBase64url(parsedHeader.header.salt, 32);
    const archiveId = exactBase64url(parsedHeader.header.archiveId, 16);
    const passphrase = passphraseBytes(input.passphrase);
    let masterKey: Buffer;
    try {
      masterKey = await deriveMasterKey(passphrase, salt);
    } finally {
      passphrase.fill(0);
    }
    const domainSequences = new Map<string, number>();
    const order = new FrameOrder();
    let frameCount = 0;
    const keyMaterial = new ArchiveFrameKeyMaterial(masterKey, parsedHeader.digest, input.cryptoPolicy ?? baselinePortableArchiveCryptoPolicy);
    try {
      while (true) {
        throwIfAborted(input.signal);
        const header = await reader.readExact(40, true);
        if (header === undefined) break;
        if (frameCount >= FRAME_MAX_COUNT) invalid();
        const kind = FRAME_KIND_BY_ID.get(header.readUInt8(0));
        const flags = header.readUInt8(1);
        const ownerOrdinal = header.readUInt16BE(2);
        const globalSequence = header.readBigUInt64BE(4);
        const domainSequence = header.readBigUInt64BE(12);
        const plaintextLength = header.readUInt32BE(20);
        const ciphertextLength = header.readUInt32BE(24);
        const nonce = header.subarray(28, 40);
        if (
          kind === undefined ||
          flags !== 0 ||
          globalSequence !== BigInt(frameCount) ||
          domainSequence > BigInt(Number.MAX_SAFE_INTEGER) ||
          plaintextLength > FRAME_PLAINTEXT_MAX_BYTES ||
          ciphertextLength !== plaintextLength
        )
          invalid();
        const domain = frameDomain(kind, ownerOrdinal);
        const expectedDomainSequence = domainSequences.get(domain) ?? 0;
        if (domainSequence !== BigInt(expectedDomainSequence)) invalid();
        domainSequences.set(domain, expectedDomainSequence + 1);
        const expected = expectedNonce(keyMaterial.nonceKey(domain), archiveId, domain, expectedDomainSequence);
        if (!timingSafeEqual(nonce, expected)) invalid();
        const ciphertext = (await reader.readExact(ciphertextLength))!;
        const tag = (await reader.readExact(16))!;
        let plaintext: Buffer;
        try {
          const decipher = createDecipheriv('aes-256-gcm', keyMaterial.frameKey(kind, ownerOrdinal), nonce, {
            authTagLength: 16,
          });
          decipher.setAAD(Buffer.concat([header, parsedHeader.digest]));
          decipher.setAuthTag(tag);
          plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
        } catch {
          invalid();
        }
        try {
          if (plaintext!.length !== plaintextLength) invalid();
          const frame: PortableArchiveFrame = { kind, ownerOrdinal, plaintext: plaintext! };
          try {
            assertScj1Frame(kind, plaintext!);
            order.accept(frame);
            await input.onPhysicalFrame?.({ frame, globalSequence: frameCount, header, ciphertext, tag });
            throwIfAborted(input.signal);
            await input.onFrame(frame);
          } finally {
            plaintext!.fill(0);
          }
        } finally {
          ciphertext.fill(0);
          tag.fill(0);
        }
        frameCount += 1;
        await yieldToApplication(input.signal);
      }
      order.finish();
      return {
        publicHeader: parsedHeader.header,
        publicHeaderDigest: parsedHeader.digest.toString('hex'),
        frameCount,
        bytesRead: reader.bytesRead,
      };
    } finally {
      keyMaterial.dispose();
      masterKey.fill(0);
    }
  } catch (error) {
    primaryFailures.push(error);
    throw error;
  } finally {
    await settleAsyncIterators([chunkIterator], primaryFailures);
  }
}
