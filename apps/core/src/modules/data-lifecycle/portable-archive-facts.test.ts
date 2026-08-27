import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  isPortableArchiveLeafName,
  parsePortableDirectoryIdentity,
  parsePortableFileIdentity,
  parsePortableTargetPathToken,
  portableDirectoryIdentityScj1,
  portableFileIdentityScj1,
  portableTargetPathToken,
} from './portable-archive-facts.js';

function invalid(): never {
  throw new Error('invalid portable archive fact');
}

/** One normalized absolute parent spelling per host; identical to '/portable-output' on POSIX. */
const portableOutputParent = resolve('/portable-output');

describe('portable archive durable facts', () => {
  it('uses one strict cross-platform leaf grammar for every durable target token', () => {
    for (const value of [
      '',
      '.',
      '..',
      'archive.sappa.',
      'archive.sappa ',
      'archive:alternate.sappa',
      'archive/sappa',
      'CON',
      'con.sappa',
      'LPT9.txt',
      'COM1',
      'archive\0.sappa',
    ]) {
      expect(isPortableArchiveLeafName(value)).toBe(false);
    }
    expect(isPortableArchiveLeafName('archive.sappa')).toBe(true);
    expect(() => portableTargetPathToken({ parentPath: portableOutputParent, leafName: 'CON.sappa' })).toThrow('portable target leaf is invalid');
  });

  it('round-trips only exact directory and regular-file identities', () => {
    const directory = portableDirectoryIdentityScj1({ dev: 1n, ino: 2n });
    const file = portableFileIdentityScj1({ bytes: 3, dev: 1n, ino: 2n, mtimeNs: 4n });
    expect(parsePortableDirectoryIdentity(directory, invalid)).toEqual({ dev: '1', ino: '2' });
    expect(parsePortableFileIdentity(file, invalid)).toEqual({ bytes: 3, dev: '1', ino: '2', mtimeNs: '4' });
    expect(() => parsePortableFileIdentity(Buffer.from('{"schema":"PORTABLE_FILE_IDENTITY_V1"}', 'utf8'), invalid)).toThrow('invalid portable archive fact');
  });

  it('persists a normalized target spelling without treating it as a resolved target identity', () => {
    const token = portableTargetPathToken({ parentPath: portableOutputParent, leafName: 'archive.sappa' });
    expect(parsePortableTargetPathToken(token, invalid)).toEqual({
      parentPath: portableOutputParent,
      leafName: 'archive.sappa',
    });
    expect(() => portableTargetPathToken({ parentPath: `${portableOutputParent}/../elsewhere`, leafName: 'archive.sappa' })).toThrow(
      'portable target parent path is invalid',
    );
    expect(() => parsePortableTargetPathToken('not-a-token', invalid)).toThrow('invalid portable archive fact');
  });
});
