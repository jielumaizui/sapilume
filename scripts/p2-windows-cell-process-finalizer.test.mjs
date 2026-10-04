import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { afterEach } from 'node:test';

import { WINDOWS_CI_PROCESS_STAGE_DEADLINES_MS, WINDOWS_CI_PROCESS_STAGE_MANIFEST } from './p2-windows-ci-contract.mjs';
import { inspectWindowsCellProcessOwners, verifyWindowsCellProcessCleanupReceipt } from './p2-windows-cell-process-finalizer.mjs';

const roots = [];
const commit = '1'.repeat(40);
const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const sources = Object.freeze({
  ownerScriptSha256: sha256(readFileSync(new URL('p2-windows-cell-process-owner.ps1', import.meta.url))),
  jobBridgeSha256: sha256(readFileSync(new URL('p2-windows-job-process-owner.cs', import.meta.url))),
});

function evidenceRoot() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-process-finalizer-'));
  roots.push(root);
  mkdirSync(join(root, 'process-owner'));
  return root;
}

function stageEvidence(root, suite, stage, overrides = {}) {
  const identity = {
    schema: 'P2_WINDOWS_CELL_PROCESS_INTENT_V1',
    suite,
    stage,
    commit,
    ownerKind: 'WINDOWS_JOB_OBJECT',
    deadlineMilliseconds: WINDOWS_CI_PROCESS_STAGE_DEADLINES_MS[suite][stage],
    cleanupDeadlineMilliseconds: 30_000,
    commandIdentitySha256: sha256(Buffer.from(`${suite}:${stage}`)),
    ...sources,
  };
  const receipt = {
    ...identity,
    schema: 'P2_WINDOWS_CELL_PROCESS_RECEIPT_V1',
    directProcessId: 100 + WINDOWS_CI_PROCESS_STAGE_MANIFEST[suite].indexOf(stage),
    directExitCode: 0,
    timedOut: false,
    totalOwnedProcessCount: 2,
    activeBeforeCleanup: 1,
    activeAfterCleanup: 0,
    workloadStatus: 'PASS',
    cleanupStatus: 'PASS',
    ...overrides,
  };
  writeFileSync(join(root, 'process-owner', `${stage}.intent.json`), `${JSON.stringify(identity)}\n`);
  writeFileSync(join(root, 'process-owner', `${stage}.json`), `${JSON.stringify(receipt)}\n`);
}

function completeEvidence(root, suite) {
  for (const stage of WINDOWS_CI_PROCESS_STAGE_MANIFEST[suite]) stageEvidence(root, suite, stage);
}

test('requires the lifecycle aggregate deadline without extending Agent suite receipts', () => {
  for (const [suite, wrongDeadline] of [
    ['core-lifecycle', 2_700_000],
    ['codex', 3_600_000],
  ]) {
    const root = evidenceRoot();
    completeEvidence(root, suite);
    assert.equal(inspectWindowsCellProcessOwners(suite, commit, root, repositoryRoot).requiredStagesComplete, true);
    for (const name of ['suite.intent.json', 'suite.json']) {
      const path = join(root, 'process-owner', name);
      const value = JSON.parse(readFileSync(path, 'utf8'));
      value.deadlineMilliseconds = wrongDeadline;
      writeFileSync(path, JSON.stringify(value));
    }
    assert.throws(() => inspectWindowsCellProcessOwners(suite, commit, root, repositoryRoot), /process-owner identity mismatch/u);
  }
});

afterEach(() => {
  if (process.platform === 'win32') {
    const failures = [];
    for (const root of roots.splice(0)) {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'script fixture cleanup failed');
    return;
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test('accepts the exact clean stage count and rederives the stored cleanup receipt', () => {
  const root = evidenceRoot();
  completeEvidence(root, 'codex');
  const cleanup = inspectWindowsCellProcessOwners('codex', commit, root, repositoryRoot);
  assert.equal(cleanup.processOwnerReceiptCount, 3);
  assert.equal(cleanup.activeProcessCount, 0);
  assert.equal(cleanup.requiredStagesComplete, true);
  assert.deepEqual(cleanup.attemptedStages, ['install', 'agent', 'suite']);
  const path = join(root, 'cleanup.json');
  writeFileSync(path, `${JSON.stringify(cleanup)}\n`);
  assert.deepEqual(verifyWindowsCellProcessCleanupReceipt('codex', commit, root, path, repositoryRoot), cleanup);
});

test('blocks formal receipt when a failed suite was physically cleaned', () => {
  const root = evidenceRoot();
  stageEvidence(root, 'codex', 'install');
  stageEvidence(root, 'codex', 'agent');
  stageEvidence(root, 'codex', 'suite', { directExitCode: 23, workloadStatus: 'FAIL' });
  const cleanup = inspectWindowsCellProcessOwners('codex', commit, root, repositoryRoot);
  assert.equal(cleanup.cleanupStatus, 'PASS');
  assert.equal(cleanup.requiredStagesComplete, false);
  const path = join(root, 'cleanup.json');
  writeFileSync(path, `${JSON.stringify(cleanup)}\n`);
  assert.throws(() => verifyWindowsCellProcessCleanupReceipt('codex', commit, root, path, repositoryRoot), /every canonical process stage/u);
});

test('rejects a nonempty owner and never derives a cleanup receipt from it', () => {
  const root = evidenceRoot();
  stageEvidence(root, 'shared-preflight', 'install', { activeAfterCleanup: 1 });
  assert.throws(() => inspectWindowsCellProcessOwners('shared-preflight', commit, root, repositoryRoot), /exact zero-process/u);
});

test('rejects a started owner whose query or owner process never produced cleanup evidence', () => {
  const root = evidenceRoot();
  stageEvidence(root, 'shared-preflight', 'install');
  rmSync(join(root, 'process-owner', 'install.json'));
  assert.throws(() => inspectWindowsCellProcessOwners('shared-preflight', commit, root, repositoryRoot), /no cleanup PASS receipt/u);
});

test('rejects foreign, adjacent, missing, and forged stage evidence', () => {
  const foreign = evidenceRoot();
  writeFileSync(join(foreign, 'process-owner', 'suite-adjacent.intent.json'), '{}\n');
  assert.throws(() => inspectWindowsCellProcessOwners('codex', commit, foreign, repositoryRoot), /foreign stage/u);

  const missing = evidenceRoot();
  stageEvidence(missing, 'codex', 'install');
  const incomplete = inspectWindowsCellProcessOwners('codex', commit, missing, repositoryRoot);
  assert.equal(incomplete.requiredStagesComplete, false);

  const forged = evidenceRoot();
  completeEvidence(forged, 'codex');
  const receiptPath = join(forged, 'process-owner', 'agent.json');
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  writeFileSync(receiptPath, `${JSON.stringify({ ...receipt, jobBridgeSha256: '0'.repeat(64) })}\n`);
  assert.throws(() => inspectWindowsCellProcessOwners('codex', commit, forged, repositoryRoot), /identity mismatch/u);
});
