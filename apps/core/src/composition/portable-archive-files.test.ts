import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PortableArchiveFileInventoryJournal } from './portable-archive-files.js';
import { createPortableScratchLeaf } from './portable-scratch-discipline.js';

const roots: string[] = [];
const invalid = (detail: string): Error => new Error(`invalid: ${detail}`);

function root(): string {
  const path = mkdtempSync(join(tmpdir(), 'sapilume-portable-inventory-'));
  roots.push(path);
  return path;
}

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('portable archive inventory scratch journal', () => {
  it('externally sorts each owner stream into the protocol inventory order without retaining all physical entries in memory', async () => {
    const scratch = createPortableScratchLeaf(root(), randomUUID(), invalid);
    const journal = new PortableArchiveFileInventoryJournal(scratch, invalid);
    const digest = 'a'.repeat(64);
    const append = (
      ownerId: 'user-control' | 'data-lifecycle' | 'source-evidence' | 'cognition',
      id: string,
      kind: 'OWNER_RECORD' | 'CONTENT' = 'OWNER_RECORD',
    ) => journal.append({ kind, ownerId, id, totalBytes: 1, fullDigest: digest, firstGlobalSequence: 0, partCount: 1 });

    await append('user-control', 'z-user');
    await append('user-control', 'a-user');
    await append('data-lifecycle', 'epoch');
    await append('source-evidence', 'source');
    await append('cognition', 'cognition');
    await append('source-evidence', 'content', 'CONTENT');

    const entries = [];
    for await (const entry of journal.entries()) entries.push(`${entry.ownerId}:${entry.kind}:${entry.id}`);
    expect(entries).toEqual([
      'user-control:OWNER_RECORD:a-user',
      'user-control:OWNER_RECORD:z-user',
      'data-lifecycle:OWNER_RECORD:epoch',
      'source-evidence:OWNER_RECORD:source',
      'source-evidence:CONTENT:content',
      'cognition:OWNER_RECORD:cognition',
    ]);
  });
});
