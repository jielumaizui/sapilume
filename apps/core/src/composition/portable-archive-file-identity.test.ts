import { productionResourceCleanupPolicy } from '../support/resource-cleanup.js';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  inspectPortableArchiveFile,
  parsePortableArchiveFileIdentity,
  parsePortableArchiveFileIdentityScj1,
  portableArchiveCanonicalPathSha256,
  portableArchiveFileIdentityScj1,
} from './portable-archive-file-identity.js';

const roots: string[] = [];
afterEach(() => {
  productionResourceCleanupPolicy.run(
    'file fixture cleanup failed',
    roots.map(() => () => rmSync(roots.pop()!, { recursive: true, force: true })),
  );
});

function file(): string {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-portable-identity-'));
  roots.push(root);
  const path = join(root, 'archive.sappa');
  writeFileSync(path, 'portable bytes', { mode: 0o600 });
  return path;
}

async function consume(chunks: AsyncIterable<Buffer>): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of chunks) hash.update(chunk);
  return hash.digest('hex');
}

describe('portable archive stable file identity', () => {
  it('binds canonical path, full bytes and one open handle into exact SCJ1', async () => {
    const path = file();
    const preview = await inspectPortableArchiveFile({ requestedPath: path, consume });
    expect(preview.identity.archiveSha256).toBe(preview.result);
    expect(preview.identity.sizeBytesDecimal).toBe(String(Buffer.byteLength('portable bytes')));
    expect(parsePortableArchiveFileIdentityScj1(portableArchiveFileIdentityScj1(preview.identity))).toEqual(preview.identity);
    const confirm = await inspectPortableArchiveFile({
      requestedPath: path,
      expectedIdentity: preview.identity,
      consume,
      chunkBytes: 2,
    });
    expect(confirm.identity).toEqual(preview.identity);
  });

  it('rejects identity drift, partial consumption and terminal symlinks', async () => {
    const path = file();
    const preview = await inspectPortableArchiveFile({ requestedPath: path, consume });
    writeFileSync(path, 'changed bytes', { mode: 0o600 });
    await expect(inspectPortableArchiveFile({ requestedPath: path, expectedIdentity: preview.identity, consume })).rejects.toThrow();
    await expect(
      inspectPortableArchiveFile({
        requestedPath: path,
        consume: async (chunks) => {
          for await (const _chunk of chunks) break;
          return 'partial';
        },
      }),
    ).rejects.toThrow();
    await expect(
      inspectPortableArchiveFile({
        requestedPath: path,
        consume: async (chunks) => {
          const digest = await consume(chunks);
          appendFileSync(path, '!');
          return digest;
        },
      }),
    ).rejects.toThrow();
    const link = join(path, '..', 'archive-link.sappa');
    symlinkSync(path, link);
    await expect(inspectPortableArchiveFile({ requestedPath: link, consume })).rejects.toThrow();
  });

  it('rejects unknown fields, JSON numbers and noncanonical or overflowing decimals', () => {
    const valid = {
      schema: 'PORTABLE_ARCHIVE_FILE_IDENTITY_V1',
      platform: 'darwin',
      canonicalPathSha256: 'a'.repeat(64),
      deviceIdDecimal: '1',
      inodeDecimal: '2',
      sizeBytesDecimal: '3',
      mtimeNsDecimal: '4',
      archiveSha256: 'b'.repeat(64),
    } as const;
    expect(parsePortableArchiveFileIdentity(valid)).toEqual(valid);
    for (const candidate of [
      { ...valid, extra: true },
      { ...valid, deviceIdDecimal: 1 },
      { ...valid, inodeDecimal: '02' },
      { ...valid, sizeBytesDecimal: '-1' },
      { ...valid, mtimeNsDecimal: (1n << 64n).toString() },
    ])
      expect(() => parsePortableArchiveFileIdentity(candidate)).toThrow();
  });

  it('freezes darwin and win32 path normalization without lowercasing path components', () => {
    const domainDigest = (value: string) => {
      const bytes = Buffer.from(value, 'utf8');
      const length = Buffer.alloc(4);
      length.writeUInt32BE(bytes.length, 0);
      return createHash('sha256').update('sapilume-portable-archive-path/v1\0', 'ascii').update(length).update(bytes).digest('hex');
    };
    expect(portableArchiveCanonicalPathSha256('/tmp/Café.sappa', 'darwin')).toBe(domainDigest('/tmp/Café.sappa'.normalize('NFC')));
    expect(portableArchiveCanonicalPathSha256('c:\\Users\\Case\\A.sappa', 'win32')).toBe(domainDigest('C:/Users/Case/A.sappa'));
  });
});
