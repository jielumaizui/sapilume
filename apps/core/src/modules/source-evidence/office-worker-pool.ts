import { type ChildProcess, fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import { officeWorkerLaunch } from './office-worker-sandbox.js';
import { SourceFileImportInvalid, SourceFileImportUnsupported, SourceFileParserUnavailable, SourceFileParseTimeout } from './source-evidence-values.js';
import type { OfficeParserId } from './source-import-formats.js';
import type { OfficeParsePort, SourceParseResult } from './source-parsers.js';
import {
  ipcBytes,
  OFFICE_CANONICAL_MAX_BYTES,
  OFFICE_LOCATOR_MAX_COUNT,
  OFFICE_LOCATOR_MAX_BYTES,
  OFFICE_WORKER_DEADLINE_MS,
  OFFICE_WORKER_IPC_MAX_BYTES,
  OFFICE_WORKER_MEMORY_MB,
  OFFICE_WORKER_POOL_DEFAULT_SIZE,
  OFFICE_WORKER_POOL_MAX_SIZE,
  OfficeLocatorLineSchema,
  type OfficeWorkerRequest,
  type OfficeWorkerResponse,
  OfficeWorkerResponseSchema,
} from './worker/office-worker-protocol.js';

interface PendingParse {
  readonly requestId: string;
  readonly generation: number;
  readonly resolve: (result: SourceParseResult) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
  readonly paths: StagedPaths;
}

interface StagedPaths {
  readonly inputPath: string;
  readonly outputPath: string;
  readonly locatorPath: string;
}

interface WorkerSlot {
  readonly child: ChildProcess;
  readonly generation: number;
  readonly stagingDir: string;
  pending: PendingParse | null;
  /** Synchronous reservation held from acquisition until the pending parse settles. */
  reserved: boolean;
  retiring: boolean;
  faulted: boolean;
}

export interface OfficeParseWorkerPoolOptions {
  /** Bounded staging directory under the Core data dir; bytes never cross IPC. */
  readonly tempDir: string;
  readonly workerEntryPath?: string | undefined;
  readonly defaultSize?: number | undefined;
  readonly maxSize?: number | undefined;
  readonly deadlineMs?: number | undefined;
  readonly deadlineNowMs?: (() => number) | undefined;
}

/**
 * Core-owned non-Windows office parser pool. Every parse runs in a
 * child process with a minimal environment, a memory cap and Node's deny-by-
 * default permission model. Each child can read/write only its private
 * staging directory plus immutable runtime code; network, child process,
 * worker, addon, FFI and WASI capabilities stay denied. A request-level
 * deadline retires the child (SIGTERM, then SIGKILL after 100 ms) and
 * consecutive unexpected exits block replenishment. There is no main-thread
 * fallback. Staged temp files are removed on every outcome, including
 * timeouts and crashes.
 */
export class OfficeParseWorkerPool implements OfficeParsePort {
  private static readonly RESTART_BACKOFF_MS = 100;
  private static readonly SIGKILL_GRACE_MS = 100;
  private readonly slots = new Set<WorkerSlot>();
  private readonly entryPath: string;
  private readonly defaultSize: number;
  private readonly maxSize: number;
  private readonly deadlineMs: number;
  private readonly deadlineNowMs: () => number;
  private nextGeneration = 1;
  private closing = false;
  private stagingSwept = false;
  private consecutiveUnexpectedExits = 0;
  private replenishmentBlocked = false;
  private restartNotBeforeMs = 0;

  constructor(private readonly options: OfficeParseWorkerPoolOptions) {
    this.entryPath = options.workerEntryPath ?? fileURLToPath(new URL('./worker/office-worker-entry.js', import.meta.url));
    this.defaultSize = options.defaultSize ?? OFFICE_WORKER_POOL_DEFAULT_SIZE;
    this.maxSize = options.maxSize ?? OFFICE_WORKER_POOL_MAX_SIZE;
    this.deadlineMs = options.deadlineMs ?? OFFICE_WORKER_DEADLINE_MS;
    this.deadlineNowMs = options.deadlineNowMs ?? (() => performance.now());
    if (this.defaultSize < 1 || this.maxSize < this.defaultSize || this.maxSize > OFFICE_WORKER_POOL_MAX_SIZE) {
      throw new SourceFileParserUnavailable();
    }
  }

  /**
   * Removes staged temp files orphaned by an earlier main-process crash.
   * Runs once, synchronously, before the first child is spawned.
   */
  private sweepStagingOnce(): void {
    if (this.stagingSwept) return;
    this.stagingSwept = true;
    try {
      mkdirSync(this.options.tempDir, { recursive: true });
      for (const name of readdirSync(this.options.tempDir)) {
        if (/^(?:in|out|loc)-/.test(name)) {
          rmSync(join(this.options.tempDir, name), { force: true });
        } else if (/^slot-\d+$/.test(name)) {
          rmSync(join(this.options.tempDir, name), { recursive: true, force: true });
        }
      }
    } catch (error) {
      throw new SourceFileParserUnavailable(error);
    }
  }

  /** The bounded staging directory (tests and diagnostics only). */
  stagingDir(): string {
    return [...this.slots].find((slot) => !slot.retiring)?.stagingDir ?? [...this.slots][0]?.stagingDir ?? this.options.tempDir;
  }

  start(): void {
    if (this.closing) throw new SourceFileParserUnavailable();
    if (this.replenishmentBlocked) {
      if (this.deadlineNowMs() < this.restartNotBeforeMs) {
        throw new SourceFileParserUnavailable();
      }
      this.replenishmentBlocked = false;
      this.consecutiveUnexpectedExits = 0;
    }
    this.sweepStagingOnce();
    this.replenish();
  }

  async parse(parserId: OfficeParserId, originalBytes: Buffer): Promise<SourceParseResult> {
    if (this.closing) throw new SourceFileParserUnavailable();
    try {
      this.start();
    } catch (error) {
      throw error instanceof SourceFileParserUnavailable ? error : new SourceFileParserUnavailable(error);
    }
    let slot = [...this.slots].find((candidate) => candidate.pending === null && !candidate.reserved && !candidate.retiring);
    if (slot === undefined && this.activeSlotCount() < this.maxSize) slot = this.spawn();
    if (slot === undefined) throw new SourceFileParserUnavailable();
    slot.reserved = true;

    const requestId = randomUUID();
    const paths: StagedPaths = {
      inputPath: join(slot.stagingDir, `in-${requestId}`),
      outputPath: join(slot.stagingDir, `out-${requestId}`),
      locatorPath: join(slot.stagingDir, `loc-${requestId}`),
    };
    try {
      await mkdir(this.options.tempDir, { recursive: true });
      await writeFile(paths.inputPath, originalBytes, { flag: 'wx' });
    } catch (error) {
      slot.reserved = false;
      await this.cleanup(paths);
      throw new SourceFileParserUnavailable(error);
    }
    const request: OfficeWorkerRequest = {
      kind: 'PARSE',
      requestId,
      generation: slot.generation,
      parserId,
      ...paths,
      inputSha256: createHash('sha256').update(originalBytes).digest('hex'),
    };
    if (ipcBytes(request) > OFFICE_WORKER_IPC_MAX_BYTES) {
      slot.reserved = false;
      await this.cleanup(paths);
      throw new SourceFileParserUnavailable();
    }
    try {
      return await new Promise<SourceParseResult>((resolve, reject) => {
        const timer = setTimeout(() => this.timeout(slot!, requestId), this.deadlineMs);
        slot!.pending = { requestId, generation: slot!.generation, resolve, reject, timer, paths };
        slot!.child.send(request, (error) => {
          if (error !== null) this.fail(slot!, new SourceFileParserUnavailable(error));
        });
      });
    } finally {
      await this.cleanup(paths);
    }
  }

  async close(): Promise<void> {
    const slots = [...this.slots];
    this.shutdown();
    await Promise.all(
      slots.map(
        (slot) =>
          new Promise<void>((resolve) => {
            slot.child.once('close', () => resolve());
          }),
      ),
    );
  }

  /** Starts deterministic child retirement synchronously for constructor rollback. */
  shutdown(): void {
    if (this.closing) return;
    this.closing = true;
    for (const slot of [...this.slots]) {
      const pending = slot.pending;
      if (pending !== null) {
        clearTimeout(pending.timer);
        slot.pending = null;
        pending.reject(new SourceFileParserUnavailable());
      }
      slot.reserved = false;
      slot.retiring = true;
      this.terminate(slot);
    }
  }

  private async cleanup(paths: StagedPaths): Promise<void> {
    await Promise.all([rm(paths.inputPath, { force: true }), rm(paths.outputPath, { force: true }), rm(paths.locatorPath, { force: true })]);
  }

  private spawn(): WorkerSlot {
    const generation = this.nextGeneration;
    const stagingDir = join(this.options.tempDir, `slot-${generation}`);
    mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
    const launch = officeWorkerLaunch(this.entryPath, stagingDir, OFFICE_WORKER_MEMORY_MB);
    const child = fork(this.entryPath, [], {
      ...launch,
      env: {
        ...launch.env,
        SAPILUME_OFFICE_LOCATOR_MAX_BYTES: String(OFFICE_LOCATOR_MAX_BYTES),
        SAPILUME_OFFICE_PDFJS_INLINE_WORKER: '1',
      },
      serialization: 'json',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const slot: WorkerSlot = {
      child,
      generation,
      stagingDir,
      pending: null,
      reserved: false,
      retiring: false,
      faulted: false,
    };
    this.nextGeneration += 1;
    this.slots.add(slot);
    child.on('message', (message: unknown) => void this.receive(slot, message));
    child.once('error', () => this.fail(slot, new SourceFileParserUnavailable()));
    // `exit` releases capacity promptly; `close` also covers spawn errors that
    // never produce an exit event. `exited` is idempotent across both signals.
    child.once('exit', () => this.exited(slot));
    child.once('close', () => this.exited(slot));
    return slot;
  }

  private async receive(slot: WorkerSlot, message: unknown): Promise<void> {
    const pending = slot.pending;
    if (pending === null) return;
    if (ipcBytes(message) > OFFICE_WORKER_IPC_MAX_BYTES) {
      this.fail(slot, new SourceFileParserUnavailable());
      return;
    }
    const parsed = OfficeWorkerResponseSchema.safeParse(message);
    if (!parsed.success) {
      this.fail(slot, new SourceFileParserUnavailable());
      return;
    }
    if (parsed.data.requestId !== pending.requestId || parsed.data.generation !== pending.generation) return;
    clearTimeout(pending.timer);
    slot.pending = null;
    slot.reserved = false;
    this.consecutiveUnexpectedExits = 0;
    this.replenishmentBlocked = false;
    this.restartNotBeforeMs = 0;
    if (parsed.data.outcome === 'INVALID') {
      pending.reject(new SourceFileImportInvalid(parsed.data.detail));
      return;
    }
    if (parsed.data.outcome === 'UNSUPPORTED') {
      pending.reject(new SourceFileImportUnsupported(parsed.data.errorCode));
      return;
    }
    try {
      pending.resolve(await this.readBack(parsed.data, pending.paths));
    } catch (error) {
      const failure = error instanceof SourceFileParserUnavailable ? error : new SourceFileParserUnavailable(error);
      pending.reject(failure);
      this.fail(slot, failure);
    }
  }

  /** Reads the staged worker outputs back under the fixed caps and digests. */
  private async readBack(result: Extract<OfficeWorkerResponse, { outcome: 'PARSED' }>, paths: StagedPaths): Promise<SourceParseResult> {
    const canonical = Buffer.from(readUtf8RegularFileNoFollow(paths.outputPath, OFFICE_CANONICAL_MAX_BYTES).content, 'utf8');
    if (canonical.byteLength !== result.canonicalByteLength || createHash('sha256').update(canonical).digest('hex') !== result.canonicalSha256) {
      throw new SourceFileParserUnavailable();
    }
    const locatorBytes = Buffer.from(readUtf8RegularFileNoFollow(paths.locatorPath, OFFICE_LOCATOR_MAX_BYTES).content, 'utf8');
    if (createHash('sha256').update(locatorBytes).digest('hex') !== result.locatorSha256) {
      throw new SourceFileParserUnavailable();
    }
    const lines = locatorBytes.toString('utf8').split('\n');
    if (lines.length !== result.locatorCount || lines.length > OFFICE_LOCATOR_MAX_COUNT) {
      throw new SourceFileParserUnavailable();
    }
    const nativeLocators = lines.map((line) => {
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        // A faulty child must never leak a raw SyntaxError into the owner path.
        throw new SourceFileParserUnavailable();
      }
      const locator = OfficeLocatorLineSchema.safeParse(raw);
      if (!locator.success) throw new SourceFileParserUnavailable();
      return locator.data;
    });
    return { canonicalBytes: canonical, warnings: result.warnings, nativeLocators };
  }

  private timeout(slot: WorkerSlot, requestId: string): void {
    if (slot.pending?.requestId !== requestId) return;
    const pending = slot.pending;
    slot.pending = null;
    slot.reserved = false;
    slot.retiring = true;
    pending.reject(new SourceFileParseTimeout());
    this.terminate(slot);
    this.replenish();
  }

  private fail(slot: WorkerSlot, error: SourceFileParserUnavailable): void {
    slot.faulted = true;
    const pending = slot.pending;
    if (pending !== null) {
      clearTimeout(pending.timer);
      slot.pending = null;
      pending.reject(error);
    }
    slot.reserved = false;
    if (!slot.retiring) {
      slot.retiring = true;
      this.terminate(slot);
    }
  }

  private exited(slot: WorkerSlot): void {
    if (!this.slots.has(slot)) return;
    const pending = slot.pending;
    const unexpected = !slot.retiring || slot.faulted;
    if (pending !== null) {
      clearTimeout(pending.timer);
      pending.reject(new SourceFileParserUnavailable());
    }
    slot.pending = null;
    slot.reserved = false;
    this.slots.delete(slot);
    rmSync(slot.stagingDir, { recursive: true, force: true });
    if (unexpected) {
      this.consecutiveUnexpectedExits += 1;
      if (this.consecutiveUnexpectedExits >= 2) {
        this.replenishmentBlocked = true;
        this.restartNotBeforeMs = this.deadlineNowMs() + OfficeParseWorkerPool.RESTART_BACKOFF_MS;
      }
    }
    this.replenish();
  }

  private activeSlotCount(): number {
    let count = 0;
    for (const slot of this.slots) {
      if (!slot.retiring) count += 1;
    }
    return count;
  }

  private replenish(): void {
    if (this.closing || this.replenishmentBlocked) return;
    while (this.activeSlotCount() < this.defaultSize) this.spawn();
  }

  private terminate(slot: WorkerSlot): void {
    if (slot.child.exitCode !== null || slot.child.signalCode !== null) return;
    slot.child.kill('SIGTERM');
    const kill = setTimeout(() => {
      if (slot.child.exitCode === null && slot.child.signalCode === null) {
        slot.child.kill('SIGKILL');
      }
    }, OfficeParseWorkerPool.SIGKILL_GRACE_MS);
    kill.unref();
  }
}
