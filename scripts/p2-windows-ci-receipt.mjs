import { spawnSync } from 'node:child_process';
import { closeSync, constants, existsSync, fsyncSync, openSync, readFileSync, writeSync } from 'node:fs';
import { resolve } from 'node:path';

import { approvedRegularArtifact } from './node-toolchain-archive.mjs';
import { NODE_HEADERS_ARTIFACT, nodeImportLibraryArtifactFor } from './node-toolchain-contract.mjs';
import { requirePublishedNodeRuntime } from './node-toolchain-runtime.mjs';
import { windowsRunnerArchitecture } from './process-platform-contract.mjs';

const SUITES = new Set(['shared-preflight', 'claude-code', 'cline', 'codex', 'core-lifecycle', 'hermes', 'openclaw', 'opencode']);
const REPOSITORY_ROOT = resolve(import.meta.dirname, '..');

function fail(message) {
  throw new Error(`P2_WINDOWS_CI_RECEIPT_FAILED: ${message}`);
}

function parseArguments(argv) {
  const values = new Map();
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key?.startsWith('--') || value === undefined || values.has(key)) fail('invalid arguments');
    values.set(key, value);
  }
  const suite = values.get('--suite');
  const commit = values.get('--commit');
  const runner = values.get('--runner');
  const nodeHeadersArchive = values.get('--node-headers-archive');
  const nodeImportLibrary = values.get('--node-import-library');
  const toolchainReceipt = values.get('--toolchain-receipt');
  const browserReceipt = values.get('--browser-receipt');
  const output = values.get('--output');
  if (
    values.size !== 8 ||
    !SUITES.has(suite) ||
    !/^[a-f0-9]{40}$/u.test(commit ?? '') ||
    runner !== 'windows-2022' ||
    nodeHeadersArchive === undefined ||
    nodeImportLibrary === undefined ||
    toolchainReceipt === undefined ||
    browserReceipt === undefined ||
    output === undefined
  )
    fail('invalid receipt fields');
  return { suite, commit, runner, nodeHeadersArchive, nodeImportLibrary, toolchainReceipt, browserReceipt, output };
}

function writeExclusive(path, bytes) {
  const descriptor = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    writeSync(descriptor, bytes);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

try {
  const input = parseArguments(process.argv.slice(2));
  requirePublishedNodeRuntime();
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    fail('receipt must be produced by the supported Windows x64 runtime');
  }
  if (windowsRunnerArchitecture(input.runner) !== process.arch) {
    fail('runner label does not match the tested Windows architecture');
  }
  approvedRegularArtifact(input.nodeHeadersArchive, NODE_HEADERS_ARTIFACT, fail);
  const nodeImportLibraryArtifact = nodeImportLibraryArtifactFor(process.platform, process.arch);
  approvedRegularArtifact(input.nodeImportLibrary, nodeImportLibraryArtifact, fail);
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPOSITORY_ROOT, encoding: 'utf8' });
  if (head.status !== 0 || head.stdout.trim() !== input.commit) fail('tested checkout does not match the event commit');
  const toolchain = JSON.parse(readFileSync(input.toolchainReceipt, 'utf8'));
  if (toolchain.schema !== 'NODE_TOOLCHAIN_RECEIPT_V1' || toolchain.platform !== process.platform || toolchain.arch !== process.arch) {
    fail('toolchain receipt does not match the tested runtime');
  }
  let browserInventorySha256 = null;
  if (input.suite === 'core-lifecycle') {
    if (!existsSync(input.browserReceipt)) fail('core lifecycle receipt is missing its browser inventory');
    const browser = JSON.parse(readFileSync(input.browserReceipt, 'utf8'));
    if (
      browser.schema !== 'P2_WINDOWS_BROWSER_RECEIPT_V1' ||
      browser.browser !== 'chromium' ||
      !Number.isSafeInteger(browser.fileCount) ||
      browser.fileCount < 1 ||
      !/^[a-f0-9]{64}$/u.test(browser.inventorySha256 ?? '')
    ) {
      fail('browser inventory receipt is invalid');
    }
    browserInventorySha256 = browser.inventorySha256;
  } else if (existsSync(input.browserReceipt)) {
    fail('non-browser suite unexpectedly produced a browser inventory');
  }
  const receipt = Buffer.from(
    `${JSON.stringify({
      arch: process.arch,
      commit: input.commit,
      nodeArtifactSha256: toolchain.nodeArtifactSha256,
      nodeHeadersArtifactSha256: NODE_HEADERS_ARTIFACT.sha256,
      nodeImportLibraryArtifactSha256: nodeImportLibraryArtifact.sha256,
      nodeVersion: toolchain.nodeVersion,
      pnpmArtifactSha256: toolchain.pnpmArtifactSha256,
      pnpmVersion: toolchain.pnpmVersion,
      runner: input.runner,
      schema: 'P2_WINDOWS_CI_RECEIPT_V4',
      status: 'PASS',
      suite: input.suite,
      toolchainInventoryDigest: toolchain.toolchainInventoryDigest,
      browserInventorySha256,
    })}\n`,
    'utf8',
  );
  writeExclusive(resolve(input.output), receipt);
  process.stdout.write(receipt);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
