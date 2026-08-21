#!/usr/bin/env node

/**
 * P2-06C reference codec for the fixed SAPPA01 frame vector.
 *
 * This script deliberately imports only Node crypto/buffer APIs. It does not
 * import the production formatter, SCJ1 implementation, reader, or writer.
 * It is both the vector generator and a small independent reverse reader used
 * by the formatter contract test.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, scryptSync, timingSafeEqual } from 'node:crypto';

const PASS = 'portable archive passphrase';
const MAGIC = Buffer.from('SAPPA01\0', 'ascii');
const SALT = Buffer.alloc(32, 0x11);
const ARCHIVE_ID = Buffer.alloc(16, 0x22);
const KDF = Object.freeze({ N: 131072, r: 8, p: 1, dkLen: 32, maxmem: 256 * 1024 * 1024 });
const HEADER = Buffer.from(
  [
    '{"aead":"AES-256-GCM","archiveId":"IiIiIiIiIiIiIiIiIiIiIg","format":"SAPPA01","formatVersion":1',
    ',"hkdf":"HKDF-SHA256","kdf":{"N":131072,"dkLen":32,"maxmem":268435456,"name":"scrypt","p":1,"r":8}',
    ',"salt":"ERERERERERERERERERERERERERERERERERERERERERE"}',
  ].join(''),
  'utf8',
);
const KINDS = Object.freeze({
  OWNER_METADATA: 1,
  OWNER_DATA: 2,
  CONTENT: 3,
  INVENTORY_CHUNK: 4,
  ROOT_INDEX: 5,
  EOF: 6,
});
const FRAMES = Object.freeze([
  { kind: 'OWNER_METADATA', ownerOrdinal: 0, plaintext: Buffer.from('{"owner":0}', 'utf8') },
  { kind: 'OWNER_METADATA', ownerOrdinal: 1, plaintext: Buffer.from('{"owner":1}', 'utf8') },
  { kind: 'OWNER_METADATA', ownerOrdinal: 2, plaintext: Buffer.from('{"owner":2}', 'utf8') },
  { kind: 'OWNER_METADATA', ownerOrdinal: 3, plaintext: Buffer.from('{"owner":3}', 'utf8') },
  { kind: 'OWNER_DATA', ownerOrdinal: 0, plaintext: Buffer.from('owner-data-0', 'utf8') },
  { kind: 'OWNER_DATA', ownerOrdinal: 1, plaintext: Buffer.from('owner-data-1', 'utf8') },
  { kind: 'OWNER_DATA', ownerOrdinal: 2, plaintext: Buffer.from('owner-data-2', 'utf8') },
  { kind: 'OWNER_DATA', ownerOrdinal: 3, plaintext: Buffer.from('owner-data-3', 'utf8') },
  { kind: 'CONTENT', ownerOrdinal: 2, plaintext: Buffer.from('content-0', 'utf8') },
  { kind: 'CONTENT', ownerOrdinal: 2, plaintext: Buffer.from('content-1', 'utf8') },
  { kind: 'INVENTORY_CHUNK', ownerOrdinal: 0xffff, plaintext: Buffer.from('{"entries":[]}', 'utf8') },
  { kind: 'ROOT_INDEX', ownerOrdinal: 0xffff, plaintext: Buffer.from('{"root":true}', 'utf8') },
  { kind: 'EOF', ownerOrdinal: 0xffff, plaintext: Buffer.from('{"eof":true}', 'utf8') },
]);

function key(masterKey, digest, label) {
  const labelBytes = Buffer.from(label, 'utf8');
  const info = Buffer.alloc(2 + labelBytes.length);
  info.writeUInt16BE(labelBytes.length, 0);
  labelBytes.copy(info, 2);
  return Buffer.from(hkdfSync('sha256', masterKey, digest, info, 32));
}

function domain(frame) {
  if (frame.kind === 'OWNER_METADATA' || frame.kind === 'OWNER_DATA' || frame.kind === 'CONTENT') {
    return `owner/${frame.ownerOrdinal}/${KINDS[frame.kind].toString(16).padStart(2, '0')}`;
  }
  return `global/${KINDS[frame.kind].toString(16).padStart(2, '0')}`;
}

function nonce(masterKey, digest, domainName, domainSequence) {
  const domainBytes = Buffer.from(domainName, 'utf8');
  const input = Buffer.alloc(16 + 2 + domainBytes.length + 8);
  ARCHIVE_ID.copy(input, 0);
  input.writeUInt16BE(domainBytes.length, 16);
  domainBytes.copy(input, 18);
  input.writeBigUInt64BE(BigInt(domainSequence), 18 + domainBytes.length);
  const nonceKey = key(masterKey, digest, `sapilume-portable/v1/nonce-key/${domainName}`);
  try {
    return createHmac('sha256', nonceKey).update(input).digest().subarray(0, 12);
  } finally {
    nonceKey.fill(0);
    input.fill(0);
  }
}

function frameHeader(frame, globalSequence, domainSequence, expectedNonce) {
  const header = Buffer.alloc(40);
  header.writeUInt8(KINDS[frame.kind], 0);
  header.writeUInt16BE(frame.ownerOrdinal, 2);
  header.writeBigUInt64BE(BigInt(globalSequence), 4);
  header.writeBigUInt64BE(BigInt(domainSequence), 12);
  header.writeUInt32BE(frame.plaintext.length, 20);
  header.writeUInt32BE(frame.plaintext.length, 24);
  expectedNonce.copy(header, 28);
  return header;
}

function masterKey() {
  return Buffer.from(scryptSync(Buffer.from(PASS, 'utf8'), SALT, 32, KDF));
}

function generate() {
  const prefix = Buffer.alloc(12);
  MAGIC.copy(prefix);
  prefix.writeUInt32BE(HEADER.length, MAGIC.length);
  const digest = createHash('sha256').update(HEADER).digest();
  const master = masterKey();
  const sequences = new Map();
  const physical = [];
  try {
    for (const [globalSequence, frame] of FRAMES.entries()) {
      const domainName = domain(frame);
      const domainSequence = sequences.get(domainName) ?? 0;
      sequences.set(domainName, domainSequence + 1);
      const frameNonce = nonce(master, digest, domainName, domainSequence);
      const header = frameHeader(frame, globalSequence, domainSequence, frameNonce);
      const frameKey = key(
        master,
        digest,
        frame.kind === 'OWNER_METADATA' || frame.kind === 'OWNER_DATA' || frame.kind === 'CONTENT'
          ? `sapilume-portable/v1/frame-key/${['user-control', 'data-lifecycle', 'source-evidence', 'cognition'][frame.ownerOrdinal]}`
          : 'sapilume-portable/v1/manifest-key',
      );
      try {
        const cipher = createCipheriv('aes-256-gcm', frameKey, frameNonce, { authTagLength: 16 });
        cipher.setAAD(Buffer.concat([header, digest]));
        const ciphertext = Buffer.concat([cipher.update(frame.plaintext), cipher.final()]);
        physical.push({ frame, header, ciphertext, tag: cipher.getAuthTag() });
      } finally {
        frameKey.fill(0);
      }
    }
  } finally {
    master.fill(0);
  }
  const archive = Buffer.concat([prefix, HEADER, ...physical.flatMap(({ header, ciphertext, tag }) => [header, ciphertext, tag])]);
  return {
    format: 'SAPPA01',
    formatVersion: 1,
    publicHeaderHex: HEADER.toString('hex'),
    publicHeaderSha256: digest.toString('hex'),
    frames: physical.map(({ frame, header, ciphertext, tag }) => ({
      kind: frame.kind,
      ownerOrdinal: frame.ownerOrdinal,
      plaintextHex: frame.plaintext.toString('hex'),
      headerHex: header.toString('hex'),
      ciphertextHex: ciphertext.toString('hex'),
      tagHex: tag.toString('hex'),
    })),
    archiveHex: archive.toString('hex'),
    archiveSha256: createHash('sha256').update(archive).digest('hex'),
  };
}

function verify(archive) {
  const vector = generate();
  if (archive.length < MAGIC.length + 4 + HEADER.length || !archive.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('reference archive magic is invalid');
  }
  const headerLength = archive.readUInt32BE(MAGIC.length);
  if (headerLength !== HEADER.length || !archive.subarray(MAGIC.length + 4, MAGIC.length + 4 + headerLength).equals(HEADER)) {
    throw new Error('reference archive header is invalid');
  }
  let offset = MAGIC.length + 4 + headerLength;
  const digest = Buffer.from(vector.publicHeaderSha256, 'hex');
  const master = masterKey();
  const sequences = new Map();
  try {
    for (const [globalSequence, expectedFrame] of vector.frames.entries()) {
      const header = archive.subarray(offset, offset + 40);
      offset += 40;
      const ciphertext = archive.subarray(offset, offset + Buffer.from(expectedFrame.plaintextHex, 'hex').length);
      offset += ciphertext.length;
      const tag = archive.subarray(offset, offset + 16);
      offset += 16;
      if (
        header.length !== 40 ||
        tag.length !== 16 ||
        header.readUInt8(0) !== KINDS[expectedFrame.kind] ||
        header.readUInt16BE(2) !== expectedFrame.ownerOrdinal ||
        header.readBigUInt64BE(4) !== BigInt(globalSequence)
      ) {
        throw new Error('reference physical header is invalid');
      }
      const reference = FRAMES[globalSequence];
      const domainName = domain(reference);
      const domainSequence = sequences.get(domainName) ?? 0;
      sequences.set(domainName, domainSequence + 1);
      if (header.readBigUInt64BE(12) !== BigInt(domainSequence)) throw new Error('reference domain sequence is invalid');
      const expectedNonce = nonce(master, digest, domainName, domainSequence);
      if (!timingSafeEqual(header.subarray(28, 40), expectedNonce)) throw new Error('reference nonce is invalid');
      const frameKey = key(
        master,
        digest,
        reference.kind === 'OWNER_METADATA' || reference.kind === 'OWNER_DATA' || reference.kind === 'CONTENT'
          ? `sapilume-portable/v1/frame-key/${['user-control', 'data-lifecycle', 'source-evidence', 'cognition'][reference.ownerOrdinal]}`
          : 'sapilume-portable/v1/manifest-key',
      );
      try {
        const decipher = createDecipheriv('aes-256-gcm', frameKey, expectedNonce, { authTagLength: 16 });
        decipher.setAAD(Buffer.concat([header, digest]));
        decipher.setAuthTag(tag);
        const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
        if (!plaintext.equals(reference.plaintext)) throw new Error('reference plaintext is invalid');
      } finally {
        frameKey.fill(0);
      }
    }
  } finally {
    master.fill(0);
  }
  if (offset !== archive.length) throw new Error('reference archive has trailing bytes');
  return { archiveSha256: vector.archiveSha256, verified: true };
}

if (process.argv[2] === '--verify-base64') {
  if (typeof process.argv[3] !== 'string') throw new Error('missing archive bytes');
  process.stdout.write(`${JSON.stringify(verify(Buffer.from(process.argv[3], 'base64')))}\n`);
} else {
  process.stdout.write(`${JSON.stringify(generate())}\n`);
}
