import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { localAggregateCommandTimeoutMs, runCompleteGatePlan } from './p2-complete-gate-plan.mjs';
import { createP2GateRuntime, isWindowsProcessStartupFailure } from './p2-gate-runtime.mjs';
import { P2_WINDOWS_PERFORMANCE_LEAF_PLAN, runSerialGatePlan } from './p2-performance-command-plan.mjs';
import { requireBlueprintRootArgument } from './p2-standing-blueprint-root.mjs';

const ROOT = resolve(import.meta.dirname, '..');
// Aggregate watchdog: adverse behavior, all mutation baselines and rebuilds,
// seven P6 gates, then static checks and cleanup.
// Each child retains its own deadline; this is not a product latency budget.
const P1_GLOBAL_INVARIANTS_DEADLINE_MS = (35 + 360 + 7 * 15 + 15) * 60_000;
const blueprintRoot = requireBlueprintRootArgument(process.argv.slice(2));
const TOTAL_GATE_COMMANDS = Object.freeze([
  ['install', '--offline', '--frozen-lockfile'],
  ['check:source-quality'],
  ['build'],
  ['typecheck'],
  ['test'],
  ['test:e2e'],
  ['test:coverage'],
  ['test:performance'],
  ['test:p2-portable'],
  ['test:p2-lifecycle'],
  ['test:p2-restore'],
  ['test:p2-package'],
  ['test:p2-diagnostics'],
  ['check:p2-standing', '--blueprint-root', blueprintRoot],
  ['check:p1-global-invariants'],
  ['check:p2-platform-reliability'],
]);

function processOutcome(result, { blockOnFailure = false } = {}) {
  const startupFailure = isWindowsProcessStartupFailure(result);
  const passed = result.error === undefined && !startupFailure && result.status === 0;
  const detail = result.error?.message ?? (startupFailure ? 'child process failed to initialize with Windows status 0xC0000142' : null);
  return {
    passed,
    continuable: result.error === undefined && !startupFailure && (!blockOnFailure || passed),
    timedOut: result.gateReceipt?.timedOut === true || result.error?.code === 'ETIMEDOUT',
    status: result.status,
    detail,
  };
}

function runWindowsPerformancePlan(runtime) {
  const receipt = runSerialGatePlan(P2_WINDOWS_PERFORMANCE_LEAF_PLAN, (leaf, deadlineMilliseconds) => {
    const result = runtime.pnpmResult([leaf.script], { timeoutMs: deadlineMilliseconds });
    return {
      passed: result.error === undefined && result.status === 0,
      continuable: result.error === undefined && !isWindowsProcessStartupFailure(result),
      timedOut: result.gateReceipt?.timedOut === true || result.error?.code === 'ETIMEDOUT',
      status: result.status,
      detail: result.error?.message ?? null,
    };
  });
  const line = `P2_WINDOWS_PERFORMANCE_PLAN_RECEIPT ${JSON.stringify(receipt)}\n`;
  (receipt.status === 'PASS' ? process.stdout : process.stderr).write(line);
  return {
    passed: receipt.status === 'PASS',
    continuable: receipt.blocker === null,
    timedOut: receipt.failures.some(({ timedOut }) => timedOut === true),
    status: receipt.status === 'PASS' ? 0 : 1,
    detail: receipt.failure === null ? null : JSON.stringify(receipt.failure),
  };
}

function runTotalGateCommand(runtime, command) {
  if (command[0] === 'test:performance') return runWindowsPerformancePlan(runtime);
  if (command[0] === 'check:p1-global-invariants') {
    const result = runtime.pnpmResult(command, { timeoutMs: P1_GLOBAL_INVARIANTS_DEADLINE_MS });
    return processOutcome(result);
  }
  const timeoutMs = localAggregateCommandTimeoutMs(command);
  return processOutcome(runtime.pnpmResult(command, { timeoutMs }));
}

try {
  const receiptRoot = mkdtempSync(join(tmpdir(), 'sapilume-p2-06-build-'));
  let gateFailed = false;
  let gateFailure;
  try {
    const runtime = createP2GateRuntime({
      repositoryRoot: ROOT,
      requireNativeHeaders: true,
      errorCode: 'P2_06_LOCAL_GATE_FAILED',
      env: { SAPILUME_BUILD_RECEIPT_PATH: join(receiptRoot, 'receipt.json') },
    });
    const plan = Object.freeze([
      Object.freeze({
        label: 'stage-00:toolchain-preflight',
        command: Object.freeze([join(ROOT, 'scripts', 'check-node-runtime-version.mjs')]),
        preflight: true,
      }),
      ...TOTAL_GATE_COMMANDS.map((command, index) =>
        Object.freeze({ label: `stage-${String(index + 1).padStart(2, '0')}:${command[0]}`, command: Object.freeze([...command]), preflight: false }),
      ),
    ]);
    const receipt = runCompleteGatePlan(plan, (entry) =>
      entry.preflight ? processOutcome(runtime.nodeResult(entry.command), { blockOnFailure: true }) : runTotalGateCommand(runtime, entry.command),
    );
    const line = `P2_LOCAL_GATE_PLAN_RECEIPT ${JSON.stringify(receipt)}\n`;
    (receipt.status === 'PASS' ? process.stdout : process.stderr).write(line);
    if (receipt.status !== 'PASS') process.exitCode = 1;
  } catch (error) {
    gateFailed = true;
    gateFailure = error;
    throw error;
  } finally {
    try {
      rmSync(receiptRoot, { recursive: true });
    } catch (cleanupError) {
      if (gateFailed) {
        const primaryMessage = gateFailure instanceof Error ? gateFailure.message : String(gateFailure);
        const cleanupMessage = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
        throw new AggregateError([gateFailure, cleanupError], `${primaryMessage}; build receipt cleanup failed: ${cleanupMessage}`);
      }
      throw cleanupError;
    }
  }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
