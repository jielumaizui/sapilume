import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { expectedWindowsAgentCellIdentity } from './install-p2-windows-agent.mjs';
import { approvedRegularArtifact } from './node-toolchain-archive.mjs';
import { NODE_HEADERS_ARTIFACT, nodeImportLibraryArtifactFor } from './node-toolchain-contract.mjs';
import { requirePublishedNodeRuntime } from './node-toolchain-runtime.mjs';
import { verifyWindowsAgentCellDescriptor } from './p2-windows-agent-installation-evidence.mjs';
import { verifyWindowsCellProcessCleanupReceipt } from './p2-windows-cell-process-finalizer.mjs';
import { verifyWindowsCiSuiteTestFilterReceipt, WINDOWS_AGENT_SUITES, WINDOWS_CI_CELLS, WINDOWS_CI_SUITE_COMMANDS } from './p2-windows-ci-contract.mjs';
import { windowsRunnerArchitecture } from './process-platform-contract.mjs';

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
  const processCleanupReceipt = values.get('--process-cleanup-receipt');
  const processOwnerEvidenceDirectory = values.get('--process-owner-evidence-directory');
  const output = values.get('--output');
  if (
    values.size !== 10 ||
    !WINDOWS_CI_CELLS.includes(suite) ||
    !/^[a-f0-9]{40}$/u.test(commit ?? '') ||
    runner !== 'windows-2022' ||
    nodeHeadersArchive === undefined ||
    nodeImportLibrary === undefined ||
    toolchainReceipt === undefined ||
    browserReceipt === undefined ||
    processCleanupReceipt === undefined ||
    processOwnerEvidenceDirectory === undefined ||
    output === undefined
  )
    fail('invalid receipt fields');
  return {
    suite,
    commit,
    runner,
    nodeHeadersArchive,
    nodeImportLibrary,
    toolchainReceipt,
    browserReceipt,
    processCleanupReceipt,
    processOwnerEvidenceDirectory,
    output,
  };
}

function writeExclusive(path, bytes) {
  const descriptor = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  const failures = [];
  try {
    if (writeSync(descriptor, bytes) !== bytes.length) fail('receipt write was short');
    fsyncSync(descriptor);
  } catch (error) {
    failures.push(error);
    throw error;
  } finally {
    try {
      closeSync(descriptor);
    } catch (error) {
      if (process.platform === 'win32' && failures.length > 0) throw new AggregateError([...failures, error], 'file operation and handle close failed');
      throw error;
    }
  }
}

function readRegular(path) {
  const metadata = lstatSync(path);
  if (!metadata.isFile() || metadata.isSymbolicLink()) fail('Agent cell evidence is not a regular file');
  return readFileSync(path);
}

export function verifyWindowsAgentCellEvidence(suite, runnerTemp) {
  if (!WINDOWS_AGENT_SUITES.includes(suite)) fail('suite has no Agent cell evidence');
  const prefix = realpathSync.native(join(runnerTemp, 'sapilume-agent-cli'));
  const expected = expectedWindowsAgentCellIdentity(suite);
  try {
    return verifyWindowsAgentCellDescriptor(prefix, expected);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}

function main() {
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
  const processCleanup = verifyWindowsCellProcessCleanupReceipt(input.suite, input.commit, input.processOwnerEvidenceDirectory, input.processCleanupReceipt);
  const testFilters =
    input.suite === 'shared-preflight'
      ? null
      : verifyWindowsCiSuiteTestFilterReceipt(input.suite, WINDOWS_CI_SUITE_COMMANDS[input.suite], fail, input.processOwnerEvidenceDirectory);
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
  let agentEvidence = null;
  if (WINDOWS_AGENT_SUITES.includes(input.suite)) {
    const runnerTemp = process.env.RUNNER_TEMP;
    if (runnerTemp === undefined) fail('Agent receipt has no isolated runner root');
    agentEvidence = verifyWindowsAgentCellEvidence(input.suite, runnerTemp);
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
      schema: 'P2_WINDOWS_CI_RECEIPT_V8',
      status: 'PASS',
      suite: input.suite,
      toolchainInventoryDigest: toolchain.toolchainInventoryDigest,
      browserInventorySha256,
      agentSourceInventorySha256: agentEvidence?.sourceInventorySha256 ?? null,
      agentInstallationInventorySha256: agentEvidence?.installation.treeSha256 ?? null,
      agentExecutableSha256: agentEvidence?.executable.sha256 ?? null,
      processCleanupReceiptSha256: createHash('sha256').update(readRegular(input.processCleanupReceipt)).digest('hex'),
      processOwnerKind: processCleanup.ownerKind,
      processOwnerScriptSha256: processCleanup.ownerScriptSha256,
      processOwnerJobBridgeSha256: processCleanup.jobBridgeSha256,
      requiredProcessStages: processCleanup.requiredStages,
      testFilterFileCount: testFilters?.fileCount ?? null,
      testFilterFilesSha256: testFilters?.inventorySha256 ?? null,
    })}\n`,
    'utf8',
  );
  writeExclusive(resolve(input.output), receipt);
  process.stdout.write(receipt);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
