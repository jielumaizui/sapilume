import { join, resolve } from 'node:path';

import { createP2GateRuntime } from './p2-gate-runtime.mjs';
import {
  assertWindowsCiContract,
  assertWindowsCiSuiteCommands,
  WINDOWS_CI_SUITE_COMMANDS,
  windowsCiCommandTimeoutMs,
  writeWindowsCiSuiteTestFilterReceipt,
} from './p2-windows-ci-contract.mjs';

const REPOSITORY_ROOT = resolve(import.meta.dirname, '..');

function fail(message) {
  throw new Error(`P2_WINDOWS_CI_SUITE_FAILED: ${message}`);
}

if (process.platform !== 'win32' || process.env.SAPILUME_ALLOW_WINDOWS_CI !== '1') {
  fail('requires an explicitly isolated Windows CI runner');
}
const suite = process.argv[2];
const commands = WINDOWS_CI_SUITE_COMMANDS[suite];
if (commands === undefined || process.argv.length !== 3) fail('unknown or missing suite');
assertWindowsCiContract(fail);
assertWindowsCiSuiteCommands(suite, commands, fail);
const runnerTemp = process.env.RUNNER_TEMP;
if (runnerTemp === undefined) fail('has no isolated runner evidence root');
writeWindowsCiSuiteTestFilterReceipt(suite, commands, fail, join(runnerTemp, 'sapilume-cell-evidence'));

const runtime = createP2GateRuntime({
  errorCode: 'P2_WINDOWS_CI_SUITE_FAILED',
  repositoryRoot: REPOSITORY_ROOT,
  requireNativeHeaders: true,
});
for (const args of [['build'], ...commands]) {
  // Core build clears dist; browser fixtures consume the independently built stable runtime.
  if (args.includes('playwright') && !runtime.pnpm('build:stable-runtime')) fail(`${suite} stable runtime build failed`);
  const timeoutMs = windowsCiCommandTimeoutMs(args);
  if (timeoutMs === undefined) {
    if (!runtime.pnpm(...args)) fail(`${suite} command failed: pnpm ${args.join(' ')}`);
    continue;
  }
  const result = runtime.pnpmResult(args, { timeoutMs });
  if (result.error !== undefined) fail(`${suite} command failed: pnpm ${args.join(' ')}: ${result.error.message}`);
  if (result.status !== 0) fail(`${suite} command failed: pnpm ${args.join(' ')}`);
}
process.stdout.write(`${JSON.stringify({ schema: 'P2_WINDOWS_CI_SUITE_RESULT_V1', suite, status: 'PASS' })}\n`);
