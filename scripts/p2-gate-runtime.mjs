import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

import { isSupportedNodeVersion } from '../apps/core/src/composition/node-runtime-policy.ts';
import { packageManagerCommand } from './package-manager-command.mjs';
import { requirePublishedNodeRuntime } from './node-toolchain-runtime.mjs';
import { prependExecutableDirectory } from './process-platform-contract.mjs';

const P2_GATE_COMMAND_TIMEOUT_MS = 15 * 60_000;
const P2_GATE_COMMAND_CLEANUP_TIMEOUT_MS = 30_000;
const P2_GATE_OWNER_OUTER_OVERHEAD_MS = 10_000;
const P2_GATE_OWNER_MAX_DEADLINE_MS = 2_147_483_647 - P2_GATE_COMMAND_CLEANUP_TIMEOUT_MS - P2_GATE_OWNER_OUTER_OVERHEAD_MS;
const WINDOWS_DLL_INITIALIZATION_FAILED = 0xc0000142;

function fail(code, message) {
  throw new Error(`${code}: ${message}`);
}

export function requireLockedNativeHeaders(code) {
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

export function createP2GateRuntime(input) {
  const { nodeExecutable, toolchainRoot } =
    input.runtime === 'CURRENT' ? { nodeExecutable: process.execPath, toolchainRoot: null } : requirePublishedNodeRuntime();
  if (!isSupportedNodeVersion(process.versions.node)) fail(input.errorCode, 'unsupported Node runtime');
  if (input.requireNativeHeaders === true) requireLockedNativeHeaders(input.errorCode);
  const pnpmEntrypoint = toolchainRoot === null ? process.env.npm_execpath : join(toolchainRoot, 'pnpm', 'bin', 'pnpm.cjs');
  const environment = {
    ...process.env,
    PATH: prependExecutableDirectory(dirname(nodeExecutable), process.env.PATH ?? ''),
    npm_execpath: pnpmEntrypoint,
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
  const windowsOwned = (executable, argumentsList, options) => {
    const deadlineMilliseconds = options.timeoutMs ?? P2_GATE_COMMAND_TIMEOUT_MS;
    if (!Number.isSafeInteger(deadlineMilliseconds) || deadlineMilliseconds < 1 || deadlineMilliseconds > P2_GATE_OWNER_MAX_DEADLINE_MS) {
      fail(input.errorCode, 'child process deadline is invalid');
    }
    const receiptRoot = mkdtempSync(join(tmpdir(), 'sapilume-p2-gate-command-'));
    const receiptPath = join(receiptRoot, 'process-receipt.json');
    let outcome;
    let failure;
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
          executable,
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
      const error =
        result.error !== undefined && receiptError !== undefined
          ? new AggregateError([result.error, receiptError], `${input.errorCode}: launcher and cleanup receipt both failed`)
          : (result.error ?? receiptError);
      outcome = { ...result, error, gateReceipt: receipt };
    } catch (error) {
      failure = error;
    }
    try {
      rmSync(receiptRoot, { recursive: true, force: true });
    } catch (cleanupError) {
      if (outcome === undefined) throw new AggregateError([failure, cleanupError], `${input.errorCode}: command and receipt cleanup both failed`);
      outcome.error =
        outcome.error === undefined
          ? cleanupError
          : new AggregateError([outcome.error, cleanupError], `${input.errorCode}: command evidence and receipt cleanup both failed`);
    }
    if (outcome === undefined) throw failure;
    return outcome;
  };
  const run = (executable, argumentsList, options = {}) =>
    process.platform === 'win32'
      ? windowsOwned(executable, argumentsList, options)
      : spawnSync(executable, argumentsList, {
          ...commonOptions(options),
          timeout: options.timeoutMs ?? P2_GATE_COMMAND_TIMEOUT_MS,
        });
  const checkedCommand = (executable, argumentsList) => {
    const result = run(executable, argumentsList);
    if (result.error !== undefined) fail(input.errorCode, result.error.message);
    if (isWindowsProcessStartupFailure(result)) {
      fail(input.errorCode, 'child process failed to initialize with Windows status 0xC0000142');
    }
    return result.status === 0;
  };
  return Object.freeze({
    checked: (...argumentsList) => checkedCommand(nodeExecutable, argumentsList),
    nodeExecutable,
    nodeResult: (argumentsList, options) => run(nodeExecutable, argumentsList, options),
    pnpm: (...argumentsList) => checkedCommand(...packageManagerCommand(argumentsList, pnpmEntrypoint, nodeExecutable)),
    pnpmResult: (argumentsList, options) => run(...packageManagerCommand(argumentsList, pnpmEntrypoint, nodeExecutable), options),
  });
}
