import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { withForeignNode } from './node-toolchain-test-helper.mjs';
import { runPnpmVersion } from './check-node-runtime-version.mjs';
import { PNPM_VERSION } from './node-toolchain-contract.mjs';

const repoRoot = resolve(import.meta.dirname, '..');
const checker = join(repoRoot, 'scripts/check-node-runtime-version.mjs');

test('rejects a foreign executable path even when its Node version is exact', () => {
  const result = withForeignNode((foreignNode) => spawnSync(foreignNode, [checker], { cwd: repoRoot, encoding: 'utf8' }));

  assert.notEqual(result.status, 0);
  assert.match(`${result.stderr}${result.stdout}`, /must be executed by the published Node runtime/u);
});

for (const [name, body, expected] of [
  ['exact version', `process.stdout.write(${JSON.stringify(`${PNPM_VERSION}\n`)});`, null],
  ['hang', 'setInterval(() => {}, 1000);', /exceeded 10 seconds/u],
  ['output overflow', "process.stdout.write('x'.repeat(65537)); setInterval(() => {}, 1000);", /exceeded 64 KiB/u],
  ['wrong version', "process.stdout.write('0.0.0\\n');", /exact version/u],
  [
    'network request',
    "await new Promise((resolve) => { import('node:http').then(({get}) => " +
      "get(process.env.HTTP_PROXY, (res) => { res.resume(); res.on('end', resolve); })); " +
      '}); process.stdout.write(' +
      JSON.stringify(`${PNPM_VERSION}\n`) +
      ');',
    /attempted network access/u,
  ],
]) {
  test(`Windows pnpm self-check handles ${name} and releases its child and sentinel`, { skip: process.platform !== 'win32', timeout: 15_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-pnpm-version-'));
    const entry = join(root, 'fixture.mjs');
    const identity = join(root, 'identity.json');
    try {
      const identityScript = [
        "import {writeFileSync} from 'node:fs';",
        `writeFileSync(${JSON.stringify(identity)}, JSON.stringify({pid:process.pid, proxy:process.env.HTTP_PROXY}));`,
        body,
      ].join('\n');
      writeFileSync(entry, identityScript);
      if (expected === null) await runPnpmVersion(process.execPath, entry);
      else await assert.rejects(runPnpmVersion(process.execPath, entry), expected);
      const observed = JSON.parse(readFileSync(identity, 'utf8'));
      assert.throws(() => process.kill(observed.pid, 0), { code: 'ESRCH' });
      const address = new URL(observed.proxy);
      await new Promise((resolveClosed, rejectOpen) => {
        const socket = connect({ host: address.hostname, port: Number(address.port) });
        let failure;
        const deadline = setTimeout(() => {
          failure = new Error('sentinel closure probe timed out');
          socket.destroy();
        }, 1_000);
        socket.once('connect', () => {
          failure = new Error('pnpm network sentinel remained open');
          socket.destroy();
        });
        socket.once('error', (error) => {
          if (error.code !== 'ECONNREFUSED') failure = error;
        });
        socket.once('close', () => {
          clearTimeout(deadline);
          if (failure !== undefined) rejectOpen(failure);
          else resolveClosed();
        });
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('Windows pnpm self-check reports spawn failure after close', { skip: process.platform !== 'win32', timeout: 5_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-pnpm-missing-'));
  try {
    await assert.rejects(runPnpmVersion(join(root, 'missing.exe'), join(root, 'missing.mjs')), { code: 'ENOENT' });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
