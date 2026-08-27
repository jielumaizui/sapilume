import { type ChildProcess, fork } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import { SourceFileImportInvalid, SourceFileImportUnsupported, SourceFileParserUnavailable, SourceFileParseTimeout } from './source-evidence-values.js';
import type { OfficeParserId } from './source-import-formats.js';
import type { OfficeParsePort, SourceParseResult } from './source-parsers.js';
import {
  WindowsOfficeArtifactOwner,
  WINDOWS_OFFICE_OWNED_PATH_REMOVE_OPTIONS,
  type WindowsOfficeArtifactRecord,
  type WindowsOfficeArtifactSandbox,
  type WindowsOfficeOwnedArtifact,
} from './windows-office-worker-artifacts.js';
import {
  type OwnedOfficeChild,
  type WindowsOfficeProcessOwner,
  observeExactChildSettlement,
  pinOwnedOfficeChild,
  terminateOwnedOfficeChild,
  waitForExactChildClose,
} from './windows-office-worker-child.js';
import { windowsOfficeWorkerLaunch } from './windows-office-worker-sandbox.js';
import {
  ipcBytes,
  OFFICE_CANONICAL_MAX_BYTES,
  OFFICE_LOCATOR_MAX_BYTES,
  OFFICE_LOCATOR_MAX_COUNT,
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

interface StagedPaths {
  readonly inputPath: string;
  readonly outputPath: string;
  readonly locatorPath: string;
}

interface PendingParse {
  readonly requestId: string;
  readonly generation: number;
  readonly resolve: (result: SourceParseResult) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
  readonly paths: StagedPaths;
}

interface PreSlotChild extends OwnedOfficeChild {
  readonly artifact: WindowsOfficeOwnedArtifact;
  primaryFailure: unknown | null;
}

interface WorkerSlot extends OwnedOfficeChild {
  readonly generation: number;
  readonly ready: Promise<void>;
  readonly resolveReady: () => void;
  readonly rejectReady: (error: Error) => void;
  readyState: 'PENDING' | 'READY' | 'FAILED';
  readyTimer: NodeJS.Timeout | null;
  pending: PendingParse | null;
  reserved: boolean;
  retiring: boolean;
  faulted: boolean;
}

export interface WindowsOfficeSandboxOwner extends WindowsOfficeArtifactSandbox, WindowsOfficeProcessOwner {
  readonly launcherPath: string;
}

export interface OfficeWorkerRetirementReceipt {
  readonly processesSettled: boolean;
  readonly artifactsClean: boolean;
  readonly outstandingArtifacts: readonly WindowsOfficeArtifactRecord[];
  readonly failures: readonly unknown[];
}

export const OFFICE_WORKER_RETIREMENT_FAILED = 'OFFICE_WORKER_RETIREMENT_FAILED' as const;

export class OfficeWorkerRetirementFailure extends SourceFileParserUnavailable {
  readonly retirementCode = OFFICE_WORKER_RETIREMENT_FAILED;
  readonly processesSettled: boolean;
  readonly artifactsClean: boolean;
  readonly outstandingArtifacts: readonly WindowsOfficeArtifactRecord[];

  constructor(readonly receipt: OfficeWorkerRetirementReceipt) {
    super(receipt.failures.length === 1 ? receipt.failures[0] : new AggregateError(receipt.failures, 'Office worker retirement failed'));
    this.name = 'OfficeWorkerRetirementFailure';
    this.processesSettled = receipt.processesSettled;
    this.artifactsClean = receipt.artifactsClean;
    this.outstandingArtifacts = receipt.outstandingArtifacts;
  }
}

export function isOfficeWorkerRetirementFailure(error: unknown): error is OfficeWorkerRetirementFailure {
  return error instanceof OfficeWorkerRetirementFailure;
}

export interface WindowsOfficeParseWorkerPoolOptions {
  readonly tempDir: string;
  readonly sandbox: WindowsOfficeSandboxOwner;
  readonly workerEntryPath?: string | undefined;
  readonly defaultSize?: number | undefined;
  readonly maxSize?: number | undefined;
  readonly deadlineMs?: number | undefined;
  readonly deadlineNowMs?: (() => number) | undefined;
  readonly startupDeadlineMs?: number | undefined;
  readonly closeDeadlineMs?: number | undefined;
  readonly launchChild?: ((entryPath: string, launch: ReturnType<typeof windowsOfficeWorkerLaunch>) => ChildProcess) | undefined;
}

function exactReadyGeneration(message: unknown): number | null {
  if (typeof message !== 'object' || message === null || Array.isArray(message)) return null;
  const record = message as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.length !== 2 || keys[0] !== 'generation' || keys[1] !== 'kind' || record['kind'] !== 'READY') return null;
  return Number.isSafeInteger(record['generation']) && (record['generation'] as number) > 0 ? (record['generation'] as number) : null;
}

/** Windows-only Office parser owner: AppContainer process and recovery artifacts retire as one graph. */
export class WindowsOfficeParseWorkerPool implements OfficeParsePort {
  private static readonly RESTART_BACKOFF_MS = 100;
  private readonly slots = new Set<WorkerSlot>();
  private readonly preSlots = new Set<PreSlotChild>();
  private readonly artifactOwner: WindowsOfficeArtifactOwner;
  private readonly entryPath: string;
  private readonly defaultSize: number;
  private readonly maxSize: number;
  private readonly deadlineMs: number;
  private readonly deadlineNowMs: () => number;
  private readonly startupDeadlineMs: number;
  private readonly closeDeadlineMs: number;
  private readonly launchChild: (entryPath: string, launch: ReturnType<typeof windowsOfficeWorkerLaunch>) => ChildProcess;
  private closeAttempt: Promise<void> | null = null;
  private nextGeneration = 1;
  private closing = false;
  private consecutiveUnexpectedExits = 0;
  private replenishmentBlocked = false;
  private restartNotBeforeMs = 0;

  constructor(private readonly options: WindowsOfficeParseWorkerPoolOptions) {
    this.artifactOwner = new WindowsOfficeArtifactOwner(options.tempDir, options.sandbox);
    this.entryPath = options.workerEntryPath ?? fileURLToPath(new URL('./worker/office-worker-entry.js', import.meta.url));
    this.defaultSize = options.defaultSize ?? OFFICE_WORKER_POOL_DEFAULT_SIZE;
    this.maxSize = options.maxSize ?? OFFICE_WORKER_POOL_MAX_SIZE;
    this.deadlineMs = options.deadlineMs ?? OFFICE_WORKER_DEADLINE_MS;
    this.deadlineNowMs = options.deadlineNowMs ?? (() => performance.now());
    this.startupDeadlineMs = options.startupDeadlineMs ?? 5_000;
    this.closeDeadlineMs = options.closeDeadlineMs ?? 5_000;
    this.launchChild =
      options.launchChild ??
      ((entryPath, launch) =>
        fork(entryPath, [], {
          ...launch,
          serialization: 'json',
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        }));
    if (this.defaultSize < 1 || this.maxSize < this.defaultSize || this.maxSize > OFFICE_WORKER_POOL_MAX_SIZE) {
      throw new SourceFileParserUnavailable();
    }
  }

  stagingDir(): string {
    return [...this.slots][0]?.stagingDir ?? [...this.preSlots][0]?.stagingDir ?? this.artifactOwner.active?.workspacePath ?? this.options.tempDir;
  }

  outstandingArtifacts(): readonly WindowsOfficeArtifactRecord[] {
    return this.artifactOwner.outstanding();
  }

  start(): void {
    if (this.closing) throw new SourceFileParserUnavailable();
    if (this.preSlots.size > 0) throw new SourceFileParserUnavailable();
    if (this.replenishmentBlocked) {
      if (this.deadlineNowMs() < this.restartNotBeforeMs) throw new SourceFileParserUnavailable();
      this.replenishmentBlocked = false;
      this.consecutiveUnexpectedExits = 0;
    }
    this.artifactOwner.sweepAndRecoverOnce();
    this.artifactOwner.assertWorkspace();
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
    try {
      await slot.ready;
    } catch (error) {
      slot.reserved = false;
      throw error instanceof SourceFileParserUnavailable ? error : new SourceFileParserUnavailable(error);
    }

    const requestId = randomUUID();
    const paths: StagedPaths = {
      inputPath: join(slot.stagingDir, `in-${requestId}`),
      outputPath: join(slot.stagingDir, `out-${requestId}`),
      locatorPath: join(slot.stagingDir, `loc-${requestId}`),
    };
    try {
      await mkdir(slot.stagingDir, { recursive: true });
      await writeFile(paths.inputPath, originalBytes, { flag: 'wx' });
    } catch (error) {
      slot.reserved = false;
      await this.cleanupPaths(paths);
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
      await this.cleanupPaths(paths);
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
      await this.cleanupPaths(paths);
    }
  }

  close(): Promise<void> {
    if (this.closeAttempt !== null) return this.closeAttempt;
    const attempt = this.retire().finally(() => {
      if (this.closeAttempt === attempt) this.closeAttempt = null;
    });
    this.closeAttempt = attempt;
    return attempt;
  }

  private async retire(): Promise<void> {
    const slots = [...this.slots];
    const preSlots = [...this.preSlots];
    this.shutdown();
    const children: readonly OwnedOfficeChild[] = [...slots, ...preSlots];
    const processResults = await Promise.allSettled(children.map((child) => waitForExactChildClose(child.settlement, this.closeDeadlineMs)));
    const processFailures = processResults.filter((result): result is PromiseRejectedResult => result.status === 'rejected').map((result) => result.reason);
    const primaryFailures = preSlots.flatMap(({ primaryFailure }) => (primaryFailure === null ? [] : [primaryFailure]));
    const terminationFailures = children.flatMap((child) => child.terminationFailures.splice(0));
    const settlementFailures = children.flatMap(({ settlement }) => {
      if (settlement.failure === null) return [];
      const failure = settlement.failure;
      settlement.failure = null;
      return [failure];
    });
    if (processFailures.length > 0) {
      throw this.retirementFailure(false, [...primaryFailures, ...terminationFailures, ...settlementFailures, ...processFailures]);
    }
    for (const slot of slots) this.exited(slot);
    const preSlotCleanupFailures = this.retireSettledPreSlots(preSlots);
    const cleanupFailures = [...terminationFailures, ...settlementFailures, ...preSlotCleanupFailures];
    if (preSlotCleanupFailures.length === 0) cleanupFailures.push(...(await this.artifactOwner.retire()));
    if (cleanupFailures.length > 0 || this.preSlots.size > 0 || !this.artifactOwner.clean) {
      throw this.retirementFailure(true, [...primaryFailures, ...cleanupFailures]);
    }
  }

  shutdown(): void {
    const firstShutdown = !this.closing;
    this.closing = true;
    for (const slot of [...this.slots]) {
      if (firstShutdown) {
        const pending = slot.pending;
        if (pending !== null) {
          clearTimeout(pending.timer);
          slot.pending = null;
          pending.reject(new SourceFileParserUnavailable());
        }
        slot.reserved = false;
        slot.retiring = true;
      }
      this.terminate(slot);
    }
    for (const child of this.preSlots) terminateOwnedOfficeChild(child, child.artifact.profileName, this.options.sandbox);
  }

  private retirementFailure(processesSettled: boolean, failures: readonly unknown[]): OfficeWorkerRetirementFailure {
    return new OfficeWorkerRetirementFailure({
      processesSettled,
      artifactsClean: this.artifactOwner.clean && this.preSlots.size === 0,
      outstandingArtifacts: this.outstandingArtifacts(),
      failures,
    });
  }

  private spawn(): WorkerSlot {
    const generation = this.nextGeneration;
    const runtime = this.artifactOwner.prepareRuntime(this.entryPath);
    const stagingDir = join(runtime.root, `slot-${generation}`);
    let preSlot: PreSlotChild | null = null;
    try {
      rmSync(stagingDir, WINDOWS_OFFICE_OWNED_PATH_REMOVE_OPTIONS);
      mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
      const launch = windowsOfficeWorkerLaunch({
        entryPath: runtime.entryPath,
        launcherPath: this.options.sandbox.launcherPath,
        memoryMb: OFFICE_WORKER_MEMORY_MB,
        nodePath: runtime.nodePath,
        profileName: this.artifactOwner.active!.profileName,
        stagingDir,
      });
      const child = this.launchChild(runtime.entryPath, {
        ...launch,
        env: {
          ...launch.env,
          SAPILUME_OFFICE_GENERATION: String(generation),
          SAPILUME_OFFICE_LOCATOR_MAX_BYTES: String(OFFICE_LOCATOR_MAX_BYTES),
          SAPILUME_OFFICE_PDFJS_INLINE_WORKER: '1',
        },
      });
      preSlot = this.ownPreSlotChild(child, stagingDir, this.artifactOwner.active!);
      if (!pinOwnedOfficeChild(preSlot, this.options.sandbox)) throw new SourceFileParserUnavailable();
      if (preSlot.settlement.failure !== null) throw new SourceFileParserUnavailable(preSlot.settlement.failure);
      let resolveReady = (): void => undefined;
      let rejectReady = (_error: Error): void => undefined;
      const ready = new Promise<void>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
      });
      void ready.catch(() => undefined);
      const slot: WorkerSlot = {
        child,
        settlement: preSlot.settlement,
        generation,
        stagingDir,
        terminationRequested: false,
        killTimer: null,
        terminationFailures: [],
        ready,
        resolveReady,
        rejectReady,
        readyState: 'PENDING',
        readyTimer: null,
        pending: null,
        reserved: false,
        retiring: false,
        faulted: false,
      };
      child.on('message', (message: unknown) => void this.receive(slot, message));
      child.once('error', (error) => this.fail(slot, new SourceFileParserUnavailable(error)));
      void slot.settlement.closed.then(() => {
        if (slot.killTimer !== null) clearTimeout(slot.killTimer);
        slot.killTimer = null;
        this.exited(slot);
      });
      this.slots.add(slot);
      this.preSlots.delete(preSlot);
      preSlot = null;
      this.nextGeneration += 1;
      slot.readyTimer = setTimeout(() => this.startupTimedOut(slot), this.startupDeadlineMs);
      return slot;
    } catch (failure) {
      if (preSlot !== null) {
        preSlot.primaryFailure = failure;
        terminateOwnedOfficeChild(preSlot, preSlot.artifact.profileName, this.options.sandbox);
        const terminationFailures = preSlot.terminationFailures.splice(0);
        const primary = failure instanceof SourceFileParserUnavailable ? failure : new SourceFileParserUnavailable(failure);
        if (terminationFailures.length > 0) {
          throw new SourceFileParserUnavailable(new AggregateError([primary, ...terminationFailures], 'Office worker spawn rollback failed'));
        }
        throw primary;
      }
      const cleanupFailures: unknown[] = [];
      try {
        rmSync(stagingDir, WINDOWS_OFFICE_OWNED_PATH_REMOVE_OPTIONS);
      } catch (error) {
        cleanupFailures.push(error);
      }
      if (this.slots.size === 0) cleanupFailures.push(...this.artifactOwner.retireActiveSync());
      if (cleanupFailures.length > 0) {
        throw new SourceFileParserUnavailable(new AggregateError([failure, ...cleanupFailures], 'Office worker spawn rollback failed'));
      }
      throw failure instanceof SourceFileParserUnavailable ? failure : new SourceFileParserUnavailable(failure);
    }
  }

  private ownPreSlotChild(child: ChildProcess, stagingDir: string, artifact: WindowsOfficeOwnedArtifact): PreSlotChild {
    const owned: PreSlotChild = {
      child,
      settlement: observeExactChildSettlement(child, this.options.sandbox),
      stagingDir,
      artifact,
      primaryFailure: null,
      terminationRequested: false,
      killTimer: null,
      terminationFailures: [],
    };
    this.preSlots.add(owned);
    void owned.settlement.closed.then(() => {
      if (owned.killTimer !== null) clearTimeout(owned.killTimer);
      owned.killTimer = null;
    });
    return owned;
  }

  private retireSettledPreSlots(children: readonly PreSlotChild[]): unknown[] {
    const failures: unknown[] = [];
    for (const child of children) {
      if (!child.settlement.settled || !this.preSlots.has(child)) continue;
      try {
        rmSync(child.stagingDir, WINDOWS_OFFICE_OWNED_PATH_REMOVE_OPTIONS);
        this.preSlots.delete(child);
      } catch (error) {
        failures.push(error);
      }
    }
    return failures;
  }

  private async receive(slot: WorkerSlot, message: unknown): Promise<void> {
    const readyGeneration = exactReadyGeneration(message);
    if (slot.readyState === 'PENDING') {
      if (readyGeneration !== slot.generation) {
        this.fail(slot, new SourceFileParserUnavailable());
        return;
      }
      if (slot.readyTimer !== null) clearTimeout(slot.readyTimer);
      slot.readyTimer = null;
      slot.readyState = 'READY';
      slot.resolveReady();
      return;
    }
    if (readyGeneration !== null) {
      this.fail(slot, new SourceFileParserUnavailable());
      return;
    }
    const pending = slot.pending;
    if (pending === null || ipcBytes(message) > OFFICE_WORKER_IPC_MAX_BYTES) {
      this.fail(slot, new SourceFileParserUnavailable());
      return;
    }
    const parsed = OfficeWorkerResponseSchema.safeParse(message);
    if (!parsed.success || parsed.data.requestId !== pending.requestId || parsed.data.generation !== pending.generation) {
      this.fail(slot, new SourceFileParserUnavailable());
      return;
    }
    clearTimeout(pending.timer);
    slot.pending = null;
    if (parsed.data.outcome === 'INVALID') {
      this.completeValidResponse(slot);
      pending.reject(new SourceFileImportInvalid(parsed.data.detail));
      return;
    }
    if (parsed.data.outcome === 'UNSUPPORTED') {
      this.completeValidResponse(slot);
      pending.reject(new SourceFileImportUnsupported(parsed.data.errorCode));
      return;
    }
    try {
      const result = this.readBack(parsed.data, pending.paths);
      this.completeValidResponse(slot);
      pending.resolve(result);
    } catch (error) {
      const failure = error instanceof SourceFileParserUnavailable ? error : new SourceFileParserUnavailable(error);
      pending.reject(failure);
      this.fail(slot, failure);
    }
  }

  private readBack(result: Extract<OfficeWorkerResponse, { outcome: 'PARSED' }>, paths: StagedPaths): SourceParseResult {
    const canonical = Buffer.from(readUtf8RegularFileNoFollow(paths.outputPath, OFFICE_CANONICAL_MAX_BYTES).content, 'utf8');
    if (canonical.byteLength !== result.canonicalByteLength || createHash('sha256').update(canonical).digest('hex') !== result.canonicalSha256) {
      throw new SourceFileParserUnavailable();
    }
    const locatorBytes = Buffer.from(readUtf8RegularFileNoFollow(paths.locatorPath, OFFICE_LOCATOR_MAX_BYTES).content, 'utf8');
    if (createHash('sha256').update(locatorBytes).digest('hex') !== result.locatorSha256) throw new SourceFileParserUnavailable();
    const lines = locatorBytes.toString('utf8').split('\n');
    if (lines.length !== result.locatorCount || lines.length > OFFICE_LOCATOR_MAX_COUNT) throw new SourceFileParserUnavailable();
    const nativeLocators = lines.map((line) => {
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        throw new SourceFileParserUnavailable();
      }
      const locator = OfficeLocatorLineSchema.safeParse(raw);
      if (!locator.success) throw new SourceFileParserUnavailable();
      return locator.data;
    });
    return { canonicalBytes: canonical, warnings: result.warnings, nativeLocators };
  }

  private completeValidResponse(slot: WorkerSlot): void {
    slot.reserved = false;
    this.consecutiveUnexpectedExits = 0;
    this.replenishmentBlocked = false;
    this.restartNotBeforeMs = 0;
  }

  private cleanupPaths(paths: StagedPaths): Promise<void> {
    return Promise.all([
      rm(paths.inputPath, WINDOWS_OFFICE_OWNED_PATH_REMOVE_OPTIONS),
      rm(paths.outputPath, WINDOWS_OFFICE_OWNED_PATH_REMOVE_OPTIONS),
      rm(paths.locatorPath, WINDOWS_OFFICE_OWNED_PATH_REMOVE_OPTIONS),
    ]).then(() => undefined);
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

  private startupTimedOut(slot: WorkerSlot): void {
    if (slot.readyState !== 'PENDING') return;
    slot.readyTimer = null;
    const failure = new SourceFileParserUnavailable();
    slot.readyState = 'FAILED';
    slot.rejectReady(failure);
    this.fail(slot, failure);
  }

  private fail(slot: WorkerSlot, error: SourceFileParserUnavailable): void {
    slot.faulted = true;
    if (slot.readyState === 'PENDING') {
      if (slot.readyTimer !== null) clearTimeout(slot.readyTimer);
      slot.readyTimer = null;
      slot.readyState = 'FAILED';
      slot.rejectReady(error);
    }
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
    const unexpected = !slot.retiring || slot.faulted;
    if (slot.readyState === 'PENDING') {
      if (slot.readyTimer !== null) clearTimeout(slot.readyTimer);
      slot.readyTimer = null;
      slot.readyState = 'FAILED';
      slot.rejectReady(new SourceFileParserUnavailable());
    }
    const pending = slot.pending;
    if (pending !== null) {
      clearTimeout(pending.timer);
      pending.reject(new SourceFileParserUnavailable());
    }
    slot.pending = null;
    slot.reserved = false;
    this.slots.delete(slot);
    try {
      rmSync(slot.stagingDir, WINDOWS_OFFICE_OWNED_PATH_REMOVE_OPTIONS);
    } catch {
      // The workspace artifact remains outstanding and native retirement owns its final cleanup.
    }
    if (unexpected) {
      this.consecutiveUnexpectedExits += 1;
      if (this.consecutiveUnexpectedExits >= 2) {
        this.replenishmentBlocked = true;
        this.restartNotBeforeMs = this.deadlineNowMs() + WindowsOfficeParseWorkerPool.RESTART_BACKOFF_MS;
      }
    }
    this.replenish();
  }

  private activeSlotCount(): number {
    let count = 0;
    for (const slot of this.slots) if (!slot.retiring) count += 1;
    return count;
  }

  private replenish(): void {
    if (this.closing || this.replenishmentBlocked || this.preSlots.size > 0) return;
    while (this.activeSlotCount() < this.defaultSize) this.spawn();
  }

  private terminate(slot: WorkerSlot): void {
    terminateOwnedOfficeChild(slot, this.artifactOwner.active?.profileName ?? '', this.options.sandbox);
  }
}
