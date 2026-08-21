import {
  DIAGNOSTIC_REGISTRY_VERSION,
  type DiagnosticCheckReceipt,
  type DiagnosticCost,
  type DiagnosticMode,
  type DiagnosticRunReceipt,
} from './diagnostic-check.js';
import type { DiagnosticRegistry } from './diagnostic-registry.js';
import { dirname } from 'node:path';
import { runBoundedChildProcess } from '../composition/bounded-child-process.js';
import { canonicalJsonScj1, parseCanonicalJsonScj1 } from './canonical-json.js';
import {
  DiagnosticSqliteCheckRequestSchema,
  DiagnosticSqliteCheckResponseSchema,
  type DiagnosticSqliteCheckRequest,
  type DiagnosticSqliteCheckResponse,
} from './diagnostic-sqlite-child.js';

function aggregateStatus(checks: readonly DiagnosticCheckReceipt[]): DiagnosticRunReceipt['status'] {
  if (checks.some((check) => check.status === 'FAIL')) return 'FAIL';
  if (checks.some((check) => check.status === 'WARN' || check.status === 'SKIPPED')) return 'WARN';
  return 'PASS';
}

function errorReceipt(check: DiagnosticRegistry<unknown>['checks'][number], reasonCode: string, started: number): DiagnosticCheckReceipt {
  return Object.freeze({
    checkId: check.checkId,
    area: check.area,
    status: 'FAIL',
    reasonCode,
    recoveryAction: 'CONTACT_SUPPORT',
    durationMs: Math.max(0, Math.ceil(performance.now() - started)),
    facts: Object.freeze({}),
  });
}

function completedReceipt(input: {
  readonly mode: DiagnosticMode;
  readonly cost: DiagnosticCost;
  readonly startedAtMs: number;
  readonly completedAtMs: number;
  readonly checks: readonly DiagnosticCheckReceipt[];
}): DiagnosticRunReceipt {
  return Object.freeze({
    schema: 'DIAGNOSTIC_RUN_RECEIPT_V1',
    registryVersion: DIAGNOSTIC_REGISTRY_VERSION,
    mode: input.mode,
    cost: input.cost,
    status: aggregateStatus(input.checks),
    startedAtMs: input.startedAtMs,
    completedAtMs: input.completedAtMs,
    checks: Object.freeze([...input.checks]),
  });
}

async function runAbortable<Context>(check: DiagnosticRegistry<Context>['checks'][number], context: Context, controller: AbortController): Promise<unknown> {
  let rejectDeadline: ((reason: Error) => void) | null = null;
  const deadline = new Promise<never>((_resolve, reject) => {
    rejectDeadline = reject;
  });
  const timer = setTimeout(() => {
    controller.abort();
    rejectDeadline?.(new Error('CHECK_TIMEOUT'));
  }, check.budget.deadlineMs);
  try {
    return await Promise.race([Promise.resolve(check.run(context, controller.signal)), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** Cheap session summaries use the same registry without making bootstrap asynchronous. */
export function runDiagnosticChecksSync<Context>(input: {
  readonly registry: DiagnosticRegistry<Context>;
  readonly context: Context;
  readonly mode: DiagnosticMode;
  readonly cost: DiagnosticCost;
  readonly nowMs?: () => number;
}): DiagnosticRunReceipt {
  const nowMs = input.nowMs ?? Date.now;
  const startedAtMs = nowMs();
  const receipts: DiagnosticCheckReceipt[] = [];
  for (const check of input.registry.select(input.mode, input.cost)) {
    const started = performance.now();
    if (check.executionKind !== 'SYNC_BOUNDED') {
      throw new Error('DIAGNOSTIC_SYNC_RUNNER_ASYNC_CHECK');
    }
    const value = check.run(input.context, new AbortController().signal);
    if (value instanceof Promise) throw new Error('DIAGNOSTIC_SYNC_CHECK_RETURNED_PROMISE');
    const parsed = input.registry.validateResult(check, value) as unknown as {
      status: DiagnosticCheckReceipt['status'];
      reasonCode: string;
      recoveryAction: DiagnosticCheckReceipt['recoveryAction'];
      facts: Record<string, unknown>;
    };
    receipts.push(
      Object.freeze({
        checkId: check.checkId,
        area: check.area,
        status: parsed.status,
        reasonCode: parsed.reasonCode,
        recoveryAction: parsed.recoveryAction,
        durationMs: Math.max(0, Math.ceil(performance.now() - started)),
        facts: Object.freeze(parsed.facts),
      }),
    );
  }
  return completedReceipt({
    mode: input.mode,
    cost: input.cost,
    startedAtMs,
    completedAtMs: Math.max(startedAtMs, nowMs()),
    checks: receipts,
  });
}

/** Runs a frozen registry sequentially so one bounded check cannot amplify resource use. */
export async function runDiagnosticChecks<Context>(input: {
  readonly registry: DiagnosticRegistry<Context>;
  readonly context: Context;
  readonly mode: DiagnosticMode;
  readonly cost: DiagnosticCost;
  readonly nowMs?: () => number;
}): Promise<DiagnosticRunReceipt> {
  const nowMs = input.nowMs ?? Date.now;
  const startedAtMs = nowMs();
  const receipts: DiagnosticCheckReceipt[] = [];
  for (const check of input.registry.select(input.mode, input.cost)) {
    const started = performance.now();
    const controller = new AbortController();
    try {
      const value =
        check.executionKind === 'ASYNC_ABORTABLE' ? await runAbortable(check, input.context, controller) : await check.run(input.context, controller.signal);
      const parsed = input.registry.validateResult(check, value) as unknown as {
        status: DiagnosticCheckReceipt['status'];
        reasonCode: string;
        recoveryAction: DiagnosticCheckReceipt['recoveryAction'];
        facts: Record<string, unknown>;
      };
      receipts.push(
        Object.freeze({
          checkId: check.checkId,
          area: check.area,
          status: parsed.status,
          reasonCode: parsed.reasonCode,
          recoveryAction: parsed.recoveryAction,
          durationMs: Math.max(0, Math.ceil(performance.now() - started)),
          facts: Object.freeze(parsed.facts),
        }),
      );
    } catch (error) {
      receipts.push(
        errorReceipt(
          check as DiagnosticRegistry<unknown>['checks'][number],
          controller.signal.aborted
            ? 'CHECK_TIMEOUT'
            : error instanceof Error && /^[A-Z0-9_]{1,128}$/u.test(error.message)
              ? error.message
              : 'CHECK_EXECUTION_FAILED',
          started,
        ),
      );
    }
  }
  const completedAtMs = Math.max(startedAtMs, nowMs());
  return completedReceipt({ mode: input.mode, cost: input.cost, startedAtMs, completedAtMs, checks: receipts });
}

export class DiagnosticChildFailed extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'DiagnosticChildFailed';
  }
}

/** Typed G consumer of F's sole process deadline/stream/termination owner. */
export async function runDiagnosticSqliteChild(input: {
  readonly request: DiagnosticSqliteCheckRequest;
  readonly nodePath: string;
  readonly childEntrypoint: string;
  readonly executableRoot: string;
  readonly isolatedTempRoot: string;
  readonly deadlineMs: number;
}): Promise<DiagnosticSqliteCheckResponse> {
  const request = DiagnosticSqliteCheckRequestSchema.parse(input.request);
  const stdin = Buffer.from(
    canonicalJsonScj1(request, (detail) => new DiagnosticChildFailed(detail)),
    'utf8',
  );
  if (stdin.length > 64 * 1024) throw new DiagnosticChildFailed('DIAGNOSTIC_CHILD_REQUEST_OVERSIZE');
  const result = await runBoundedChildProcess({
    command: input.nodePath,
    arguments: [
      '--permission',
      '--allow-addons',
      '--disable-warning=ExperimentalWarning',
      '--disable-warning=SecurityWarning',
      `--allow-fs-read=${input.executableRoot}`,
      `--allow-fs-read=${request.dataRoot}`,
      `--allow-fs-read=${input.isolatedTempRoot}`,
      `--allow-fs-write=${input.isolatedTempRoot}`,
      input.childEntrypoint,
    ],
    cwd: input.executableRoot,
    environment: {
      HOME: input.isolatedTempRoot,
      USERPROFILE: input.isolatedTempRoot,
      TMP: input.isolatedTempRoot,
      TEMP: input.isolatedTempRoot,
      PATH: dirname(input.nodePath),
      LANG: 'C',
      LC_ALL: 'C',
      TZ: 'UTC',
      NODE_PATH: '',
      NODE_OPTIONS: '',
    },
    stdin,
    deadlineMs: input.deadlineMs,
    stdoutLimitBytes: 256 * 1024,
    stderrLimitBytes: 64 * 1024,
    terminationConfirmationMs: 2_000,
  });
  if (result.status !== 'COMPLETED') throw new DiagnosticChildFailed(result.status);
  if (result.exitCode !== 0 || result.signal !== null || result.stderr.length !== 0) {
    const code = result.stderr.toString('utf8').trim().split(/\r?\n/u).at(-1) ?? '';
    throw new DiagnosticChildFailed(/^[A-Z0-9_]{1,128}$/u.test(code) ? code : 'DIAGNOSTIC_CHILD_PROCESS_FAILED');
  }
  const parsed = DiagnosticSqliteCheckResponseSchema.parse(
    parseCanonicalJsonScj1(result.stdout, (detail) => new DiagnosticChildFailed(detail), { maximumBytes: 256 * 1024 }),
  );
  if (parsed.challenge !== request.challenge || parsed.checkId !== request.checkId) {
    throw new DiagnosticChildFailed('DIAGNOSTIC_CHILD_RESPONSE_BINDING_MISMATCH');
  }
  return parsed;
}
