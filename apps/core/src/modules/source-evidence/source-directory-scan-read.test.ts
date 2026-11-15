import { lstatSync, mkdtempSync, realpathSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { directoryScan, type DirectoryScanHandle } from '../../platform/directory-scan.js';
import * as nativeFile from '../../platform/open-regular-file-no-follow.js';
import { runAllCleanups } from '../../support/resource-cleanup.js';
import type { DirectoryFileReadPort } from './source-directory-contract.js';
import { readDirectoryFileAtCut } from './source-directory-scan-fs.js';

const roots: string[] = [];
const parents: DirectoryScanHandle[] = [];
const maxBytes = 1024 * 1024;
type ReadInput = Parameters<DirectoryFileReadPort['read']>[0];

afterEach(() => {
  vi.restoreAllMocks();
  runAllCleanups('directory reader fixture cleanup failed', [
    ...parents.splice(0).map((parent) => () => directoryScan.close(parent)),
    ...roots.splice(0).map((root) => () => rmSync(root, { recursive: true, force: true })),
  ]);
});

function fixture(size = 256 * 1024) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'sapilume-directory-read-')));
  roots.push(root);
  const absolutePath = join(root, 'entry.md');
  const body = Buffer.alloc(size, 0x61);
  writeFileSync(absolutePath, body);
  const rootStats = lstatSync(root, { bigint: true });
  const parent = directoryScan.open(root, String(rootStats.dev), String(rootStats.ino));
  parents.push(parent);
  const stats = lstatSync(absolutePath, { bigint: true });
  const controller = new AbortController();
  const input: ReadInput = {
    absolutePath,
    parent,
    leaf: 'entry.md',
    dev: String(stats.dev),
    ino: String(stats.ino),
    byteLength: size,
    maxBytes,
    mtimeNs: String(stats.mtimeNs),
    ctimeNs: String(stats.ctimeNs),
    deadlineAtMs: Date.now() + 60_000,
    signal: controller.signal,
  };
  return { body, input, controller };
}

async function recordedRead(
  input: ReadInput,
  allocations: number[],
  afterChunk: (index: number) => void = () => undefined,
  platform: NodeJS.Platform = process.platform,
) {
  const allocate = Buffer.allocUnsafe;
  const observer = vi.spyOn(Buffer, 'allocUnsafe').mockImplementation((size) => {
    allocations.push(size);
    return allocate(size);
  });
  try {
    return await readDirectoryFileAtCut(input, afterChunk, platform);
  } finally {
    observer.mockRestore();
  }
}

function observeHandle(adapt: (handle: nativeFile.NoFollowFileHandle) => nativeFile.NoFollowFileHandle = (handle) => handle) {
  const open = nativeFile.openDirectoryRegularFile;
  let closed = false;
  const observer = vi.spyOn(nativeFile, 'openDirectoryRegularFile').mockImplementation((...args) => {
    const handle = open(...args);
    const adapted = adapt(handle);
    return {
      ...adapted,
      close: async () => {
        await handle.close();
        closed = true;
      },
    };
  });
  return { observer, closed: () => closed };
}

describe.each(['darwin', 'win32'] as const)('real held fd with %s shared reader branch', (platform) => {
  it.each([
    { size: 0, limit: 0 },
    { size: 0, limit: maxBytes },
    { size: maxBytes - 1, limit: maxBytes },
    { size: maxBytes, limit: maxBytes },
  ])('preserves a legal body and bounded allocation: %j', async ({ size, limit }) => {
    const { input, body } = fixture(size);
    const allocations: number[] = [];
    const handle = observeHandle();
    const result = await recordedRead({ ...input, maxBytes: limit }, allocations, undefined, platform);
    expect(result).toEqual({ kind: 'STABLE', bytes: body });
    expect(allocations).toEqual(platform === 'win32' ? [size, Math.min(64 * 1024, size)] : [size]);
    expect(handle.closed()).toBe(true);
  });
});

it.each([
  { byteLength: -1, maxBytes },
  { byteLength: 0.5, maxBytes },
  { byteLength: Number.NaN, maxBytes },
  { byteLength: Number.POSITIVE_INFINITY, maxBytes },
  { byteLength: Number.MAX_SAFE_INTEGER + 1, maxBytes },
  { byteLength: maxBytes + 1, maxBytes },
  { byteLength: 0, maxBytes: -1 },
  { byteLength: 0, maxBytes: 0.5 },
  { byteLength: 0, maxBytes: Number.NaN },
  { byteLength: 0, maxBytes: Number.POSITIVE_INFINITY },
  { byteLength: 0, maxBytes: Number.MAX_SAFE_INTEGER + 1 },
])('rejects invalid or over-limit observed sizes before native open: %j', async (sizes) => {
  const { input } = fixture(0);
  const allocations: number[] = [];
  const handle = observeHandle();
  expect(await recordedRead({ ...input, ...sizes }, allocations)).toEqual({ kind: 'ENTRY_DRIFT' });
  expect(allocations).toEqual([]);
  expect(handle.observer).not.toHaveBeenCalled();
});

it('checks the actual fd after opening before allocating a file that grew past the limit', async () => {
  const { input } = fixture(maxBytes);
  const grownBody = Buffer.alloc(maxBytes + 1, 0x62);
  const handle = observeHandle((held) => {
    writeFileSync(input.absolutePath, grownBody);
    return held;
  });
  const allocations: number[] = [];
  expect(await recordedRead(input, allocations)).toEqual({ kind: 'ENTRY_DRIFT' });
  expect(handle.observer).toHaveBeenCalledOnce();
  expect(allocations).toEqual([]);
  expect(handle.closed()).toBe(true);
});

it.each([-1n, BigInt(Number.MAX_SAFE_INTEGER) + 1n])('rejects injected invalid fd size %s without an enormous fixture', async (size) => {
  const { input } = fixture(0);
  const handle = observeHandle((held) => ({
    ...held,
    statBigInt: async () => Object.assign(await held.statBigInt(), { size }),
  }));
  const allocations: number[] = [];
  expect(await recordedRead(input, allocations)).toEqual({ kind: 'ENTRY_DRIFT' });
  expect(allocations).toEqual([]);
  expect(handle.closed()).toBe(true);
});

it.each(['before-open', 'after-stat'] as const)('honors cancellation %s before body allocation', async (phase) => {
  const { input, controller } = fixture(0);
  const reason = new Error('synthetic cancellation');
  if (phase === 'before-open') controller.abort(reason);
  const handle = observeHandle((held) => ({
    ...held,
    statBigInt: async () => {
      const stats = await held.statBigInt();
      controller.abort(reason);
      return stats;
    },
  }));
  const allocations: number[] = [];
  await expect(recordedRead(input, allocations)).rejects.toBe(reason);
  expect(allocations).toEqual([]);
  expect(handle.observer).toHaveBeenCalledTimes(phase === 'before-open' ? 0 : 1);
  expect(handle.closed()).toBe(phase === 'after-stat');
});

it.each(['before-open', 'after-stat'] as const)('honors the deadline %s before body allocation', async (phase) => {
  const { input } = fixture(0);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(input.deadlineAtMs + (phase === 'before-open' ? 1 : 0));
  const handle = observeHandle((held) => ({
    ...held,
    statBigInt: async () => {
      const stats = await held.statBigInt();
      clock.mockReturnValue(input.deadlineAtMs + 1);
      return stats;
    },
  }));
  const allocations: number[] = [];
  expect(await recordedRead(input, allocations)).toEqual({ kind: 'DEADLINE' });
  expect(allocations).toEqual([]);
  expect(handle.observer).toHaveBeenCalledTimes(phase === 'before-open' ? 0 : 1);
  expect(handle.closed()).toBe(phase === 'after-stat');
});

it('accumulates actual partial fd reads without additional body buffers', async () => {
  const { input, body } = fixture(4096);
  const handle = observeHandle((held) => ({
    ...held,
    read: (buffer, offset, length, position) => held.read(buffer, offset, Math.min(length, 137), position),
  }));
  const allocations: number[] = [];
  expect(await recordedRead(input, allocations, undefined, 'darwin')).toEqual({ kind: 'STABLE', bytes: body });
  expect(allocations).toEqual([body.byteLength]);
  expect(handle.closed()).toBe(true);
});

it.each([
  { fault: 'truncate', size: 256 * 1024 },
  { fault: 'abort', size: 256 * 1024 },
  { fault: 'deadline', size: 256 * 1024 },
  { fault: 'failure', size: 256 * 1024 },
  { fault: 'abort', size: 4096 },
  { fault: 'deadline', size: 4096 },
] as const)('closes the actual fd on a bounded read interruption: %j', async ({ fault, size }) => {
  const { input, controller } = fixture(size);
  const reason = new Error('synthetic read interruption');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(input.deadlineAtMs);
  const handle = observeHandle((held) => ({
    ...held,
    read: (...args) => (fault === 'failure' ? Promise.reject(reason) : held.read(...args)),
  }));
  const allocations: number[] = [];
  const result = recordedRead(input, allocations, (index) => {
    if (index !== 0) return;
    if (fault === 'truncate') truncateSync(input.absolutePath, 32 * 1024);
    if (fault === 'abort') controller.abort(reason);
    if (fault === 'deadline') clock.mockReturnValue(input.deadlineAtMs + 1);
  });
  if (fault === 'abort') await expect(result).rejects.toBe(reason);
  else expect(await result).toEqual({ kind: fault === 'deadline' ? 'DEADLINE' : fault === 'truncate' ? 'ENTRY_DRIFT' : 'UNREADABLE' });
  expect(allocations).toEqual([input.byteLength]);
  expect(handle.closed()).toBe(true);
});
