import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { afterEach } from 'node:test';

const windowsTest = process.platform === 'win32' ? test : test.skip;
const repositoryRoot = resolve(import.meta.dirname, '..');
const productionOwnerScript = join(import.meta.dirname, 'p2-windows-cell-process-owner.ps1');
const productionJobBridge = join(import.meta.dirname, 'p2-windows-job-process-owner.cs');
const productionFinalizer = join(import.meta.dirname, 'p2-windows-cell-process-finalizer.mjs');
const commit = '1'.repeat(40);
const roots = [];
const externalChildren = [];

function root() {
  const path = mkdtempSync(join(tmpdir(), 'sapilume-job-owner-adverse-'));
  roots.push(path);
  return path;
}

function powershellLiteral(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

function ownerInvocation({ script = productionOwnerScript, root, evidence, suite, stage, deadline, cleanupDeadline = 30_000, args }) {
  const command = [
    '&',
    powershellLiteral(script),
    '-Suite',
    powershellLiteral(suite),
    '-Stage',
    powershellLiteral(stage),
    '-Commit',
    powershellLiteral(commit),
    '-DeadlineMilliseconds',
    String(deadline),
    '-CleanupDeadlineMilliseconds',
    String(cleanupDeadline),
    '-EvidenceDirectory',
    powershellLiteral(evidence),
    '-Executable',
    powershellLiteral(process.execPath),
    '-CommandArguments',
    `@(${args.map(powershellLiteral).join(',')})`,
  ].join(' ');
  return Object.freeze({
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')],
    options: {
      cwd: repositoryRoot,
      env: {
        ...process.env,
        RUNNER_TEMP: root,
        SAPILUME_ALLOW_WINDOWS_CI: '1',
        SAPILUME_WINDOWS_CI_SUITE: suite,
      },
      windowsHide: true,
    },
  });
}

function invokeOwner(input) {
  const invocation = ownerInvocation(input);
  return spawnSync('pwsh', invocation.args, {
    ...invocation.options,
    encoding: 'utf8',
    timeout: 15_000,
  });
}

function writeWorkloads(base) {
  const sleeper = join(base, 'sleeper.cjs');
  const spawnLeak = join(base, 'spawn-leak.cjs');
  const success = join(base, 'success.cjs');
  const selfPidSleeper = join(base, 'self-pid-sleeper.cjs');
  const standardStreams = join(base, 'standard-streams.cjs');
  writeFileSync(sleeper, 'setInterval(() => undefined, 1_000);\n');
  writeFileSync(
    spawnLeak,
    [
      "const { spawn } = require('node:child_process');",
      "const { writeFileSync } = require('node:fs');",
      'const child = spawn(process.execPath, [process.argv[3]], {',
      '  detached: true,',
      "  stdio: 'ignore',",
      '  windowsHide: true,',
      "  env: { ...process.env, SAPILUME_MANAGED_ROOT_ONLY: 'C:\\\\runner\\\\sapilume-data' },",
      '});',
      'child.unref();',
      "writeFileSync(process.argv[2], String(child.pid), 'utf8');",
      "if (process.argv[4] === 'fail') process.exit(23);",
    ].join('\n'),
  );
  writeFileSync(success, 'process.exit(0);\n');
  writeFileSync(selfPidSleeper, "require('node:fs').writeFileSync(process.argv[2], String(process.pid)); setInterval(() => undefined, 1_000);\n");
  writeFileSync(standardStreams, "process.stdout.write('OWNER_STDOUT_MARKER\\n'); process.stderr.write('OWNER_STDERR_MARKER\\n');\n");
  return { sleeper, spawnLeak, success, selfPidSleeper, standardStreams };
}

function mutatedOwner(base, { queryHang = false } = {}) {
  const ownerDirectory = join(base, 'owner');
  mkdirSync(ownerDirectory);
  const script = join(ownerDirectory, 'p2-windows-cell-process-owner.ps1');
  const bridge = join(ownerDirectory, 'p2-windows-job-process-owner.cs');
  writeFileSync(script, readFileSync(productionOwnerScript, 'utf8').replace('    install = 600000', '    install = 250'));
  let bridgeSource = readFileSync(productionJobBridge, 'utf8').replace(
    'private const int OwnerWatchdogOverheadMilliseconds = 5_000;',
    'private const int OwnerWatchdogOverheadMilliseconds = 250;',
  );
  if (queryHang) {
    bridgeSource = bridgeSource.replace(
      'var beforeCleanup = QueryAccounting(job);',
      'Thread.Sleep(Timeout.Infinite);\n                var beforeCleanup = QueryAccounting(job);',
    );
  }
  writeFileSync(bridge, bridgeSource);
  return script;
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

async function waitForFile(path) {
  const deadline = Date.now() + 5_000;
  while (!existsSync(path) && Date.now() < deadline) await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  assert.equal(existsSync(path), true, `file ${path} was not created`);
}

function trackChild(child) {
  const record = { child, closed: false, error: undefined };
  child.once('error', (error) => {
    record.error = error;
  });
  child.once('close', () => {
    record.closed = true;
  });
  externalChildren.push(record);
  return record;
}

async function waitForChildClose(record) {
  const { child } = record;
  if (record.closed) {
    if (record.error !== undefined) throw record.error;
    return;
  }
  await new Promise((resolveClose, rejectClose) => {
    const closed = () => finish(record.error);
    const finish = (failure) => {
      clearTimeout(deadline);
      child.off('close', closed);
      if (failure === undefined) resolveClose();
      else rejectClose(failure);
    };
    const deadline = setTimeout(() => finish(new Error(`test child ${child.pid ?? 'unknown'} did not close`)), 2_000);
    child.once('close', closed);
  });
}

afterEach(async () => {
  const failures = [];
  for (const record of [...externalChildren]) {
    try {
      if (!record.closed && record.child.exitCode === null && record.child.signalCode === null) record.child.kill('SIGKILL');
    } catch (error) {
      failures.push(error);
    }
    try {
      await waitForChildClose(record);
    } catch (error) {
      failures.push(error);
    }
    if (record.closed) externalChildren.splice(externalChildren.indexOf(record), 1);
  }
  for (const path of [...roots]) {
    try {
      rmSync(path, { recursive: true, force: true });
      roots.splice(roots.indexOf(path), 1);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'Windows process-owner fixtures did not all clean up');
});

windowsTest('requires observed close even when exit is already reported', async () => {
  const child = Object.assign(new EventEmitter(), { pid: 123, exitCode: 0, signalCode: null });
  const record = trackChild(child);
  let settled = false;
  const closing = waitForChildClose(record).then(() => {
    settled = true;
  });
  try {
    await Promise.resolve();
    assert.equal(settled, false);
  } finally {
    child.emit('close', 0, null);
    await closing;
  }
  assert.equal(settled, true);
  await waitForChildClose(record);
});

windowsTest('rejects missing close within the existing deadline', async () => {
  const child = Object.assign(new EventEmitter(), { pid: 123, exitCode: 0, signalCode: null });
  const record = trackChild(child);
  try {
    await assert.rejects(waitForChildClose(record), /did not close/u);
    assert.equal(record.closed, false);
    assert.equal(child.listenerCount('close'), 1);
  } finally {
    child.emit('close', 0, null);
  }
});

windowsTest('owns and removes a real env-only descendant with no managed path in its command line', async () => {
  const base = root();
  const workloads = writeWorkloads(base);
  const evidence = join(base, 'evidence');
  const pidPath = join(base, 'descendant.pid');
  const result = invokeOwner({
    root: base,
    evidence,
    suite: 'shared-preflight',
    stage: 'install',
    deadline: 600_000,
    args: [workloads.spawnLeak, pidPath, workloads.sleeper, 'pass'],
  });
  assert.equal(result.status, 0, result.stderr);
  const pid = Number(readFileSync(pidPath, 'utf8'));
  const receipt = JSON.parse(readFileSync(join(evidence, 'process-owner', 'install.json'), 'utf8'));
  assert.ok(receipt.totalOwnedProcessCount >= 2);
  assert.ok(receipt.activeBeforeCleanup >= 1);
  assert.equal(receipt.activeAfterCleanup, 0);
  await waitForGone(pid);
});

windowsTest('does not kill an adjacent-prefix process outside the Job Object', async () => {
  const base = root();
  const workloads = writeWorkloads(base);
  const external = spawn(process.execPath, [workloads.sleeper, 'C:\\runner\\sapilume-data-adjacent'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  trackChild(external);
  const result = invokeOwner({
    root: base,
    evidence: join(base, 'evidence'),
    suite: 'shared-preflight',
    stage: 'install',
    deadline: 600_000,
    args: [workloads.success],
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(external.exitCode, null);
  assert.equal(processIsAlive(external.pid), true);
});

windowsTest('streams inherited stdout and stderr without buffering them inside the owner', () => {
  const base = root();
  const workloads = writeWorkloads(base);
  const result = invokeOwner({
    root: base,
    evidence: join(base, 'evidence'),
    suite: 'shared-preflight',
    stage: 'install',
    deadline: 600_000,
    args: [workloads.standardStreams],
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /OWNER_STDOUT_MARKER/u);
  assert.match(result.stderr, /OWNER_STDERR_MARKER/u);
});

windowsTest('cleans a real descendant after suite failure before exposing the failure receipt', async () => {
  const base = root();
  const workloads = writeWorkloads(base);
  const evidence = join(base, 'evidence');
  const pidPath = join(base, 'failure-descendant.pid');
  const result = invokeOwner({
    root: base,
    evidence,
    suite: 'codex',
    stage: 'suite',
    deadline: 2_700_000,
    args: [workloads.spawnLeak, pidPath, workloads.sleeper, 'fail'],
  });
  assert.notEqual(result.status, 0);
  const receipt = JSON.parse(readFileSync(join(evidence, 'process-owner', 'suite.json'), 'utf8'));
  assert.equal(receipt.directExitCode, 23);
  assert.equal(receipt.workloadStatus, 'FAIL');
  assert.equal(receipt.activeAfterCleanup, 0);
  await waitForGone(Number(readFileSync(pidPath, 'utf8')));
});

windowsTest('enforces the lifecycle-specific suite budget before launching a workload', () => {
  const base = root();
  const workloads = writeWorkloads(base);
  for (const [suite, deadline, valid] of [
    ['core-lifecycle', 3_600_000, true],
    ['core-lifecycle', 2_700_000, false],
    ['codex', 3_600_000, false],
  ]) {
    const evidence = join(base, `${suite}-${deadline}`);
    const result = invokeOwner({ root: base, evidence, suite, stage: 'suite', deadline, args: [workloads.success] });
    if (valid) {
      assert.equal(result.status, 0, result.stderr);
      const receipt = JSON.parse(readFileSync(join(evidence, 'process-owner', 'suite.json'), 'utf8'));
      assert.equal(receipt.deadlineMilliseconds, deadline);
      assert.equal(receipt.activeAfterCleanup, 0);
    } else {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /stage deadline differs from the canonical manifest/u);
      assert.equal(existsSync(join(evidence, 'process-owner', 'suite.intent.json')), false);
    }
  }
});

windowsTest('bounds a hung workload and writes a receipt only after exact cleanup', async () => {
  const base = root();
  const workloads = writeWorkloads(base);
  const evidence = join(base, 'evidence');
  const owner = mutatedOwner(base);
  const startedAt = Date.now();
  const result = invokeOwner({
    script: owner,
    root: base,
    evidence,
    suite: 'shared-preflight',
    stage: 'install',
    deadline: 250,
    cleanupDeadline: 250,
    args: [workloads.sleeper],
  });
  assert.notEqual(result.status, 0);
  assert.ok(Date.now() - startedAt < 5_000);
  const receipt = JSON.parse(readFileSync(join(evidence, 'process-owner', 'install.json'), 'utf8'));
  assert.equal(receipt.timedOut, true);
  assert.equal(receipt.directExitCode, 124);
  assert.equal(receipt.activeAfterCleanup, 0);
  await waitForGone(receipt.directProcessId);
});

windowsTest('owner watchdog closes the Job Object when its native accounting query hangs', async () => {
  const base = root();
  const workloads = writeWorkloads(base);
  const evidence = join(base, 'evidence');
  const pidPath = join(base, 'query-hang-descendant.pid');
  const owner = mutatedOwner(base, { queryHang: true });
  const result = invokeOwner({
    script: owner,
    root: base,
    evidence,
    suite: 'shared-preflight',
    stage: 'install',
    deadline: 250,
    cleanupDeadline: 250,
    args: [workloads.spawnLeak, pidPath, workloads.sleeper, 'pass'],
  });
  assert.notEqual(result.status, 0);
  assert.notEqual(result.error?.code, 'ETIMEDOUT');
  assert.equal(existsSync(join(evidence, 'process-owner', 'install.intent.json')), true);
  assert.equal(existsSync(join(evidence, 'process-owner', 'install.json')), false);
  await waitForGone(Number(readFileSync(pidPath, 'utf8')));
});

windowsTest('abrupt owner cancellation closes the Job Object and the same finalizer blocks receipt', async () => {
  const base = root();
  const workloads = writeWorkloads(base);
  const evidence = join(base, 'evidence');
  const pidPath = join(base, 'cancelled-direct.pid');
  const invocation = ownerInvocation({
    root: base,
    evidence,
    suite: 'shared-preflight',
    stage: 'install',
    deadline: 600_000,
    args: [workloads.selfPidSleeper, pidPath],
  });
  const owner = spawn('pwsh', invocation.args, { ...invocation.options, stdio: 'ignore' });
  const ownerRecord = trackChild(owner);
  await waitForFile(pidPath);
  const directPid = Number(readFileSync(pidPath, 'utf8'));
  owner.kill('SIGKILL');
  await waitForChildClose(ownerRecord);
  await waitForGone(directPid);
  assert.equal(existsSync(join(evidence, 'process-owner', 'install.intent.json')), true);
  assert.equal(existsSync(join(evidence, 'process-owner', 'install.json')), false);

  const output = join(evidence, 'windows-cell-process-cleanup.json');
  const finalized = spawnSync(
    process.execPath,
    [productionFinalizer, '--suite', 'shared-preflight', '--commit', commit, '--evidence-directory', evidence, '--output', output],
    {
      cwd: repositoryRoot,
      env: { ...process.env, SAPILUME_ALLOW_WINDOWS_CI: '1' },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15_000,
    },
  );
  assert.notEqual(finalized.status, 0);
  assert.equal(existsSync(output), false);
});

windowsTest('finalizes the exact real clean-owner count for the shared-preflight manifest', () => {
  const base = root();
  const workloads = writeWorkloads(base);
  const evidence = join(base, 'evidence');
  for (const [stage, deadline] of [
    ['install', 600_000],
    ['preflight', 2_700_000],
  ]) {
    const result = invokeOwner({
      root: base,
      evidence,
      suite: 'shared-preflight',
      stage,
      deadline,
      args: [workloads.success],
    });
    assert.equal(result.status, 0, result.stderr);
  }
  const output = join(evidence, 'windows-cell-process-cleanup.json');
  const result = spawnSync(
    process.execPath,
    [productionFinalizer, '--suite', 'shared-preflight', '--commit', commit, '--evidence-directory', evidence, '--output', output],
    {
      cwd: repositoryRoot,
      env: { ...process.env, SAPILUME_ALLOW_WINDOWS_CI: '1' },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15_000,
    },
  );
  assert.equal(result.status, 0, result.stderr);
  const receipt = JSON.parse(readFileSync(output, 'utf8'));
  assert.equal(receipt.processOwnerReceiptCount, 2);
  assert.equal(receipt.activeProcessCount, 0);
  assert.equal(receipt.requiredStagesComplete, true);
});
