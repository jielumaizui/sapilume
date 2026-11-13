import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

// These cases exercise the actual entrypoints and runtime on POSIX. Windows
// process ownership and cleanup receipts have their own native test suite.
test('portable and restore gates propagate every prerequisite failure without starting later work', { skip: process.platform === 'win32' }, (context) => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-gate-entrypoints-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const preload = join(root, 'child-outcomes.mjs');
  writeFileSync(
    preload,
    `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const calls = [];
    cp.spawnSync = (executable, args) => {
      const preflight = args.length === 1 && args[0].endsWith('/scripts/check-node-runtime-version.mjs');
      const scenario = process.env.SAPILUME_GATE_ENTRY_SCENARIO;
      calls.push({ args, preflight });
      if (preflight && scenario === 'throw') throw new Error('injected prerequisite error');
      if (preflight && scenario === 'timeout') return { status: null, signal: 'SIGTERM', error: new Error('injected prerequisite timeout') };
      if (preflight && scenario === 'signal') return { status: null, signal: 'SIGTERM' };
      return { status: (preflight && scenario === 'preflight-fail') || (!preflight && scenario === 'downstream-fail') ? 1 : 0, signal: null };
    };
    syncBuiltinESMExports();
    process.on('exit', () => process.stdout.write('CALLS ' + JSON.stringify(calls) + '\\n'));
  `,
  );
  for (const gate of ['p2-portable-gate.mjs', 'p2-restore-gate.mjs']) {
    for (const mode of ['test', 'performance']) {
      for (const scenario of ['preflight-fail', 'downstream-fail', 'throw', 'timeout', 'success', 'signal']) {
        const result = spawnSync(process.execPath, ['--import', preload, resolve('scripts', gate), mode], {
          encoding: 'utf8',
          timeout: 10_000,
          env: { ...process.env, SAPILUME_GATE_ENTRY_SCENARIO: scenario },
        });
        const label = `${gate}/${mode}/${scenario}`;
        assert.equal(result.error, undefined, label);
        assert.equal(result.status, scenario === 'success' ? 0 : 1, `${label}: ${result.stderr}`);
        const calls = JSON.parse(
          result.stdout
            .split('\n')
            .find((line) => line.startsWith('CALLS '))
            .slice(6),
        );
        assert.equal(calls[0]?.preflight, true, label);
        if (scenario === 'success') {
          assert.equal(calls.length, mode === 'test' ? 9 : gate === 'p2-portable-gate.mjs' ? 4 : 3, label);
          if (mode === 'test') {
            const coreCalls = calls.filter(({ args }) => args.includes('@sapilume/core') && args.includes('vitest') && args.includes('run'));
            assert.equal(coreCalls.length, 1, label);
            for (const path of ['src/composition/portable-archive-semantic.test.ts', 'src/composition/portable-archive-metadata-only.test.ts']) {
              assert.equal(coreCalls[0].args.filter((argument) => argument === path).length, 1, `${label}: ${path}`);
            }
          }
        } else assert.equal(calls.length, scenario === 'downstream-fail' ? 2 : 1, label);
      }
    }
  }
});

test('the upper performance gate receives a real failed prerequisite child through each repaired entrypoint', {
  skip: process.platform === 'win32',
}, (context) => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume gate propagation-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const preload = join(root, 'failed-child.mjs');
  writeFileSync(
    preload,
    `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const original = cp.spawnSync;
    const target = process.env.SAPILUME_GATE_ENTRY_TARGET;
    const inTarget = process.argv[1].endsWith('/' + target);
    const calls = [];
    cp.spawnSync = (executable, args, options) => {
      calls.push(args);
      if (inTarget) {
        if (!args[0].endsWith('/scripts/check-node-runtime-version.mjs')) throw new Error('unexpected downstream work');
        return original(executable, ['--eval', 'process.exitCode = 7'], { ...options, env: { ...options.env, NODE_OPTIONS: '' } });
      }
      if (args[0].endsWith('/' + target)) return original(executable, args, options);
      return { status: 0, signal: null };
    };
    syncBuiltinESMExports();
    process.on('exit', () => process.stdout.write('PROPAGATION ' + JSON.stringify({ inTarget, calls }) + '\\n'));
  `,
  );
  for (const target of ['p2-portable-gate.mjs', 'p2-restore-gate.mjs']) {
    const result = spawnSync(process.execPath, [resolve('scripts/p2-platform-reliability-gate.mjs'), 'performance'], {
      encoding: 'utf8',
      timeout: 10_000,
      env: { ...process.env, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`, SAPILUME_GATE_ENTRY_TARGET: target },
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1, result.stderr);
    const receipts = result.stdout
      .split('\n')
      .filter((line) => line.startsWith('PROPAGATION '))
      .map((line) => JSON.parse(line.slice(12)));
    const child = receipts.find((receipt) => receipt.inTarget);
    const parent = receipts.find((receipt) => !receipt.inTarget);
    assert.equal(child.calls.length, 1);
    assert.ok(child.calls[0][0].endsWith('/scripts/check-node-runtime-version.mjs'));
    assert.ok(parent.calls.at(-1)[0].endsWith('/' + target));
  }
});
