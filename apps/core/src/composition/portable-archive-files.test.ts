import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runAllCleanups } from '../support/resource-cleanup.js';
import * as files from './fs-target-discipline.js';
import { PortableArchiveFileInventoryJournal } from './portable-archive-files.js';
import { createPortableScratchLeaf } from './portable-scratch-discipline.js';

const roots: string[] = [];
const journals: PortableArchiveFileInventoryJournal[] = [];
const liveWriters = new Set<files.OwnerOnlyRegularFileWriter>();
const invalid = (detail: string): Error => new Error(`invalid: ${detail}`);

function root(): string {
  const path = mkdtempSync(join(tmpdir(), 'sapilume-portable-inventory-'));
  roots.push(path);
  return path;
}

afterEach(() => {
  vi.restoreAllMocks();
  runAllCleanups('portable archive inventory fixture cleanup failed', [
    ...journals
      .splice(0)
      .reverse()
      .map((journal) => () => journal.discard()),
    ...[...liveWriters].map((writer) => () => {
      liveWriters.delete(writer);
      writer.discard();
    }),
    ...roots
      .splice(0)
      .reverse()
      .map((ownedRoot) => () => rmSync(ownedRoot, { recursive: true, force: true })),
  ]);
});

function journalFor(scratch: ReturnType<typeof createPortableScratchLeaf>, sortBufferMaxBytes?: number): PortableArchiveFileInventoryJournal {
  const journal = new PortableArchiveFileInventoryJournal(scratch, invalid, 'inventory', sortBufferMaxBytes);
  journals.push(journal);
  return journal;
}

function discardJournal(journal: PortableArchiveFileInventoryJournal): void {
  journal.discard();
  const index = journals.indexOf(journal);
  if (index >= 0) journals.splice(index, 1);
}

describe('portable archive inventory scratch journal', () => {
  it.each([0, 4096, 64 * 1024 * 1024 + 1, Number.NaN])('rejects an unsafe sort buffer budget %s before creating files', (budget) => {
    const scratch = createPortableScratchLeaf(root(), randomUUID(), invalid);
    const create = vi.spyOn(files, 'createOwnerOnlyRegularFileWriter');
    expect(() => journalFor(scratch, budget)).toThrow('sort buffer is invalid');
    expect(create).not.toHaveBeenCalled();
  });

  it('does not publish buffered entries when the source journal fails final verification', async () => {
    const scratch = createPortableScratchLeaf(root(), randomUUID(), invalid);
    const journal = journalFor(scratch);
    await journal.append({
      kind: 'OWNER_RECORD',
      ownerId: 'user-control',
      id: 'user',
      totalBytes: 1,
      fullDigest: 'a'.repeat(64),
      firstGlobalSequence: 0,
      partCount: 1,
    });
    const read = files.readOwnerOnlyRegularFileChunks;
    const failure = new Error('injected journal verification failure');
    vi.spyOn(files, 'readOwnerOnlyRegularFileChunks').mockImplementation(async function* (input) {
      yield* read(input);
      throw failure;
    });
    await expect(journal.entries()[Symbol.asyncIterator]().next()).rejects.toBe(failure);
    expect(() => discardJournal(journal)).not.toThrow();
  });

  it.each(['complete', 'early-return', 'read-failure'] as const)('settles every sort run and preserves failures on %s', async (outcome) => {
    const scratch = createPortableScratchLeaf(root(), randomUUID(), invalid);
    const journal = journalFor(scratch, 4 * 1024 + 4);
    const expected: string[] = [];
    for (const ownerId of ['user-control', 'data-lifecycle'] as const) {
      for (let index = 0; index < 20; index += 1) {
        const id = `${ownerId}-${String(index).padStart(2, '0')}`;
        expected.push(id);
        await journal.append({ kind: 'OWNER_RECORD', ownerId, id, totalBytes: 1, fullDigest: 'a'.repeat(64), firstGlobalSequence: 0, partCount: 1 });
      }
    }
    const read = files.readOwnerOnlyRegularFileChunks;
    const primary = new Error('injected sort read failure');
    if (outcome === 'read-failure') {
      vi.spyOn(files, 'readOwnerOnlyRegularFileChunks').mockImplementation(async function* (input) {
        yield* read(input);
        if (input.expected.path.endsWith('inventory-sort-1-1.bin')) throw primary;
      });
    }
    const unlink = files.unlinkRegularFileNoFollow;
    const attempted: string[] = [];
    const cleanupFailures: Error[] = [];
    vi.spyOn(files, 'unlinkRegularFileNoFollow').mockImplementation((path, identity, fail) => {
      attempted.push(path);
      unlink(path, identity, fail);
      const failure = new Error(`injected unlink completion failure ${attempted.length}`);
      cleanupFailures.push(failure);
      throw failure;
    });
    const observed: string[] = [];
    let failure: unknown;
    try {
      for await (const entry of journal.entries()) {
        observed.push(entry.id);
        if (outcome === 'early-return' && observed.length === expected.length) break;
      }
    } catch (error) {
      failure = error;
    }
    expect(observed).toEqual(expected);
    expect(attempted).toEqual([1, 0].flatMap((group) => [1, 0].map((run) => join(scratch.path, `inventory-sort-${group}-${run}.bin`))));
    expect(attempted.every((path) => !existsSync(path))).toBe(true);
    expect(failure).toBeInstanceOf(AggregateError);
    const errors = (failure as AggregateError).errors;
    expect(errors).toHaveLength(outcome === 'read-failure' ? 2 : 1);
    if (outcome === 'read-failure') expect(errors[0]).toBe(primary);
    expect(errors.at(-1)).toBeInstanceOf(AggregateError);
    expect((errors.at(-1) as AggregateError).errors).toEqual(cleanupFailures);
    expect(cleanupFailures).toHaveLength(4);
    discardJournal(journal);
    expect(attempted).toHaveLength(4);
  });

  it.each([0, 2])('discards all five actual writers when writer %i reports a cleanup failure', async (failedIndex) => {
    const scratch = createPortableScratchLeaf(root(), randomUUID(), invalid);
    const create = files.createOwnerOnlyRegularFileWriter;
    const writers: files.OwnerOnlyRegularFileWriter[] = [];
    const discarded: number[] = [];
    const failure = new Error('injected post-close failure');
    vi.spyOn(files, 'createOwnerOnlyRegularFileWriter').mockImplementation((input) => {
      const writer = create(input);
      liveWriters.add(writer);
      const index = writers.push(writer) - 1;
      return {
        ...writer,
        discard: () => {
          writer.discard();
          liveWriters.delete(writer);
          discarded.push(index);
          if (index === failedIndex) throw failure;
        },
      };
    });
    const journal = new PortableArchiveFileInventoryJournal(scratch, invalid);
    let caught: unknown;
    try {
      journal.discard();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AggregateError);
    expect((caught as AggregateError).errors).toEqual([failure]);
    expect(discarded).toEqual([0, 1, 2, 3, 4]);
    for (const writer of writers) await expect(writer.write(Buffer.from('x'))).rejects.toThrow();
  });

  it('preserves creation and discard failures while closing every acquired writer', async () => {
    const scratch = createPortableScratchLeaf(root(), randomUUID(), invalid);
    const create = files.createOwnerOnlyRegularFileWriter;
    const writers: files.OwnerOnlyRegularFileWriter[] = [];
    const discarded: number[] = [];
    const creationFailure = new Error('injected creation failure');
    const cleanupFailure = new Error('injected discard failure');
    vi.spyOn(files, 'createOwnerOnlyRegularFileWriter').mockImplementation((input) => {
      if (writers.length === 3) throw creationFailure;
      const writer = create(input);
      liveWriters.add(writer);
      const index = writers.push(writer) - 1;
      return {
        ...writer,
        discard: () => {
          writer.discard();
          liveWriters.delete(writer);
          discarded.push(index);
          if (index === 2) throw cleanupFailure;
        },
      };
    });
    let failure: unknown;
    try {
      new PortableArchiveFileInventoryJournal(scratch, invalid);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors).toEqual([creationFailure, cleanupFailure]);
    expect(discarded).toEqual([2, 1, 0]);
    for (const writer of writers) await expect(writer.write(Buffer.from('x'))).rejects.toThrow();
  });

  it('closes the remaining writers after a partial finish fails', async () => {
    const scratch = createPortableScratchLeaf(root(), randomUUID(), invalid);
    const create = files.createOwnerOnlyRegularFileWriter;
    const writers: files.OwnerOnlyRegularFileWriter[] = [];
    const failure = new Error('injected finish identity failure');
    vi.spyOn(files, 'createOwnerOnlyRegularFileWriter').mockImplementation((input) => {
      const writer = create(input);
      const index = writers.push(writer) - 1;
      return {
        ...writer,
        finish: () => {
          const identity = writer.finish();
          if (index === 2) throw failure;
          return identity;
        },
      };
    });
    const journal = journalFor(scratch);
    await expect(journal.entries()[Symbol.asyncIterator]().next()).rejects.toBe(failure);
    discardJournal(journal);
    for (const writer of writers) await expect(writer.write(Buffer.from('x'))).rejects.toThrow();
  });

  it('sorts bounded owner streams in memory without writing a redundant sort run', async () => {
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

    const create = vi.spyOn(files, 'createOwnerOnlyRegularFileWriter');
    const entries = [];
    for await (const entry of journal.entries()) entries.push(`${entry.ownerId}:${entry.kind}:${entry.id}`);
    expect(create).not.toHaveBeenCalled();
    expect(entries).toEqual([
      'user-control:OWNER_RECORD:a-user',
      'user-control:OWNER_RECORD:z-user',
      'data-lifecycle:OWNER_RECORD:epoch',
      'source-evidence:OWNER_RECORD:source',
      'source-evidence:CONTENT:content',
      'cognition:OWNER_RECORD:cognition',
    ]);
  });

  it.each([undefined, 4 * 1024 + 4])('settles the iterator with buffer budget %s when its consumer stops after the first entry', async (budget) => {
    const scratch = createPortableScratchLeaf(root(), randomUUID(), invalid);
    const journal = journalFor(scratch, budget);
    for (let index = 19; index >= 0; index -= 1) {
      await journal.append({
        kind: 'OWNER_RECORD',
        ownerId: 'user-control',
        id: `entry-${String(index).padStart(2, '0')}`,
        totalBytes: 1,
        fullDigest: 'a'.repeat(64),
        firstGlobalSequence: 0,
        partCount: 1,
      });
    }

    const observed = [];
    for await (const entry of journal.entries()) {
      observed.push(entry.id);
      break;
    }

    expect(observed).toEqual(['entry-00']);
    expect(() => discardJournal(journal)).not.toThrow();
  });
});
