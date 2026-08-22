import assert from 'node:assert/strict';
import test from 'node:test';

import { nodeGypNpmConfigPath, nodeGypShim, pathDelimiter, prependExecutableDirectory, windowsRunnerArchitecture } from './process-platform-contract.mjs';

test('uses the target platform PATH grammar without a POSIX fallback on Windows', () => {
  assert.equal(pathDelimiter('win32'), ';');
  assert.equal(prependExecutableDirectory('C:\\runtime', 'C:\\runner', 'win32'), 'C:\\runtime;C:\\runner');
  assert.equal(prependExecutableDirectory('/runtime', '/runner', 'darwin'), '/runtime:/runner');
});

test('binds each stable Windows runner label to exactly one runtime architecture', () => {
  assert.equal(windowsRunnerArchitecture('windows-2022'), 'x64');
  assert.equal(windowsRunnerArchitecture('windows-11-arm'), 'arm64');
  assert.throws(() => windowsRunnerArchitecture('windows-latest'), /unsupported Windows runner/u);
});

test('publishes a native command shim for the selected platform', () => {
  const windows = nodeGypShim('win32', 'C:\\runtime\\node.exe', 'C:\\pnpm\\node-gyp.js');
  assert.equal(windows.filename, 'node-gyp.cmd');
  assert.equal(windows.bytes.toString('utf8'), '@echo off\r\n"C:\\runtime\\node.exe" "C:\\pnpm\\node-gyp.js" %*\r\n');
  assert.throws(() => nodeGypShim('win32', 'C:\\unsafe%PATH%\\node.exe', 'C:\\pnpm\\node-gyp.js'), /not safely representable/u);

  const posix = nodeGypShim('darwin', '/runtime/node', '/pnpm/node-gyp.js');
  assert.equal(posix.filename, 'node-gyp');
  assert.match(posix.bytes.toString('utf8'), /^#!\/bin\/sh\nexec /u);
});

test('gives npm the launch form required by each platform', () => {
  assert.equal(nodeGypNpmConfigPath('win32', 'C:\\shim\\node-gyp.cmd', 'C:\\pnpm\\node-gyp.js'), 'C:\\pnpm\\node-gyp.js');
  assert.equal(nodeGypNpmConfigPath('darwin', '/shim/node-gyp', '/pnpm/node-gyp.js'), '/shim/node-gyp');
  assert.throws(() => nodeGypNpmConfigPath('linux', '', '/pnpm/node-gyp.js'), /launch path is invalid/u);
});
