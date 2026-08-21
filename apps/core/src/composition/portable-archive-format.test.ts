import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { dirname, resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  PortableArchiveFormatError,
  isPortableArchivePassphrase,
  readPortableArchiveFrames,
  writePortableArchiveFrames,
  type PortableArchiveFrame,
  type PortableArchivePhysicalFrame,
} from './portable-archive-format.js';

const passphrase = 'portable archive passphrase';
const vectorScript = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../scripts/generate-p2-portable-vectors.mjs');
const vectorFixture = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../scripts/fixtures/p2-portable-sappa01-reference-vector.json');
const run = promisify(execFile);

interface ReferenceVector {
  readonly format: 'SAPPA01';
  readonly formatVersion: 1;
  readonly publicHeaderHex: string;
  readonly publicHeaderSha256: string;
  readonly frames: readonly {
    readonly kind: PortableArchiveFrame['kind'];
    readonly ownerOrdinal: number;
    readonly plaintextHex: string;
    readonly headerHex: string;
    readonly ciphertextHex: string;
    readonly tagHex: string;
  }[];
  readonly archiveHex: string;
  readonly archiveSha256: string;
}

let loadedVector: Promise<ReferenceVector> | undefined;

function referenceVector(): Promise<ReferenceVector> {
  loadedVector ??= readFile(vectorFixture, 'utf8').then((fixture) => JSON.parse(fixture) as ReferenceVector);
  return loadedVector;
}

async function verifyReferenceGenerator(vector: ReferenceVector): Promise<void> {
  const { stdout } = await run(process.execPath, [vectorScript], { encoding: 'utf8' });
  expect(JSON.parse(stdout)).toEqual(vector);
}

async function independentlyVerify(archive: Buffer): Promise<{ readonly archiveSha256: string; readonly verified: true }> {
  const { stdout } = await run(process.execPath, [vectorScript, '--verify-base64', archive.toString('base64')], {
    encoding: 'utf8',
  });
  return JSON.parse(stdout) as { readonly archiveSha256: string; readonly verified: true };
}

function frames(): readonly PortableArchiveFrame[] {
  return [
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
  ];
}

function physicalSegments(vector: ReferenceVector): { readonly prefix: Buffer; readonly frames: readonly Buffer[] } {
  const publicHeader = Buffer.from(vector.publicHeaderHex, 'hex');
  const archive = Buffer.from(vector.archiveHex, 'hex');
  const prefixBytes = 8 + 4 + publicHeader.length;
  return {
    prefix: archive.subarray(0, prefixBytes),
    frames: vector.frames.map((frame) =>
      Buffer.concat([Buffer.from(frame.headerHex, 'hex'), Buffer.from(frame.ciphertextHex, 'hex'), Buffer.from(frame.tagHex, 'hex')]),
    ),
  };
}

async function* fragmented(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  const lengths = [1, 3, 17, 2, 41, 7];
  let offset = 0;
  let lengthIndex = 0;
  while (offset < bytes.length) {
    const length = lengths[lengthIndex % lengths.length]!;
    yield bytes.subarray(offset, Math.min(bytes.length, offset + length));
    offset += length;
    lengthIndex += 1;
  }
}

describe('portable encrypted-frame primitive', () => {
  it('shares exact NFC, scalar and UTF-8 passphrase admission with the browser contract', () => {
    expect(isPortableArchivePassphrase('a valid passphrase')).toBe(true);
    expect(isPortableArchivePassphrase('too short')).toBe(false);
    expect(isPortableArchivePassphrase('e\u0301'.repeat(6))).toBe(false);
    expect(isPortableArchivePassphrase('\ud800'.repeat(12))).toBe(false);
    expect(isPortableArchivePassphrase('é'.repeat(512))).toBe(true);
    expect(isPortableArchivePassphrase('é'.repeat(513))).toBe(false);
  });

  it('matches the independent SAPPA01 reference vector in both directions', async () => {
    const vector = await referenceVector();
    await verifyReferenceGenerator(vector);
    const chunks: Buffer[] = [];
    const write = await writePortableArchiveFrames({
      passphrase,
      salt: Buffer.alloc(32, 0x11),
      archiveId: Buffer.alloc(16, 0x22),
      frames: frames(),
      write: async (bytes) => {
        chunks.push(Buffer.from(bytes));
      },
    });
    const archive = Buffer.concat(chunks);
    expect(archive.toString('hex')).toBe(vector.archiveHex);
    expect(createHash('sha256').update(archive).digest('hex')).toBe(vector.archiveSha256);
    expect(write.publicHeader.format).toBe(vector.format);
    expect(write.publicHeaderDigest).toBe(vector.publicHeaderSha256);
    expect(write.frameCount).toBe(vector.frames.length);

    const reopenedFrames: PortableArchiveFrame[] = [];
    const physicalFrames: PortableArchivePhysicalFrame[] = [];
    const reopened = await readPortableArchiveFrames({
      chunks: fragmented(Buffer.from(vector.archiveHex, 'hex')),
      passphrase,
      onFrame: async (frame) => {
        reopenedFrames.push({ ...frame, plaintext: Buffer.from(frame.plaintext) });
      },
      onPhysicalFrame: async (frame) => {
        physicalFrames.push({
          ...frame,
          frame: { ...frame.frame, plaintext: Buffer.from(frame.frame.plaintext) },
          header: Buffer.from(frame.header),
          ciphertext: Buffer.from(frame.ciphertext),
          tag: Buffer.from(frame.tag),
        });
      },
    });
    expect(reopened.publicHeader.archiveId).toBe(Buffer.alloc(16, 0x22).toString('base64url'));
    expect(reopened.publicHeaderDigest).toBe(vector.publicHeaderSha256);
    expect(reopened.frameCount).toBe(vector.frames.length);
    expect(reopened.bytesRead).toBe(archive.length);
    expect(reopenedFrames.map((frame) => Buffer.from(frame.plaintext).toString('utf8'))).toEqual([
      '{"owner":0}',
      '{"owner":1}',
      '{"owner":2}',
      '{"owner":3}',
      'owner-data-0',
      'owner-data-1',
      'owner-data-2',
      'owner-data-3',
      'content-0',
      'content-1',
      '{"entries":[]}',
      '{"root":true}',
      '{"eof":true}',
    ]);
    expect(
      physicalFrames.map((frame) => ({
        headerHex: frame.header.toString('hex'),
        ciphertextHex: frame.ciphertext.toString('hex'),
        tagHex: frame.tag.toString('hex'),
      })),
    ).toEqual(
      vector.frames.map((frame) => ({
        headerHex: frame.headerHex,
        ciphertextHex: frame.ciphertextHex,
        tagHex: frame.tagHex,
      })),
    );
    expect(await independentlyVerify(archive)).toEqual({ archiveSha256: vector.archiveSha256, verified: true });
  });

  it('fails closed for a wrong passphrase, mutation, reordering, splicing, truncation, and trailing bytes', async () => {
    const vector = await referenceVector();
    const archive = Buffer.from(vector.archiveHex, 'hex');
    const segments = physicalSegments(vector);
    const secondParts: Buffer[] = [];
    await writePortableArchiveFrames({
      passphrase,
      salt: Buffer.alloc(32, 0x33),
      archiveId: Buffer.alloc(16, 0x44),
      frames: frames(),
      write: async (bytes) => {
        secondParts.push(Buffer.from(bytes));
      },
    });
    const secondArchive = Buffer.concat(secondParts);
    const secondPrefixBytes = 8 + 4 + Buffer.from(vector.publicHeaderHex, 'hex').length;
    const splicedFirstFrame = secondArchive.subarray(secondPrefixBytes, secondPrefixBytes + segments.frames[0]!.length);
    await expect(
      readPortableArchiveFrames({
        chunks: fragmented(archive),
        passphrase: 'different valid passphrase',
        onFrame: async () => {},
      }),
    ).rejects.toBeInstanceOf(PortableArchiveFormatError);
    for (const candidate of [
      archive.subarray(0, archive.length - 1),
      Buffer.concat([archive, Buffer.from([0])]),
      Buffer.concat([segments.prefix, segments.frames[1]!, segments.frames[0]!, ...segments.frames.slice(2)]),
      Buffer.concat([segments.prefix, splicedFirstFrame, ...segments.frames.slice(1)]),
      (() => {
        const mutated = Buffer.from(archive);
        mutated[mutated.length - 17] = (mutated[mutated.length - 17] ?? 0) ^ 0x01;
        return mutated;
      })(),
    ]) {
      await expect(readPortableArchiveFrames({ chunks: fragmented(candidate), passphrase, onFrame: async () => {} })).rejects.toBeInstanceOf(
        PortableArchiveFormatError,
      );
    }
  });

  it('does not write a public prefix when semantic preflight rejects the archive plan', async () => {
    const writes: Buffer[] = [];
    await expect(
      writePortableArchiveFrames({
        passphrase,
        frames: () => {
          throw new Error('semantic preflight rejected');
        },
        write: async (bytes) => {
          writes.push(Buffer.from(bytes));
        },
      }),
    ).rejects.toThrow('semantic preflight rejected');
    expect(writes).toEqual([]);
  });

  it('yields between frames so an application cancellation can interrupt the stream', async () => {
    const controller = new AbortController();
    let cancellationScheduled = false;
    await expect(
      writePortableArchiveFrames({
        passphrase,
        frames: frames(),
        signal: controller.signal,
        write: async () => {},
        afterFrame: async () => {
          if (cancellationScheduled) return;
          cancellationScheduled = true;
          setImmediate(() => controller.abort());
        },
      }),
    ).rejects.toBeInstanceOf(PortableArchiveFormatError);
    expect(cancellationScheduled).toBe(true);
  });
});
