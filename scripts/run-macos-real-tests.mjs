import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const authorizationVariable = 'SAPILUME_ALLOW_MACOS_REAL_TESTS';
if (process.platform !== 'darwin') {
  throw new Error('test:macos-real is supported only on macOS');
}
if (process.env[authorizationVariable] !== '1') {
  throw new Error(
    `real macOS integration is opt-in; review its Keychain/launchd scope, then rerun with ${authorizationVariable}=1`,
  );
}

const uid = process.getuid?.() ?? 501;
const runId = `${Date.now().toString(36)}${randomUUID().slice(0, 8)}`.toLowerCase();
const tempPrefix = 'sapilume-macos-real-';
const tempRoot = mkdtempSync(join(tmpdir(), tempPrefix));
const keychainPath = join(tempRoot, 'isolated-test.keychain-db');
const launchdLabel = `com.sapilume.core.test.${runId}`;
const launchdTarget = `gui/${uid}/${launchdLabel}`;

function cleanStaleTempRoots() {
  for (const entry of readdirSync(tmpdir())) {
    if (!entry.startsWith(tempPrefix)) continue;
    const target = resolve(tmpdir(), entry);
    if (resolve(target, '..') !== resolve(tmpdir())) continue;
    if (target === tempRoot) continue;
    rmSync(target, { recursive: true, force: true });
  }
}

function cleanup() {
  spawnSync('launchctl', ['bootout', launchdTarget], { stdio: 'ignore' });
  spawnSync('/usr/bin/security', ['delete-keychain', keychainPath], { stdio: 'ignore' });
  rmSync(tempRoot, { recursive: true, force: true });
}

cleanStaleTempRoots();
console.log('Authorized real macOS integration scope:');
console.log(`- dedicated temporary Keychain: ${keychainPath}`);
console.log(`- launchd domain and exact label: ${launchdTarget}`);
console.log(`- temporary plist, process and logs: ${tempRoot}`);
console.log('- login Keychain, production labels and current Sapilume data are not targets');

let child;
const signalHandlers = new Map([
  ['SIGINT', 130],
  ['SIGTERM', 143],
]);
for (const [signal, exitCode] of signalHandlers) {
  process.once(signal, () => {
    child?.kill(signal);
    cleanup();
    process.exit(exitCode);
  });
}

try {
  child = spawn(
    'pnpm',
    [
      '--filter',
      '@sapilume/core',
      'exec',
      'vitest',
      'run',
      '--config',
      'vitest.macos-real.config.ts',
    ],
    {
      cwd: resolve(import.meta.dirname, '..'),
      env: {
        ...process.env,
        SAPILUME_MACOS_REAL_TESTS: '1',
        SAPILUME_MACOS_REAL_TEMP_ROOT: tempRoot,
        SAPILUME_MACOS_REAL_KEYCHAIN: keychainPath,
        SAPILUME_MACOS_REAL_LAUNCHD_LABEL: launchdLabel,
      },
      stdio: 'inherit',
    },
  );
  const exitCode = await new Promise((resolveExit, rejectExit) => {
    child.once('error', rejectExit);
    child.once('exit', (code, signal) => {
      resolveExit(code ?? (signal === null ? 1 : 128));
    });
  });
  if (exitCode !== 0) process.exitCode = exitCode;
} finally {
  cleanup();
}
