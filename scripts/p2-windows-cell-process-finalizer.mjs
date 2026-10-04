import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, writeSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { WINDOWS_CI_CELLS, WINDOWS_CI_PROCESS_STAGE_DEADLINES_MS, WINDOWS_CI_PROCESS_STAGE_MANIFEST } from './p2-windows-ci-contract.mjs';

const REPOSITORY_ROOT = resolve(import.meta.dirname, '..');
const OWNER_SCRIPT = 'scripts/p2-windows-cell-process-owner.ps1';
const JOB_BRIDGE = 'scripts/p2-windows-job-process-owner.cs';
const INTENT_KEYS = Object.freeze([
  'cleanupDeadlineMilliseconds',
  'commandIdentitySha256',
  'commit',
  'deadlineMilliseconds',
  'jobBridgeSha256',
  'ownerKind',
  'ownerScriptSha256',
  'schema',
  'stage',
  'suite',
]);
const RECEIPT_KEYS = Object.freeze(
  [
    ...INTENT_KEYS,
    'activeAfterCleanup',
    'activeBeforeCleanup',
    'cleanupStatus',
    'directExitCode',
    'directProcessId',
    'timedOut',
    'totalOwnedProcessCount',
    'workloadStatus',
  ].sort(),
);

function fail(message) {
  throw new Error(`P2_WINDOWS_CELL_PROCESS_FINALIZER_FAILED: ${message}`);
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function regularBytes(path) {
  const metadata = lstatSync(path);
  if (!metadata.isFile() || metadata.isSymbolicLink()) fail(`process-owner evidence is not a regular file: ${path}`);
  return readFileSync(path);
}

function parseRegularJson(path) {
  try {
    return JSON.parse(regularBytes(path).toString('utf8'));
  } catch (error) {
    fail(`process-owner evidence is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function assertExactKeys(value, expected, detail) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || JSON.stringify(Object.keys(value).sort()) !== JSON.stringify(expected)) {
    fail(`${detail} fields differ from the exact schema`);
  }
}

function sourceIdentity(root = REPOSITORY_ROOT) {
  return Object.freeze({
    ownerScriptSha256: sha256(regularBytes(join(root, OWNER_SCRIPT))),
    jobBridgeSha256: sha256(regularBytes(join(root, JOB_BRIDGE))),
  });
}

function assertIdentity(value, suite, stage, commit, sources) {
  if (
    value.suite !== suite ||
    value.stage !== stage ||
    value.commit !== commit ||
    value.ownerKind !== 'WINDOWS_JOB_OBJECT' ||
    value.deadlineMilliseconds !== WINDOWS_CI_PROCESS_STAGE_DEADLINES_MS[suite][stage] ||
    value.cleanupDeadlineMilliseconds !== 30_000 ||
    !/^[a-f0-9]{64}$/u.test(value.commandIdentitySha256 ?? '') ||
    value.ownerScriptSha256 !== sources.ownerScriptSha256 ||
    value.jobBridgeSha256 !== sources.jobBridgeSha256
  ) {
    fail(`process-owner identity mismatch for ${stage}`);
  }
}

function assertStageReceipt(intent, receipt, suite, stage, commit, sources) {
  assertExactKeys(intent, INTENT_KEYS, `${stage} intent`);
  assertExactKeys(receipt, RECEIPT_KEYS, `${stage} receipt`);
  if (intent.schema !== 'P2_WINDOWS_CELL_PROCESS_INTENT_V1' || receipt.schema !== 'P2_WINDOWS_CELL_PROCESS_RECEIPT_V1') {
    fail(`${stage} evidence schema is invalid`);
  }
  assertIdentity(intent, suite, stage, commit, sources);
  assertIdentity(receipt, suite, stage, commit, sources);
  for (const key of INTENT_KEYS) {
    if (key !== 'schema' && intent[key] !== receipt[key]) fail(`${stage} receipt differs from its launch intent`);
  }
  if (
    !Number.isSafeInteger(receipt.directProcessId) ||
    receipt.directProcessId < 1 ||
    receipt.directProcessId > 0xffff_ffff ||
    !Number.isSafeInteger(receipt.directExitCode) ||
    receipt.directExitCode < 0 ||
    receipt.directExitCode > 0xffff_ffff ||
    !Number.isSafeInteger(receipt.totalOwnedProcessCount) ||
    receipt.totalOwnedProcessCount < 1 ||
    !Number.isSafeInteger(receipt.activeBeforeCleanup) ||
    receipt.activeBeforeCleanup < 0 ||
    receipt.activeBeforeCleanup > receipt.totalOwnedProcessCount ||
    receipt.activeAfterCleanup !== 0 ||
    receipt.cleanupStatus !== 'PASS'
  ) {
    fail(`${stage} process owner did not prove exact zero-process cleanup`);
  }
  const statusIsValid =
    (receipt.workloadStatus === 'PASS' && receipt.timedOut === false && receipt.directExitCode === 0) ||
    (receipt.workloadStatus === 'FAIL' && receipt.timedOut === false && receipt.directExitCode !== 0) ||
    (receipt.workloadStatus === 'TIMED_OUT' && receipt.timedOut === true && receipt.directExitCode === 124);
  if (!statusIsValid) fail(`${stage} workload outcome is inconsistent`);
}

export function inspectWindowsCellProcessOwners(suite, commit, evidenceDirectory, root = REPOSITORY_ROOT) {
  if (!WINDOWS_CI_CELLS.includes(suite) || !/^[a-f0-9]{40}$/u.test(commit)) fail('invalid suite or commit');
  const requiredStages = WINDOWS_CI_PROCESS_STAGE_MANIFEST[suite];
  const ownerDirectory = join(resolve(evidenceDirectory), 'process-owner');
  const entries = existsSync(ownerDirectory) ? readdirSync(ownerDirectory) : [];
  if (existsSync(ownerDirectory)) {
    const metadata = lstatSync(ownerDirectory);
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) fail('process-owner evidence root is not a real directory');
  }
  const expectedNames = new Set(requiredStages.flatMap((stage) => [`${stage}.intent.json`, `${stage}.json`]));
  if (entries.some((entry) => !expectedNames.has(entry))) fail('process-owner evidence contains a foreign stage or file');
  const sources = sourceIdentity(root);
  const attemptedStages = requiredStages.filter((stage) => entries.includes(`${stage}.intent.json`));
  const receiptStages = requiredStages.filter((stage) => entries.includes(`${stage}.json`));
  if (JSON.stringify(attemptedStages) !== JSON.stringify(receiptStages)) {
    fail('a started process owner has no cleanup PASS receipt');
  }
  const stageReceipts = attemptedStages.map((stage) => {
    const intentPath = join(ownerDirectory, `${stage}.intent.json`);
    const receiptPath = join(ownerDirectory, `${stage}.json`);
    const intent = parseRegularJson(intentPath);
    const receipt = parseRegularJson(receiptPath);
    assertStageReceipt(intent, receipt, suite, stage, commit, sources);
    return Object.freeze({
      stage,
      receiptSha256: sha256(regularBytes(receiptPath)),
      workloadStatus: receipt.workloadStatus,
      totalOwnedProcessCount: receipt.totalOwnedProcessCount,
      activeBeforeCleanup: receipt.activeBeforeCleanup,
      activeAfterCleanup: receipt.activeAfterCleanup,
    });
  });
  const requiredStagesComplete =
    JSON.stringify(attemptedStages) === JSON.stringify(requiredStages) && stageReceipts.every((receipt) => receipt.workloadStatus === 'PASS');
  return Object.freeze({
    schema: 'P2_WINDOWS_CELL_PROCESS_CLEANUP_V1',
    suite,
    commit,
    ownerKind: 'WINDOWS_JOB_OBJECT',
    ownerScriptSha256: sources.ownerScriptSha256,
    jobBridgeSha256: sources.jobBridgeSha256,
    requiredStages,
    attemptedStages,
    requiredStagesComplete,
    processOwnerReceiptCount: stageReceipts.length,
    activeProcessCount: stageReceipts.reduce((total, receipt) => total + receipt.activeAfterCleanup, 0),
    cleanupStatus: 'PASS',
    stageReceipts,
  });
}

export function verifyWindowsCellProcessCleanupReceipt(suite, commit, evidenceDirectory, receiptPath, root = REPOSITORY_ROOT) {
  const expected = inspectWindowsCellProcessOwners(suite, commit, evidenceDirectory, root);
  const stored = parseRegularJson(receiptPath);
  if (JSON.stringify(stored) !== JSON.stringify(expected)) fail('stored process cleanup receipt differs from exact owner evidence');
  if (expected.requiredStagesComplete !== true || expected.activeProcessCount !== 0 || expected.processOwnerReceiptCount !== expected.requiredStages.length) {
    fail('formal receipt requires every canonical process stage to pass and settle');
  }
  return expected;
}

function writeExclusive(path, value) {
  const bytes = Buffer.from(`${JSON.stringify(value)}\n`, 'utf8');
  const descriptor = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    if (writeSync(descriptor, bytes) !== bytes.length) fail('process cleanup receipt write was short');
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function main() {
  const argv = process.argv.slice(2);
  if (
    process.platform !== 'win32' ||
    process.arch !== 'x64' ||
    process.env.SAPILUME_ALLOW_WINDOWS_CI !== '1' ||
    argv.length !== 8 ||
    argv[0] !== '--suite' ||
    argv[2] !== '--commit' ||
    argv[4] !== '--evidence-directory' ||
    argv[6] !== '--output'
  ) {
    fail('requires --suite, --commit, --evidence-directory, and --output on Windows x64 CI');
  }
  const receipt = inspectWindowsCellProcessOwners(argv[1], argv[3], argv[5]);
  writeExclusive(resolve(argv[7]), receipt);
  process.stdout.write(`${JSON.stringify(receipt)}\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
