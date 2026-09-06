import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

import { requirePublishedNodeRuntime } from './node-toolchain-runtime.mjs';
import { prependExecutableDirectory } from './process-platform-contract.mjs';

const P2_GATE_COMMAND_TIMEOUT_MS = 15 * 60_000;
const P2_GATE_COMMAND_CLEANUP_TIMEOUT_MS = 30_000;
const P2_GATE_OWNER_OUTER_OVERHEAD_MS = 10_000;
const P2_GATE_OWNER_MAX_DEADLINE_MS = 2_147_483_647 - P2_GATE_COMMAND_CLEANUP_TIMEOUT_MS - P2_GATE_OWNER_OUTER_OVERHEAD_MS;
const WINDOWS_DLL_INITIALIZATION_FAILED = 0xc0000142;
const WINDOWS_PROCESS_STARTUP_RECOVERY_DELAY_MS = 2_000;
const WINDOWS_PROCESS_STARTUP_RECOVERY_WAIT = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));

function fail(code, message) {
  throw new Error(`${code}: ${message}`);
}

function requireLockedNativeHeaders(code) {
  const headersRoot = process.env.npm_config_nodedir;
  if (typeof headersRoot !== 'string' || !isAbsolute(headersRoot)) {
    fail(code, 'requires run-locked-pnpm with explicit verified Node runtime and headers archives');
  }
  const root = lstatSync(headersRoot, { bigint: true });
  const header = lstatSync(join(headersRoot, 'include', 'node', 'node.h'), { bigint: true });
  if (!root.isDirectory() || root.isSymbolicLink() || !header.isFile() || header.isSymbolicLink()) {
    fail(code, 'locked Node headers are incomplete');
  }
}

export function isWindowsProcessStartupFailure(result, platform = process.platform) {
  return platform === 'win32' && typeof result.status === 'number' && result.status >>> 0 === WINDOWS_DLL_INITIALIZATION_FAILED;
}

export function runWithWindowsProcessStartupRecovery(
  execute,
  platform = process.platform,
  recoveryDelayMilliseconds = WINDOWS_PROCESS_STARTUP_RECOVERY_DELAY_MS,
) {
  const result = execute();
  if (!isWindowsProcessStartupFailure(result, platform)) return result;
  process.stderr.write(`P2_WINDOWS_PROCESS_STARTUP_RECOVERY: child exited 0xC0000142; retrying once after ${recoveryDelayMilliseconds} ms\n`);
  Atomics.wait(WINDOWS_PROCESS_STARTUP_RECOVERY_WAIT, 0, 0, recoveryDelayMilliseconds);
  return execute();
}

export function createP2GateRuntime(input) {
  const { nodeExecutable, toolchainRoot } = requirePublishedNodeRuntime();
  if (input.requireNativeHeaders === true) requireLockedNativeHeaders(input.errorCode);
  const pnpmEntrypoint = join(toolchainRoot, 'pnpm', 'bin', 'pnpm.cjs');
  const environment = {
    ...process.env,
    PATH: prependExecutableDirectory(dirname(nodeExecutable), process.env.PATH ?? ''),
    npm_config_offline: 'true',
    npm_config_prefer_offline: 'true',
    npm_config_update_notifier: 'false',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    // Gate-spawned builds also drive node-gyp, whose gyp Python imports
    // live inside the verified published pnpm tree. Without this guard
    // Python drops __pycache__ bytecode into that tree and the next
    // toolchain inventory check fails (run-locked-pnpm carries the same
    // guard for its own children).
    PYTHONDONTWRITEBYTECODE: '1',
    PNPM_HOME: '',
    COREPACK_HOME: '',
    ...input.env,
  };
  const commonOptions = (options) => ({
    cwd: options.cwd ?? input.repositoryRoot,
    env: environment,
    stdio: options.stdio ?? 'inherit',
    windowsHide: true,
    ...(options.encoding === undefined ? {} : { encoding: options.encoding }),
    ...(options.maxBuffer === undefined ? {} : { maxBuffer: options.maxBuffer }),
  });
  const windowsOwned = (argumentsList, options) => {
    const deadlineMilliseconds = options.timeoutMs ?? P2_GATE_COMMAND_TIMEOUT_MS;
    if (!Number.isSafeInteger(deadlineMilliseconds) || deadlineMilliseconds < 1 || deadlineMilliseconds > P2_GATE_OWNER_MAX_DEADLINE_MS) {
      fail(input.errorCode, 'child process deadline is invalid');
    }
    const receiptRoot = mkdtempSync(join(tmpdir(), 'sapilume-p2-gate-command-'));
    const receiptPath = join(receiptRoot, 'process-receipt.json');
    try {
      const result = spawnSync(
        'pwsh',
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-File',
          join(input.repositoryRoot, 'scripts', 'p2-windows-gate-process-owner.ps1'),
          '-Executable',
          nodeExecutable,
          '-ArgumentsBase64',
          Buffer.from(JSON.stringify(argumentsList), 'utf8').toString('base64'),
          '-WorkingDirectory',
          options.cwd ?? input.repositoryRoot,
          '-DeadlineMilliseconds',
          String(deadlineMilliseconds),
          '-CleanupDeadlineMilliseconds',
          String(P2_GATE_COMMAND_CLEANUP_TIMEOUT_MS),
          '-ReceiptPath',
          receiptPath,
        ],
        {
          ...commonOptions(options),
          timeout: deadlineMilliseconds + P2_GATE_COMMAND_CLEANUP_TIMEOUT_MS + P2_GATE_OWNER_OUTER_OVERHEAD_MS,
        },
      );
      let receipt = null;
      let receiptReadFailure;
      try {
        receipt = existsSync(receiptPath) ? JSON.parse(readFileSync(receiptPath, 'utf8')) : null;
      } catch (error) {
        receiptReadFailure = error;
      }
      const validCleanup =
        receiptReadFailure === undefined &&
        receipt?.schema === 'P2_GATE_PROCESS_RECEIPT_V1' &&
        receipt.ownerKind === 'WINDOWS_JOB_OBJECT' &&
        receipt.deadlineMilliseconds === deadlineMilliseconds &&
        receipt.cleanupDeadlineMilliseconds === P2_GATE_COMMAND_CLEANUP_TIMEOUT_MS &&
        Number.isSafeInteger(receipt.directProcessId) &&
        receipt.directProcessId > 0 &&
        Number.isSafeInteger(receipt.directExitCode) &&
        receipt.directExitCode >= 0 &&
        Number.isSafeInteger(receipt.totalOwnedProcessCount) &&
        receipt.totalOwnedProcessCount >= 1 &&
        Number.isSafeInteger(receipt.activeBeforeCleanup) &&
        receipt.activeBeforeCleanup >= 0 &&
        receipt.cleanupStatus === 'PASS' &&
        receipt.activeAfterCleanup === 0 &&
        (receipt.timedOut === true
          ? result.status === 124 && receipt.directExitCode === 124 && receipt.workloadStatus === 'TIMED_OUT'
          : receipt.timedOut === false && result.status === (receipt.directExitCode | 0) && receipt.workloadStatus === (result.status === 0 ? 'PASS' : 'FAIL'));
      if (receipt !== null) {
        const line = `P2_GATE_PROCESS_RECEIPT ${JSON.stringify(receipt)}\n`;
        if ((options.stdio ?? 'inherit') === 'inherit') {
          (result.status === 0 ? process.stdout : process.stderr).write(line);
        }
      }
      const receiptError = validCleanup
        ? undefined
        : new Error(
            `${input.errorCode}: Windows Job Object cleanup receipt is missing or invalid${
              receiptReadFailure === undefined ? '' : `: ${receiptReadFailure.message}`
            }`,
          );
      return { ...result, error: result.error ?? receiptError, gateReceipt: receipt };
    } finally {
      rmSync(receiptRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  };
  const run = (argumentsList, options = {}) =>
    runWithWindowsProcessStartupRecovery(() =>
      process.platform === 'win32'
        ? windowsOwned(argumentsList, options)
        : spawnSync(nodeExecutable, argumentsList, {
            ...commonOptions(options),
            timeout: options.timeoutMs ?? P2_GATE_COMMAND_TIMEOUT_MS,
          }),
    );
  const checked = (...argumentsList) => {
    const result = run(argumentsList);
    if (result.error !== undefined) fail(input.errorCode, result.error.message);
    if (isWindowsProcessStartupFailure(result)) {
      fail(input.errorCode, 'child process failed to initialize with Windows status 0xC0000142 after one bounded recovery attempt');
    }
    return result.status === 0;
  };
  return Object.freeze({
    checked,
    nodeExecutable,
    nodeResult: (argumentsList, options) => run(argumentsList, options),
    pnpm: (...argumentsList) => checked(pnpmEntrypoint, ...argumentsList),
    pnpmResult: (argumentsList, options) => run([pnpmEntrypoint, ...argumentsList], options),
  });
}
