import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { GeneratedDirectoryPublicationRecoveryRequiredError, replaceGeneratedDirectory } from './publish-generated-directory.mjs';

const moduleUrl = new URL('./publish-generated-directory.mjs', import.meta.url).href;

if (process.platform === 'win32') {
  test('preserves publication and lock release failures together', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-publication-release-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const staging = join(root, 'staging');
    const destination = join(root, 'current');
    mkdirSync(staging);
    const publicationFailure = new Error('publication failed');
    assert.throws(
      () =>
        replaceGeneratedDirectory(staging, destination, join(root, 'backup'), {
          rename: () => {
            rmSync(`${destination}.publish-lock`, { recursive: true });
            throw publicationFailure;
          },
        }),
      (error) => {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.errors.length, 2);
        assert.equal(error.errors[0], publicationFailure);
        assert.equal(error.errors[1].code, 'ENOENT');
        return true;
      },
    );
    assert.equal(existsSync(staging), true);
  });
}

function childSettlement(child) {
  return new Promise((resolve, reject) => {
    let failure;
    child.once('error', (error) => {
      failure = error;
    });
    child.once('close', (code, signal) => (failure === undefined ? resolve({ code, signal }) : reject(failure)));
  });
}

async function waitForChildSettlement(settlement, label, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      settlement,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not close`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test('preserves the previous generation and both errors when publish and restore fail', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-generated-publication-double-failure-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const staging = join(root, 'staging');
  const destination = join(root, 'current');
  const backup = join(root, 'backup');
  mkdirSync(staging);
  mkdirSync(destination);
  writeFileSync(join(staging, 'value'), 'new');
  writeFileSync(join(destination, 'value'), 'old');
  const publishError = new Error('publish failed');
  const restoreError = new Error('restore failed');

  assert.throws(
    () =>
      replaceGeneratedDirectory(staging, destination, backup, {
        rename(source, target) {
          if (source === staging && target === destination) throw publishError;
          if (source === backup && target === destination) throw restoreError;
          renameSync(source, target);
        },
      }),
    (error) => {
      assert.ok(error instanceof GeneratedDirectoryPublicationRecoveryRequiredError);
      assert.deepEqual(error.errors, [publishError, restoreError]);
      assert.deepEqual(error.recovery, {
        owner: 'GENERATED_DIRECTORY_PUBLICATION_RECOVERY',
        destination,
        backup,
      });
      return true;
    },
  );
  assert.equal(existsSync(destination), false);
  assert.equal(readFileSync(join(backup, 'value'), 'utf8'), 'old');
  assert.equal(readFileSync(join(staging, 'value'), 'utf8'), 'new');
});

test('restores the previous generation after a publish failure', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-generated-publication-recovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const staging = join(root, 'staging');
  const destination = join(root, 'current');
  const backup = join(root, 'backup');
  mkdirSync(staging);
  mkdirSync(destination);
  writeFileSync(join(staging, 'value'), 'new');
  writeFileSync(join(destination, 'value'), 'old');
  const publishError = new Error('publish failed');

  assert.throws(
    () =>
      replaceGeneratedDirectory(staging, destination, backup, {
        rename(source, target) {
          if (source === staging && target === destination) throw publishError;
          renameSync(source, target);
        },
      }),
    (error) => error === publishError,
  );
  assert.equal(readFileSync(join(destination, 'value'), 'utf8'), 'old');
  assert.equal(existsSync(backup), false);
});

test('removes the previous-generation backup only after a successful publish', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-generated-publication-success-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const staging = join(root, 'staging');
  const destination = join(root, 'current');
  const backup = join(root, 'backup');
  mkdirSync(staging);
  mkdirSync(destination);
  writeFileSync(join(staging, 'value'), 'new');
  writeFileSync(join(destination, 'value'), 'old');

  replaceGeneratedDirectory(staging, destination, backup);

  assert.equal(readFileSync(join(destination, 'value'), 'utf8'), 'new');
  assert.equal(existsSync(backup), false);
});

test('build callers do not reclaim a recovery-owned previous generation', () => {
  for (const caller of ['./build-development-executable-generation.mjs', './build-stable-runtime-generation.mjs']) {
    const source = readFileSync(new URL(caller, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /rmSync\(previousRoot/u);
  }
});

test('captures an immediate non-zero child exit without losing settlement', async () => {
  const child = spawn(process.execPath, ['--input-type=module', '--eval', 'process.exit(7)'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15_000,
    killSignal: 'SIGKILL',
  });
  const settlement = childSettlement(child);

  assert.deepEqual(await waitForChildSettlement(settlement, 'immediate-exit child', 15_000), { code: 7, signal: null });
});

test('captures a child spawn error without losing settlement', async () => {
  const child = spawn(join(tmpdir(), `sapilume-missing-executable-${process.pid}`), [], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const settlement = childSettlement(child);

  await assert.rejects(waitForChildSettlement(settlement, 'missing-executable child', 15_000), { code: 'ENOENT' });
});

test('waits for the destination publication lock before replacing a generation', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-generated-publication-'));
  let child;
  let settlement;
  t.after(async () => {
    const failures = [];
    if (child !== undefined && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch (error) {
        failures.push(error);
      }
    }
    if (settlement !== undefined) {
      try {
        await waitForChildSettlement(settlement, 'generated publication child', 2_000);
      } catch (error) {
        failures.push(error);
      }
    }
    try {
      rmSync(root, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
    if (failures.length > 0) throw new AggregateError(failures, 'generated publication child cleanup failed');
  });
  const staging = join(root, 'staging');
  const destination = join(root, 'current');
  const backup = join(root, 'backup');
  const lock = `${destination}.publish-lock`;
  mkdirSync(staging);
  mkdirSync(destination);
  mkdirSync(lock);
  writeFileSync(join(staging, 'value'), 'new');
  writeFileSync(join(destination, 'value'), 'old');
  const program = [
    "import { writeSync } from 'node:fs';",
    `import { replaceGeneratedDirectory } from ${JSON.stringify(moduleUrl)};`,
    'const realWait = Atomics.wait;',
    'let signalled = false;',
    'Atomics.wait = (...args) => {',
    "  if (!signalled) { signalled = true; writeSync(1, 'LOCK_WAIT\\n'); }",
    '  return realWait(...args);',
    '};',
    `replaceGeneratedDirectory(${JSON.stringify(staging)}, ${JSON.stringify(destination)}, ${JSON.stringify(backup)});`,
  ].join('\n');
  child = spawn(process.execPath, ['--input-type=module', '--eval', program], {
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15_000,
    killSignal: 'SIGKILL',
  });
  settlement = childSettlement(child);
  child.stderr.resume();
  let onData;
  const waiting = new Promise((resolve, reject) => {
    let received = '';
    onData = (chunk) => {
      received += chunk.toString('utf8');
      if (!'LOCK_WAIT\n'.startsWith(received)) reject(new Error('unexpected publication wait signal'));
      else if (received === 'LOCK_WAIT\n') resolve();
    };
    child.stdout.on('data', onData);
  });
  try {
    await Promise.race([
      waiting,
      settlement.then((result) => {
        throw new Error(`publisher closed before waiting: ${JSON.stringify(result)}`);
      }),
    ]);
    assert.equal(readFileSync(join(destination, 'value'), 'utf8'), 'old');
    assert.equal(readFileSync(join(staging, 'value'), 'utf8'), 'new');
    assert.equal(existsSync(backup), false);
  } finally {
    child.stdout.off('data', onData);
    child.stdout.resume();
  }
  rmSync(lock, { recursive: true });
  assert.deepEqual(await waitForChildSettlement(settlement, 'generated publication child', 15_000), { code: 0, signal: null });
  assert.equal(readFileSync(join(destination, 'value'), 'utf8'), 'new');
});
