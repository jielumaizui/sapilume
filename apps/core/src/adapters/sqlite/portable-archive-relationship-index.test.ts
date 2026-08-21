import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { SqlitePortableArchiveRelationshipIndex } from './portable-archive-relationship-index.js';

const roots: string[] = [];

function index(): SqlitePortableArchiveRelationshipIndex {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-portable-relations-'));
  roots.push(root);
  const path = join(root, 'relations.sqlite');
  writeFileSync(path, '', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  return SqlitePortableArchiveRelationshipIndex.open({
    path,
    busyTimeoutMs: 1_000,
    fail: () => {
      throw new Error('portable relationship index rejected');
    },
  });
}

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('portable archive relationship index', () => {
  it('keeps only one canonical value per relation key and streams sorted entries', () => {
    const subject = index();
    try {
      subject.put('sources', 'source-b', { userId: 'user-1' });
      subject.put('sources', 'source-a', { userId: 'user-1' });
      expect(subject.get('sources', 'source-b')).toEqual({ userId: 'user-1' });
      expect([...subject.entries('sources')]).toEqual([
        ['source-a', { userId: 'user-1' }],
        ['source-b', { userId: 'user-1' }],
      ]);
      expect(() => subject.put('sources', 'source-a', { userId: 'user-2' })).toThrow('portable relationship index rejected');
      subject.replace('sources', 'source-a', { userId: 'user-2' });
      expect(subject.get('sources', 'source-a')).toEqual({ userId: 'user-2' });
    } finally {
      subject.close();
    }
  });

  it('rejects a relation value that exceeds the derived-reference contract', () => {
    const subject = index();
    try {
      expect(() => subject.put('sources', 'source-a', 'x'.repeat(4 * 1024))).toThrow('portable relationship index rejected');
    } finally {
      subject.close();
    }
  });
});
