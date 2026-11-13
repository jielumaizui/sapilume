import { createHash, randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { runBoundedChildProcess } from '../../composition/bounded-child-process.js';
import { capabilityRuntimeContractFiles, capabilityRuntimeEntrypoint } from '../../composition/paths.js';
import type { PureJsonExecutionInput, PureJsonExecutionResult } from '../../modules/action/pure-computation.js';
import { canonicalJson } from '../../support/canonical-json.js';
import {
  type PureJsonFailure,
  pureJsonCallLimits,
  pureJsonLimits,
  type QuickJsRequest,
  quickJsInputDigest,
  quickJsChildV8Flags,
  quickJsRequestSchema,
  quickJsResponseSchema,
  validPureJsonInput,
  validPureJsonOutput,
} from './quickjs-contract.js';
import { capabilityRuntimeFencePath } from './quickjs-fence.js';

export const capabilityRuntimePlatformSupported =
  (process.platform === 'darwin' && process.arch === 'arm64') || (process.platform === 'win32' && process.arch === 'x64');

/** The fixed platform reader consumes only the supervised child's PID. */
export async function readCapabilityChildRss(pid: number, signal: AbortSignal): Promise<number | null> {
  if (signal.aborted) return null;
  if (process.platform === 'win32') return secureNativeFiles.windowsProcessWorkingSet(pid);
  if (process.platform !== 'darwin' || !Number.isSafeInteger(pid) || pid < 1) return null;
  const result = await runBoundedChildProcess({
    command: '/bin/ps',
    arguments: ['-o', 'rss=', '-p', String(pid)],
    cwd: '/',
    environment: { LC_ALL: 'C' },
    stdin: null,
    deadlineMs: 200,
    stdoutLimitBytes: 128,
    stderrLimitBytes: 128,
    terminationConfirmationMs: 200,
    signal,
  });
  if (result.status !== 'COMPLETED' || result.exitCode !== 0 || result.signal !== null) return null;
  const text = result.stdout.toString('utf8').trim();
  if (!/^\d+$/u.test(text)) return null;
  const bytes = Number(text) * 1024;
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : null;
}

// Compact executable bundles still share this budget with the runtime assets.
// Keep that combined allocation bounded; larger sets retain the streaming path.
const fingerprintCacheLimitBytes = 12 * 1024 * 1024;
let fingerprintCache: {
  limits: string;
  files: readonly { path: string; bytes: Buffer }[];
  digest: string;
} | null = null;
const fingerprintComparison = Buffer.allocUnsafe(64 * 1024);

/** Read every byte, including EOF; file metadata never proves content identity. */
function fingerprintFileUnchanged(path: string, expected: Buffer): boolean {
  const descriptor = openSync(path, 'r');
  try {
    for (let offset = 0; offset <= expected.length; ) {
      const length = readSync(descriptor, fingerprintComparison, 0, Math.min(fingerprintComparison.length, expected.length - offset + 1), offset);
      if (length === 0) return offset === expected.length;
      if (offset + length > expected.length || fingerprintComparison.compare(expected, offset, offset + length, 0, length) !== 0) return false;
      offset += length;
    }
    return false;
  } finally {
    closeSync(descriptor);
  }
}

export function capabilityRuntimeFingerprint(): string {
  const limits = canonicalJson(pureJsonLimits);
  const paths = [fileURLToPath(import.meta.url), ...capabilityRuntimeContractFiles];
  if (
    fingerprintCache !== null &&
    fingerprintCache.limits === limits &&
    fingerprintCache.files.length === paths.length &&
    fingerprintCache.files.every((file, index) => file.path === paths[index] && fingerprintFileUnchanged(file.path, file.bytes))
  )
    return fingerprintCache.digest;
  // Size selects allocation strategy only; the digest still consumes every byte through EOF.
  if (paths.reduce((total, path) => total + statSync(path).size, 0) > fingerprintCacheLimitBytes) {
    fingerprintCache = null;
    const hash = createHash('sha256').update(limits);
    for (const path of paths) {
      const descriptor = openSync(path, 'r');
      try {
        for (let offset = 0; ; ) {
          const length = readSync(descriptor, fingerprintComparison, 0, fingerprintComparison.length, offset);
          if (length === 0) break;
          hash.update(fingerprintComparison.subarray(0, length));
          offset += length;
        }
      } finally {
        closeSync(descriptor);
      }
    }
    return hash.digest('hex');
  }
  const files = paths.map((path) => ({ path, bytes: readFileSync(path) }));
  const hash = createHash('sha256').update(limits);
  for (const file of files) hash.update(file.bytes);
  const digest = hash.digest('hex');
  // Larger valid runtime artifacts still use the identical digest algorithm.
  fingerprintCache = files.reduce((total, file) => total + file.bytes.length, 0) <= fingerprintCacheLimitBytes ? { limits, files, digest } : null;
  return digest;
}

export class QuickJsCapabilityRuntime {
  private readonly fencePath: string;

  constructor(ownerDirectory: string) {
    mkdirSync(ownerDirectory, { recursive: true, mode: 0o700 });
    const canonical = realpathSync.native(ownerDirectory);
    secureNativeFiles.assertDirectory(canonical);
    this.fencePath = capabilityRuntimeFencePath(canonical);
  }

  fingerprint(): string {
    return capabilityRuntimeFingerprint();
  }

  private active: { executionId: string; controller: AbortController; completion: Promise<PureJsonExecutionResult> } | null = null;
  private closed = false;
  private terminationUnconfirmed = false;

  async execute(input: PureJsonExecutionInput): Promise<PureJsonExecutionResult> {
    if (this.closed || input.signal?.aborted) return { status: 'FAILED', code: 'CANCELLED', elapsedMs: 0 };
    if (!capabilityRuntimePlatformSupported) return { status: 'FAILED', code: 'PLATFORM_UNAVAILABLE', elapsedMs: 0 };
    if (this.active !== null) return { status: 'FAILED', code: 'RUNTIME_BUSY', elapsedMs: 0 };
    if (!validPureJsonInput(input.inputJson, input.purpose)) return { status: 'FAILED', code: 'INVALID_INPUT', elapsedMs: 0 };
    if (Buffer.byteLength(input.sourceUtf8) > pureJsonCallLimits(input.purpose).codeBytes) return { status: 'FAILED', code: 'INVALID_PROGRAM', elapsedMs: 0 };
    // The same descriptor reaches the child atomically with spawn, before any JS/IPC.
    // An orphan bootstrap child therefore excludes a second launch after Core restarts.
    const fence = secureNativeFiles.acquireProcessFence(this.fencePath);
    if (fence === null) return { status: 'FAILED', code: 'RUNTIME_BUSY', elapsedMs: 0 };
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    input.signal?.addEventListener('abort', abort, { once: true });
    if (input.signal?.aborted) controller.abort();
    const completion = this.executeChild(input, controller.signal, fence);
    this.active = { executionId: input.executionId, controller, completion };
    try {
      return await completion;
    } finally {
      this.active = null;
      input.signal?.removeEventListener('abort', abort);
    }
  }

  cancel(executionId: string): void {
    if (this.active?.executionId === executionId) this.active.controller.abort();
  }

  withIdleChildFence(operation: () => void): boolean {
    if (this.active !== null || this.closed) return false;
    const fence = secureNativeFiles.acquireProcessFence(this.fencePath);
    if (fence === null) return false;
    try {
      operation();
      return true;
    } finally {
      closeSync(fence);
    }
  }

  async quiesce(): Promise<void> {
    this.closed = true;
    const active = this.active;
    active?.controller.abort();
    await active?.completion;
    if (this.terminationUnconfirmed) throw new Error('CAPABILITY_CHILD_TERMINATION_UNCONFIRMED');
    const fence = secureNativeFiles.acquireProcessFence(this.fencePath);
    if (fence === null) throw new Error('CAPABILITY_CHILD_TERMINATION_UNCONFIRMED');
    closeSync(fence);
  }

  private async executeChild(input: PureJsonExecutionInput, signal: AbortSignal, fence: number): Promise<PureJsonExecutionResult> {
    let releaseAtSettlement: Promise<void> | undefined;
    try {
      return await this.executeFencedChild(input, signal, fence, (settlement) => {
        releaseAtSettlement = settlement;
      });
    } finally {
      if (releaseAtSettlement === undefined) closeSync(fence);
      else void releaseAtSettlement.then(() => closeSync(fence));
    }
  }

  private async executeFencedChild(
    input: PureJsonExecutionInput,
    signal: AbortSignal,
    fence: number,
    retain: (settlement: Promise<void>) => void,
  ): Promise<PureJsonExecutionResult> {
    const started = performance.now();
    const request: QuickJsRequest = {
      version: 'CAPABILITY_IPC_V2',
      purpose: input.purpose,
      executionId: input.executionId,
      nonce: randomBytes(32).toString('hex'),
      inputDigest: quickJsInputDigest(input.purpose, input.inputJson),
      payload: { kind: 'EXECUTE', sourceUtf8: input.sourceUtf8, inputJson: input.inputJson, referenceTime: input.referenceTime, seed: input.seed },
    };
    if (!quickJsRequestSchema.safeParse(request).success) return { status: 'FAILED', code: 'INVALID_INPUT', elapsedMs: 0 };
    const result = await runBoundedChildProcess({
      // V8's default host stack can overflow before QuickJS's 512KiB guest guard.
      command: process.execPath,
      arguments: [...quickJsChildV8Flags, `--snapshot-blob=${capabilityRuntimeEntrypoint}`, capabilityRuntimeEntrypoint],
      cwd: dirname(capabilityRuntimeEntrypoint),
      environment: { TZ: 'UTC' },
      stdin: null,
      deadlineMs: Math.min(
        pureJsonLimits.childDeadlineMs,
        input.deadlineMs === undefined ? pureJsonLimits.childDeadlineMs : Math.max(1, input.deadlineMs - Date.now()),
      ),
      stdoutLimitBytes: pureJsonLimits.diagnosticBytes,
      stderrLimitBytes: pureJsonLimits.diagnosticBytes,
      terminationConfirmationMs: 500,
      signal,
      inheritedDescriptor: fence,
      transport: {
        kind: 'NODE_IPC',
        request,
        cumulativeLimitBytes: pureJsonCallLimits(input.purpose).ipcBytes,
        acceptResponse: (message) => {
          const parsed = quickJsResponseSchema.safeParse(message);
          return (
            parsed.success &&
            parsed.data.purpose === request.purpose &&
            parsed.data.executionId === request.executionId &&
            parsed.data.nonce === request.nonce &&
            parsed.data.inputDigest === request.inputDigest
          );
        },
      },
      resourceObserver: {
        sampleIntervalMs: 100,
        probeDeadlineMs: 200,
        rssLimitBytes: pureJsonLimits.rssBytes,
        maxConsecutiveFailures: 2,
        probe: readCapabilityChildRss,
      },
    });
    const elapsedMs = performance.now() - started;
    if (result.status !== 'COMPLETED') {
      if (result.status === 'TERMINATION_UNCONFIRMED') {
        retain(result.settlement);
        this.closed = true;
        this.terminationUnconfirmed = true;
      }
      const code: PureJsonFailure =
        result.status === 'ABORTED'
          ? 'CANCELLED'
          : result.status === 'TIMEOUT_TERMINATED'
            ? 'DEADLINE'
            : result.status === 'IPC_FAILED' ||
                result.status === 'RESOURCE_LIMIT' ||
                result.status === 'RESOURCE_OBSERVATION_FAILED' ||
                result.status === 'TERMINATION_UNCONFIRMED'
              ? result.status
              : 'CHILD_FAILED';
      return { status: 'FAILED', code, elapsedMs, ...('resources' in result ? { resources: result.resources } : {}) };
    }
    if (result.exitCode !== 0 || result.signal !== null || result.resources === undefined) return { status: 'FAILED', code: 'CHILD_FAILED', elapsedMs };
    const response = quickJsResponseSchema.parse(result.ipcResponse);
    if (response.payload.kind === 'ERROR') return { status: 'FAILED', code: response.payload.code, elapsedMs, resources: result.resources };
    if (!validPureJsonOutput(response.payload.outputJson, input.purpose))
      return { status: 'FAILED', code: 'INVALID_OUTPUT', elapsedMs, resources: result.resources };
    return { status: 'COMPLETED', outputJson: response.payload.outputJson, elapsedMs, resources: result.resources };
  }
}
