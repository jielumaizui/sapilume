import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runAllCleanups } from '../support/resource-cleanup.js';
import { PortableArchiveFileInventoryJournal } from './portable-archive-files.js';
import { createPortableScratchLeaf } from './portable-scratch-discipline.js';

const roots: string[] = [];
const journals: PortableArchiveFileInventoryJournal[] = [];
const invalid = (detail: string): Error => new Error(`invalid: ${detail}`);

function root(): string {
  const path = mkdtempSync(join(tmpdir(), 'sapilume-portable-inventory-'));
  roots.push(path);
  return path;
}

afterEach(() => {
  runAllCleanups('portable archive inventory fixture cleanup failed', [
    ...journals
      .splice(0)
      .reverse()
      .map((journal) => () => journal.discard()),
    ...roots
      .splice(0)
      .reverse()
      .map((ownedRoot) => () => rmSync(ownedRoot, { recursive: true, force: true })),
  ]);
});

function journalFor(scratch: ReturnType<typeof createPortableScratchLeaf>): PortableArchiveFileInventoryJournal {
  const journal = new PortableArchiveFileInventoryJournal(scratch, invalid);
  journals.push(journal);
  return journal;
}

function discardJournal(journal: PortableArchiveFileInventoryJournal): void {
  journal.discard();
  const index = journals.indexOf(journal);
  if (index >= 0) journals.splice(index, 1);
}

describe('portable archive inventory scratch journal', () => {
  it('externally sorts each owner stream into the protocol inventory order without retaining all physical entries in memory', async () => {
    const scratch = createPortableScratchLeaf(root(), randomUUID(), invalid);
    const journal = journalFor(scratch);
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

  it('settles the active sort-run iterator when its consumer stops after the first entry', async () => {
    const scratch = createPortableScratchLeaf(root(), randomUUID(), invalid);
    const journal = journalFor(scratch);
    await journal.append({
      kind: 'OWNER_RECORD',
      ownerId: 'user-control',
      id: 'first',
      totalBytes: 1,
      fullDigest: 'a'.repeat(64),
      firstGlobalSequence: 0,
      partCount: 1,
    });

    const observed = [];
    for await (const entry of journal.entries()) {
      observed.push(entry.id);
      break;
    }

    expect(observed).toEqual(['first']);
    expect(() => discardJournal(journal)).not.toThrow();
  });
});
