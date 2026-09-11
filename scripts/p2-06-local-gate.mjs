import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { createP2GateRuntime } from './p2-gate-runtime.mjs';
import { P2_WINDOWS_PERFORMANCE_LEAF_PLAN, runSerialGatePlan } from './p2-performance-command-plan.mjs';
import { requireBlueprintRootArgument } from './p2-standing-blueprint-root.mjs';

const ROOT = resolve(import.meta.dirname, '..');
const P1_GLOBAL_INVARIANTS_DEADLINE_MS = 4 * 15 * 60_000;
const blueprintRoot = requireBlueprintRootArgument(process.argv.slice(2));
const TOTAL_GATE_COMMANDS = Object.freeze([
  ['install', '--offline', '--frozen-lockfile'],
  ['check:source-quality'],
  ['build'],
  ['typecheck'],
  ['test'],
  ['test:coverage'],
  ['test:e2e'],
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

function runWindowsPerformancePlan(runtime) {
  const receipt = runSerialGatePlan(P2_WINDOWS_PERFORMANCE_LEAF_PLAN, (leaf, deadlineMilliseconds) => {
    const result = runtime.pnpmResult([leaf.script], { timeoutMs: deadlineMilliseconds });
    return {
      passed: result.error === undefined && result.status === 0,
      timedOut: result.gateReceipt?.timedOut === true || result.error?.code === 'ETIMEDOUT',
      status: result.status,
      detail: result.error?.message ?? null,
    };
  });
  const line = `P2_WINDOWS_PERFORMANCE_PLAN_RECEIPT ${JSON.stringify(receipt)}\n`;
  (receipt.status === 'PASS' ? process.stdout : process.stderr).write(line);
  return receipt.status === 'PASS';
}

function runTotalGateCommand(runtime, command) {
  if (process.platform === 'win32' && command[0] === 'test:performance') return runWindowsPerformancePlan(runtime);
  if (process.platform === 'win32' && command[0] === 'check:p1-global-invariants') {
    const result = runtime.pnpmResult(command, { timeoutMs: P1_GLOBAL_INVARIANTS_DEADLINE_MS });
    if (result.error !== undefined) throw result.error;
    return result.status === 0;
  }
  return runtime.pnpm(...command);
}

try {
  const receiptRoot = mkdtempSync(join(tmpdir(), 'sapilume-p2-06-build-'));
  const runtime = createP2GateRuntime({
    repositoryRoot: ROOT,
    requireNativeHeaders: true,
    errorCode: 'P2_06_LOCAL_GATE_FAILED',
    env: { SAPILUME_BUILD_RECEIPT_PATH: join(receiptRoot, 'receipt.json') },
  });
  try {
    if (
      !runtime.checked(join(ROOT, 'scripts', 'check-node-runtime-version.mjs')) ||
      !TOTAL_GATE_COMMANDS.every((command) => runTotalGateCommand(runtime, command))
    )
      process.exitCode = 1;
  } finally {
    rmSync(receiptRoot, { recursive: true });
  }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
