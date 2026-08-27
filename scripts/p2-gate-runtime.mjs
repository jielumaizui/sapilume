import { spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

import { requirePublishedNodeRuntime } from './node-toolchain-runtime.mjs';
import { prependExecutableDirectory } from './process-platform-contract.mjs';

const P2_GATE_COMMAND_TIMEOUT_MS = 15 * 60_000;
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
  const run = (argumentsList, options = {}) =>
    runWithWindowsProcessStartupRecovery(() =>
      spawnSync(nodeExecutable, argumentsList, {
        cwd: options.cwd ?? input.repositoryRoot,
        env: {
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
        },
        stdio: options.stdio ?? 'inherit',
        timeout: options.timeoutMs ?? P2_GATE_COMMAND_TIMEOUT_MS,
        windowsHide: true,
        ...(options.encoding === undefined ? {} : { encoding: options.encoding }),
        ...(options.maxBuffer === undefined ? {} : { maxBuffer: options.maxBuffer }),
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
    pnpm: (...argumentsList) => checked(pnpmEntrypoint, ...argumentsList),
    pnpmResult: (argumentsList, options) => run([pnpmEntrypoint, ...argumentsList], options),
  });
}
