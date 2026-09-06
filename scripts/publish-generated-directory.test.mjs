import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { GeneratedDirectoryPublicationRecoveryRequiredError, replaceGeneratedDirectory } from './publish-generated-directory.mjs';

const moduleUrl = new URL('./publish-generated-directory.mjs', import.meta.url).href;

function childSettlement(child) {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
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
  });
  const settlement = childSettlement(child);

  assert.deepEqual(await settlement, { code: 7, signal: null });
});

test('captures a child spawn error without losing settlement', async () => {
  const child = spawn(join(tmpdir(), `sapilume-missing-executable-${process.pid}`), [], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const settlement = childSettlement(child);

  await assert.rejects(settlement, { code: 'ENOENT' });
});

test('waits for the destination publication lock before replacing a generation', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-generated-publication-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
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
    `import { replaceGeneratedDirectory } from ${JSON.stringify(moduleUrl)};`,
    `replaceGeneratedDirectory(${JSON.stringify(staging)}, ${JSON.stringify(destination)}, ${JSON.stringify(backup)});`,
  ].join('\n');
  const child = spawn(process.execPath, ['--input-type=module', '--eval', program], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const settlement = childSettlement(child);
  await new Promise((resolve) => setTimeout(resolve, 100));
  rmSync(lock, { recursive: true });
  assert.deepEqual(await settlement, { code: 0, signal: null });
  assert.equal(readFileSync(join(destination, 'value'), 'utf8'), 'new');
});
