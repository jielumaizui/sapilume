import { canonicalJsonScj1, parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import { cleanupAndRethrow, runAllCleanups } from '../support/resource-cleanup.js';
import { settleAsyncIterators } from './async-iterator-settlement.js';
import {
  createOwnerOnlyRegularFileWriter,
  ensureFreeSpace,
  type OwnerOnlyRegularFileWriter,
  type RegularFileIdentity,
  readOwnerOnlyRegularFileChunks,
  unlinkRegularFileNoFollow,
} from './fs-target-discipline.js';
import type { PortableArchiveInventoryEntry, PortableArchiveInventoryJournal } from './portable-archive-semantic.js';
import { PORTABLE_INVENTORY_ENTRY_MAX_BYTES } from './portable-archive-semantic.js';
import type { PortableScratchLeaf } from './portable-scratch-discipline.js';

const INVENTORY_FILES = ['inventory-owner-0.bin', 'inventory-owner-1.bin', 'inventory-owner-2.bin', 'inventory-content.bin', 'inventory-owner-3.bin'] as const;
const SORT_BUFFER_MAX_BYTES = 64 * 1024 * 1024;
const MAX_SORT_RUNS_PER_GROUP = 64;

export function portableArchiveInventoryLeafNames(prefix: string): readonly string[] {
  if (!/^[a-z0-9-]{1,32}$/u.test(prefix)) throw new Error('PORTABLE_ARCHIVE_INVENTORY_INVALID');
  return INVENTORY_FILES.map((leafName) => `${prefix}-${leafName}`);
}

/** The complete, finite physical denominator for both external-sort journals. */
export function portableArchiveInventorySortLeafNames(prefixes: readonly string[] = ['write', 'verify']): readonly string[] {
  if (prefixes.some((prefix) => !/^[a-z0-9-]{1,32}$/u.test(prefix))) throw new Error('PORTABLE_ARCHIVE_INVENTORY_INVALID');
  return prefixes.flatMap((prefix) =>
    Array.from(
      { length: 5 * MAX_SORT_RUNS_PER_GROUP },
      (_, index) => `${prefix}-sort-${Math.floor(index / MAX_SORT_RUNS_PER_GROUP)}-${index % MAX_SORT_RUNS_PER_GROUP}.bin`,
    ),
  );
}

function group(entry: PortableArchiveInventoryEntry): number {
  if (entry.kind === 'CONTENT') return 3;
  const owner =
    entry.ownerId === 'user-control'
      ? 0
      : entry.ownerId === 'data-lifecycle'
        ? 1
        : entry.ownerId === 'source-evidence'
          ? 2
          : entry.ownerId === 'cognition'
            ? 4
            : -1;
  if (owner < 0) throw new Error('PORTABLE_ARCHIVE_INVENTORY_INVALID');
  return owner;
}

function encode(entry: PortableArchiveInventoryEntry): Buffer {
  const bytes = Buffer.from(
    canonicalJsonScj1({
      firstGlobalSequence: entry.firstGlobalSequence,
      fullDigest: entry.fullDigest,
      id: entry.id,
      kind: entry.kind,
      ownerId: entry.ownerId,
      partCount: entry.partCount,
      totalBytes: entry.totalBytes,
    }),
    'utf8',
  );
  if (bytes.length === 0 || bytes.length > PORTABLE_INVENTORY_ENTRY_MAX_BYTES) throw new Error('PORTABLE_ARCHIVE_INVENTORY_INVALID');
  const prefix = Buffer.allocUnsafe(4);
  prefix.writeUInt32BE(bytes.length, 0);
  return Buffer.concat([prefix, bytes]);
}

function decode(bytes: Buffer): PortableArchiveInventoryEntry {
  let value: unknown;
  try {
    value = parseCanonicalJsonScj1(bytes, () => new Error('PORTABLE_ARCHIVE_INVENTORY_INVALID'));
  } catch {
    throw new Error('PORTABLE_ARCHIVE_INVENTORY_INVALID');
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('PORTABLE_ARCHIVE_INVENTORY_INVALID');
  const entry = value as Record<string, unknown>;
  const totalBytes = entry.totalBytes;
  const firstGlobalSequence = entry.firstGlobalSequence;
  const partCount = entry.partCount;
  if (
    Object.keys(entry).sort().join('\0') !== ['firstGlobalSequence', 'fullDigest', 'id', 'kind', 'ownerId', 'partCount', 'totalBytes'].join('\0') ||
    (entry.kind !== 'OWNER_RECORD' && entry.kind !== 'CONTENT') ||
    (entry.ownerId !== 'user-control' && entry.ownerId !== 'data-lifecycle' && entry.ownerId !== 'source-evidence' && entry.ownerId !== 'cognition') ||
    typeof entry.id !== 'string' ||
    typeof entry.fullDigest !== 'string' ||
    typeof totalBytes !== 'number' ||
    !Number.isSafeInteger(totalBytes) ||
    totalBytes < 0 ||
    typeof firstGlobalSequence !== 'number' ||
    !Number.isSafeInteger(firstGlobalSequence) ||
    firstGlobalSequence < 0 ||
    typeof partCount !== 'number' ||
    !Number.isSafeInteger(partCount) ||
    partCount < 1
  )
    throw new Error('PORTABLE_ARCHIVE_INVENTORY_INVALID');
  return entry as unknown as PortableArchiveInventoryEntry;
}

interface InventoryOrderKey {
  readonly owner: number;
  readonly kind: number;
  readonly id: Buffer;
}

interface EncodedInventoryEntry {
  readonly entry: PortableArchiveInventoryEntry;
  readonly bytes: Buffer;
  readonly order: InventoryOrderKey;
}

function orderKey(entry: PortableArchiveInventoryEntry): InventoryOrderKey {
  return {
    owner: group(entry),
    kind: entry.kind === 'OWNER_RECORD' ? 0 : 1,
    id: Buffer.from(entry.id, 'utf8'),
  };
}

function compareOrder(left: InventoryOrderKey, right: InventoryOrderKey): number {
  return left.owner - right.owner || left.kind - right.kind || Buffer.compare(left.id, right.id);
}

async function* decodedEntries(input: {
  readonly identity: RegularFileIdentity;
  readonly invalid: (detail: string) => Error;
}): AsyncIterable<EncodedInventoryEntry> {
  let buffered = Buffer.alloc(0);
  for await (const chunk of readOwnerOnlyRegularFileChunks({ expected: input.identity, invalid: input.invalid })) {
    const bytes = Buffer.from(chunk);
    buffered = buffered.length === 0 ? bytes : Buffer.concat([buffered, bytes]);
    while (buffered.length >= 4) {
      const length = buffered.readUInt32BE(0);
      if (length === 0 || length > PORTABLE_INVENTORY_ENTRY_MAX_BYTES) throw input.invalid('portable inventory entry exceeds its bound');
      if (buffered.length < 4 + length) break;
      const bytes = Buffer.from(buffered.subarray(0, 4 + length));
      const entry = decode(bytes.subarray(4));
      buffered = buffered.subarray(4 + length);
      yield { entry, bytes, order: orderKey(entry) };
    }
    if (buffered.length > PORTABLE_INVENTORY_ENTRY_MAX_BYTES + 4) throw input.invalid('portable inventory entry exceeds its bound');
  }
  if (buffered.length !== 0) throw input.invalid('portable inventory is truncated');
}

interface HeapNode {
  readonly iterator: AsyncIterator<EncodedInventoryEntry>;
  readonly value: EncodedInventoryEntry;
}

function heapPush(heap: HeapNode[], value: HeapNode): void {
  heap.push(value);
  let index = heap.length - 1;
  while (index > 0) {
    const parent = Math.floor((index - 1) / 2);
    if (compareOrder(heap[parent]!.value.order, value.value.order) <= 0) break;
    heap[index] = heap[parent]!;
    index = parent;
  }
  heap[index] = value;
}

function heapPop(heap: HeapNode[]): HeapNode {
  const minimum = heap[0];
  const tail = heap.pop();
  if (minimum === undefined || tail === undefined) throw new Error('PORTABLE_ARCHIVE_INVENTORY_INVALID');
  if (heap.length === 0) return minimum;
  let index = 0;
  while (true) {
    const left = index * 2 + 1;
    if (left >= heap.length) break;
    const right = left + 1;
    const child = right < heap.length && compareOrder(heap[right]!.value.order, heap[left]!.value.order) < 0 ? right : left;
    if (compareOrder(tail.value.order, heap[child]!.value.order) <= 0) break;
    heap[index] = heap[child]!;
    index = child;
  }
  heap[index] = tail;
  return minimum;
}

/**
 * A bounded scratch-only index, not a product-state owner. Physical frame
 * order places content after all owner records; these five fixed streams emit
 * the one required inventory order. Bounded groups stay in memory; larger
 * groups spill sorted runs under the same fixed memory cap.
 */
export class PortableArchiveFileInventoryJournal implements PortableArchiveInventoryJournal {
  private readonly writers: OwnerOnlyRegularFileWriter[];
  private identities: readonly RegularFileIdentity[] | null = null;
  private readonly sortRuns: RegularFileIdentity[] = [];
  private entriesStarted = false;

  constructor(
    private readonly scratch: PortableScratchLeaf,
    private readonly invalid: (detail: string) => Error,
    private readonly prefix = 'inventory',
    private readonly sortBufferMaxBytes = SORT_BUFFER_MAX_BYTES,
  ) {
    if (!/^[a-z0-9-]{1,32}$/u.test(prefix)) throw invalid('portable inventory prefix is invalid');
    if (!Number.isSafeInteger(sortBufferMaxBytes) || sortBufferMaxBytes < PORTABLE_INVENTORY_ENTRY_MAX_BYTES + 4 || sortBufferMaxBytes > SORT_BUFFER_MAX_BYTES)
      throw invalid('portable inventory sort buffer is invalid');
    const writers: OwnerOnlyRegularFileWriter[] = [];
    try {
      for (const leafName of portableArchiveInventoryLeafNames(prefix)) {
        writers.push(createOwnerOnlyRegularFileWriter({ parent: scratch.identity, leafName, scratch: true, invalid }));
      }
    } catch (error) {
      cleanupAndRethrow(
        error,
        'portable inventory creation and cleanup failed',
        writers.reverse().map((writer) => () => writer.discard()),
      );
    }
    this.writers = writers;
  }

  async append(entry: PortableArchiveInventoryEntry): Promise<void> {
    if (this.identities !== null) throw this.invalid('portable inventory is sealed');
    const bytes = encode(entry);
    try {
      await this.writers[group(entry)]!.write(bytes);
    } finally {
      bytes.fill(0);
    }
  }

  async *entries(): AsyncIterable<PortableArchiveInventoryEntry> {
    if (this.entriesStarted) throw this.invalid('portable inventory entries may only be consumed once');
    this.entriesStarted = true;
    const failures: unknown[] = [];
    try {
      if (this.identities === null) this.identities = this.writers.map((writer) => writer.finish());
      for (const [groupIndex, identity] of this.identities.entries()) {
        yield* this.sortedEntries(identity, groupIndex);
      }
    } catch (error) {
      failures.push(error);
      throw error;
    } finally {
      try {
        this.removeSortRuns();
      } catch (error) {
        throw new AggregateError([...failures, error], 'portable inventory iteration cleanup failed');
      }
    }
  }

  /** Releases unsealed journal files before the operation owner cleans its leaf. */
  discard(): void {
    runAllCleanups('portable inventory discard failed', [
      ...(this.identities === null ? this.writers.map((writer) => () => writer.discard()) : []),
      () => this.removeSortRuns(),
    ]);
  }

  private async *sortedEntries(source: RegularFileIdentity, groupIndex: number): AsyncIterable<PortableArchiveInventoryEntry> {
    const requiredScratchBytes = source.size + this.sortBufferMaxBytes;
    if (!Number.isSafeInteger(requiredScratchBytes)) throw this.invalid('portable inventory sort space estimate is invalid');
    ensureFreeSpace(this.scratch.path, requiredScratchBytes, this.invalid);
    const runs: RegularFileIdentity[] = [];
    let values: EncodedInventoryEntry[] = [];
    let bufferedBytes = 0;
    const flush = async (): Promise<void> => {
      if (values.length === 0) return;
      if (runs.length >= MAX_SORT_RUNS_PER_GROUP) throw this.invalid('portable inventory sort run limit exceeded');
      values.sort((left, right) => compareOrder(left.order, right.order));
      const writer = createOwnerOnlyRegularFileWriter({
        parent: this.scratch.identity,
        leafName: `${this.prefix}-sort-${groupIndex}-${runs.length}.bin`,
        scratch: true,
        invalid: this.invalid,
      });
      try {
        for (const value of values) await writer.write(value.bytes);
        const identity = writer.finish();
        runs.push(identity);
        this.sortRuns.push(identity);
      } catch (error) {
        cleanupAndRethrow(error, 'portable inventory sort write and cleanup failed', [() => writer.discard()]);
      } finally {
        for (const value of values) {
          value.bytes.fill(0);
          value.order.id.fill(0);
        }
        values = [];
        bufferedBytes = 0;
      }
    };
    try {
      for await (const value of decodedEntries({ identity: source, invalid: this.invalid })) {
        if (bufferedBytes > 0 && bufferedBytes + value.bytes.length > this.sortBufferMaxBytes) await flush();
        values.push(value);
        bufferedBytes += value.bytes.length;
      }
      if (runs.length === 0) {
        values.sort((left, right) => compareOrder(left.order, right.order));
        for (const value of values) yield value.entry;
        return;
      }
      await flush();
    } finally {
      for (const value of values) {
        value.bytes.fill(0);
        value.order.id.fill(0);
      }
    }
    const heap: HeapNode[] = [];
    const iterators: AsyncIterator<EncodedInventoryEntry>[] = [];
    const primaryFailures: unknown[] = [];
    let activeNode: HeapNode | null = null;
    try {
      for (const run of runs) {
        const iterator = decodedEntries({ identity: run, invalid: this.invalid })[Symbol.asyncIterator]();
        iterators.push(iterator);
        const next = await iterator.next();
        if (!next.done) heapPush(heap, { iterator, value: next.value });
      }
      while (heap.length > 0) {
        activeNode = heapPop(heap);
        yield activeNode.value.entry;
        activeNode.value.bytes.fill(0);
        activeNode.value.order.id.fill(0);
        const next = await activeNode.iterator.next();
        if (!next.done) heapPush(heap, { iterator: activeNode.iterator, value: next.value });
        activeNode = null;
      }
    } catch (error) {
      primaryFailures.push(error);
      throw error;
    } finally {
      if (activeNode !== null) {
        activeNode.value.bytes.fill(0);
        activeNode.value.order.id.fill(0);
      }
      for (const node of heap) {
        node.value.bytes.fill(0);
        node.value.order.id.fill(0);
      }
      await settleAsyncIterators(iterators, primaryFailures);
    }
  }

  private removeSortRuns(): void {
    runAllCleanups(
      'portable inventory sort cleanup failed',
      this.sortRuns
        .splice(0)
        .reverse()
        .map((run) => () => unlinkRegularFileNoFollow(run.path, run, this.invalid)),
    );
  }
}
