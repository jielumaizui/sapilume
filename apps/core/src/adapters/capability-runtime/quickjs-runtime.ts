import { createHash, randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { canonicalJson } from '../../support/canonical-json.js';
import { runBoundedChildProcess } from '../../composition/bounded-child-process.js';
import type { PureJsonExecutionInput, PureJsonExecutionResult } from '../../modules/action/pure-computation.js';
import { capabilityRuntimeEntrypoint } from '../../composition/paths.js';
import { pureJsonLimits, quickJsResponseSchema, validPureJsonInput, type PureJsonFailure, type QuickJsRequest } from './quickjs-contract.js';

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

export function capabilityRuntimeFingerprint(): string {
  const hash = createHash('sha256').update(canonicalJson(pureJsonLimits));
  for (const path of [fileURLToPath(import.meta.url), capabilityRuntimeEntrypoint, join(dirname(capabilityRuntimeEntrypoint), 'quickjs.wasm')])
    hash.update(readFileSync(path));
  return hash.digest('hex');
}

export class QuickJsCapabilityRuntime {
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
    if (!validPureJsonInput(input.inputJson)) return { status: 'FAILED', code: 'INVALID_INPUT', elapsedMs: 0 };
    if (Buffer.byteLength(input.sourceUtf8) > pureJsonLimits.codeBytes) return { status: 'FAILED', code: 'INVALID_PROGRAM', elapsedMs: 0 };
    const controller = new AbortController();
    const abort = (): void => controller.abort();
    input.signal?.addEventListener('abort', abort, { once: true });
    if (input.signal?.aborted) controller.abort();
    const completion = this.executeChild(input, controller.signal);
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

  async quiesce(): Promise<void> {
    this.closed = true;
    const active = this.active;
    active?.controller.abort();
    await active?.completion;
    if (this.terminationUnconfirmed) throw new Error('CAPABILITY_CHILD_TERMINATION_UNCONFIRMED');
  }

  private async executeChild(input: PureJsonExecutionInput, signal: AbortSignal): Promise<PureJsonExecutionResult> {
    const started = performance.now();
    const request: QuickJsRequest = {
      version: 'CAPABILITY_IPC_V1',
      executionId: input.executionId,
      nonce: randomBytes(32).toString('hex'),
      inputDigest: createHash('sha256').update(input.inputJson).digest('hex'),
      payload: { kind: 'EXECUTE', sourceUtf8: input.sourceUtf8, inputJson: input.inputJson, referenceTime: input.referenceTime, seed: input.seed },
    };
    const result = await runBoundedChildProcess({
      // V8's default host stack can overflow before QuickJS's 512KiB guest guard.
      command: process.execPath,
      arguments: ['--stack-size=4096', '--max-old-space-size=128', capabilityRuntimeEntrypoint],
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
      transport: {
        kind: 'NODE_IPC',
        request,
        cumulativeLimitBytes: pureJsonLimits.ipcBytes,
        acceptResponse: (message) => {
          const parsed = quickJsResponseSchema.safeParse(message);
          return (
            parsed.success &&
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
    if (!validPureJsonInput(response.payload.outputJson)) return { status: 'FAILED', code: 'INVALID_OUTPUT', elapsedMs, resources: result.resources };
    return { status: 'COMPLETED', outputJson: response.payload.outputJson, elapsedMs, resources: result.resources };
  }
}
