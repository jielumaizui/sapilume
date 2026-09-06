import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { afterEach } from 'node:test';

import { createP2GateRuntime } from './p2-gate-runtime.mjs';

const windowsTest = process.platform === 'win32' ? test : test.skip;
const repositoryRoot = resolve(import.meta.dirname, '..');
const ownerScript = join(import.meta.dirname, 'p2-windows-gate-process-owner.ps1');
const roots = [];

function fixtureRoot() {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-gate-runtime-job-'));
  roots.push(root);
  const grandchild = join(root, 'grandchild.cjs');
  const parent = join(root, 'parent.cjs');
  const success = join(root, 'success.cjs');
  const nested = join(root, 'nested.mjs');
  writeFileSync(
    grandchild,
    [
      "const { openSync, writeFileSync } = require('node:fs');",
      "const { createServer } = require('node:net');",
      "const heldFile = openSync(process.argv[3], 'w');",
      'const server = createServer(() => undefined);',
      "server.listen(0, '127.0.0.1', () => {",
      '  const address = server.address();',
      "  writeFileSync(process.argv[2], JSON.stringify({ pid: process.pid, port: address.port, heldFile }), 'utf8');",
      '});',
      'setInterval(() => undefined, 1_000);',
    ].join('\n'),
  );
  writeFileSync(
    parent,
    [
      "const { spawn } = require('node:child_process');",
      "const { existsSync } = require('node:fs');",
      'const child = spawn(process.execPath, [process.argv[2], process.argv[3], process.argv[4]], {',
      '  detached: true,',
      "  stdio: 'ignore',",
      '  windowsHide: true,',
      '});',
      'child.unref();',
      'const deadline = Date.now() + 5_000;',
      'function settle() {',
      '  if (existsSync(process.argv[3])) {',
      "    if (process.argv[5] === 'fail') process.exit(23);",
      '    setInterval(() => undefined, 1_000);',
      '    return;',
      '  }',
      '  if (Date.now() >= deadline) process.exit(91);',
      '  setTimeout(settle, 10);',
      '}',
      'settle();',
    ].join('\n'),
  );
  writeFileSync(success, 'process.exit(0);\n');
  writeFileSync(
    nested,
    [
      "import { writeFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      "const { createP2GateRuntime } = await import(pathToFileURL(join(process.cwd(), 'scripts', 'p2-gate-runtime.mjs')).href);",
      "const runtime = createP2GateRuntime({ repositoryRoot: process.cwd(), errorCode: 'P2_NESTED_GATE_FAILED', requireNativeHeaders: false });",
      "const result = runtime.nodeResult([process.argv[2]], { timeoutMs: 5_000, stdio: 'pipe', encoding: 'utf8' });",
      "writeFileSync(process.argv[3], JSON.stringify({ status: result.status, error: result.error?.message ?? null, receipt: result.gateReceipt }), 'utf8');",
      'process.exit(result.error === undefined && result.status === 0 ? 0 : 97);',
    ].join('\n'),
  );
  return { root, grandchild, parent, success, nested };
}

function runtime() {
  return createP2GateRuntime({ repositoryRoot, errorCode: 'P2_GATE_RUNTIME_TEST_FAILED', requireNativeHeaders: false });
}

function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

async function waitForGone(pid) {
  const deadline = Date.now() + 3_000;
  while (processIsAlive(pid) && Date.now() < deadline) await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  assert.equal(processIsAlive(pid), false, `process ${pid} remained alive`);
}

function portAcceptsConnection(port) {
  return new Promise((resolveConnection) => {
    const socket = connect({ host: '127.0.0.1', port });
    const finish = (accepted) => {
      socket.destroy();
      resolveConnection(accepted);
    };
    socket.setTimeout(250, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

async function assertDescendantReleased(statePath) {
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  await waitForGone(state.pid);
  assert.equal(await portAcceptsConnection(state.port), false, `loopback port ${state.port} remained open`);
}

function assertCleanReceipt(result, expectedStatus, expectedWorkloadStatus) {
  assert.equal(result.error, undefined);
  assert.equal(result.status, expectedStatus);
  assert.equal(result.gateReceipt.schema, 'P2_GATE_PROCESS_RECEIPT_V1');
  assert.equal(result.gateReceipt.ownerKind, 'WINDOWS_JOB_OBJECT');
  assert.equal(result.gateReceipt.workloadStatus, expectedWorkloadStatus);
  assert.equal(result.gateReceipt.cleanupStatus, 'PASS');
  assert.equal(result.gateReceipt.activeAfterCleanup, 0);
  assert.ok(result.gateReceipt.totalOwnedProcessCount >= 2);
}

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop(), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

windowsTest('kills a grandchild listener and held file before returning a timeout receipt', async () => {
  const fixture = fixtureRoot();
  const statePath = join(fixture.root, 'timeout-state.json');
  const heldPath = join(fixture.root, 'timeout-held.lock');
  const result = runtime().nodeResult([fixture.parent, fixture.grandchild, statePath, heldPath, 'timeout'], {
    cwd: fixture.root,
    timeoutMs: 3_000,
    stdio: 'pipe',
    encoding: 'utf8',
  });
  assertCleanReceipt(result, 124, 'TIMED_OUT');
  assert.equal(result.gateReceipt.timedOut, true);
  assert.equal(result.gateReceipt.directExitCode, 124);
  await assertDescendantReleased(statePath);
  rmSync(fixture.root, { recursive: true, force: false });
  assert.equal(existsSync(fixture.root), false);
});

windowsTest('cleans the same process tree before exposing a workload failure', async () => {
  const fixture = fixtureRoot();
  const statePath = join(fixture.root, 'failure-state.json');
  const heldPath = join(fixture.root, 'failure-held.lock');
  const result = runtime().nodeResult([fixture.parent, fixture.grandchild, statePath, heldPath, 'fail'], {
    cwd: fixture.root,
    timeoutMs: 5_000,
    stdio: 'pipe',
    encoding: 'utf8',
  });
  assertCleanReceipt(result, 23, 'FAIL');
  assert.equal(result.gateReceipt.timedOut, false);
  assert.equal(result.gateReceipt.directExitCode, 23);
  await assertDescendantReleased(statePath);
});

windowsTest('runs the same owner from inside an outer Job Object', () => {
  const fixture = fixtureRoot();
  const outputPath = join(fixture.root, 'nested-result.json');
  const result = runtime().nodeResult([fixture.nested, fixture.success, outputPath], {
    cwd: repositoryRoot,
    timeoutMs: 10_000,
    stdio: 'pipe',
    encoding: 'utf8',
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0);
  assert.equal(result.gateReceipt.cleanupStatus, 'PASS');
  assert.equal(result.gateReceipt.activeAfterCleanup, 0);
  const nested = JSON.parse(readFileSync(outputPath, 'utf8'));
  assert.equal(nested.status, 0);
  assert.equal(nested.error, null);
  assert.equal(nested.receipt.ownerKind, 'WINDOWS_JOB_OBJECT');
  assert.equal(nested.receipt.cleanupStatus, 'PASS');
  assert.equal(nested.receipt.activeAfterCleanup, 0);
});

windowsTest('emits an explicit unproven-cleanup failure receipt when the owner cannot start the workload', () => {
  const fixture = fixtureRoot();
  const receiptPath = join(fixture.root, 'owner-failure.json');
  const result = spawnSync(
    'pwsh',
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-File',
      ownerScript,
      '-Executable',
      join(fixture.root, 'missing.exe'),
      '-ArgumentsBase64',
      Buffer.from('[]', 'utf8').toString('base64'),
      '-WorkingDirectory',
      fixture.root,
      '-DeadlineMilliseconds',
      '1000',
      '-CleanupDeadlineMilliseconds',
      '1000',
      '-ReceiptPath',
      receiptPath,
    ],
    { cwd: repositoryRoot, encoding: 'utf8', timeout: 10_000, windowsHide: true },
  );
  assert.equal(result.status, 125);
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
  assert.equal(receipt.schema, 'P2_GATE_PROCESS_FAILURE_RECEIPT_V1');
  assert.equal(receipt.ownerKind, 'WINDOWS_JOB_OBJECT');
  assert.equal(receipt.workloadStatus, 'OWNER_FAILED');
  assert.equal(receipt.cleanupStatus, 'UNPROVEN');
});
