import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { canonicalizeCwdIdentity } from './cwd-identity.js';

describe('canonicalizeCwdIdentity', () => {
  it('uses the real filesystem identity for an existing directory', () => {
    expect(canonicalizeCwdIdentity('/tmp')).toBe(realpathSync.native('/tmp'));
  });

  it('keeps a missing directory lexical instead of guessing a filesystem target', () => {
    const missing = join(tmpdir(), `sapilume-missing-cwd-${randomUUID()}`);
    expect(canonicalizeCwdIdentity(missing)).toBe(resolve(missing));
  });
});
