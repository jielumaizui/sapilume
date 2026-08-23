import assert from 'node:assert/strict';
import test from 'node:test';

import {
  nodeGypNpmConfigPath,
  nodeGypShim,
  pathDelimiter,
  pnpmShim,
  prependExecutableDirectory,
  windowsRunnerArchitecture,
} from './process-platform-contract.mjs';

test('uses the target platform PATH grammar without a POSIX fallback on Windows', () => {
  assert.equal(pathDelimiter('win32'), ';');
  assert.equal(prependExecutableDirectory('C:\\runtime', 'C:\\runner', 'win32'), 'C:\\runtime;C:\\runner');
  assert.equal(prependExecutableDirectory('/runtime', '/runner', 'darwin'), '/runtime:/runner');
});

test('binds only the supported Windows x64 runner label', () => {
  assert.equal(windowsRunnerArchitecture('windows-2022'), 'x64');
  assert.throws(() => windowsRunnerArchitecture('windows-11-arm'), /unsupported Windows runner/u);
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

test('publishes the exact pnpm entrypoint for descendant package scripts', () => {
  const windows = pnpmShim('win32', 'C:\\runtime\\node.exe', 'C:\\pnpm\\pnpm.cjs');
  assert.equal(windows.filename, 'pnpm.cmd');
  assert.equal(windows.bytes.toString('utf8'), '@echo off\r\n"C:\\runtime\\node.exe" "C:\\pnpm\\pnpm.cjs" %*\r\n');
  const posix = pnpmShim('darwin', '/runtime/node', '/pnpm/pnpm.cjs');
  assert.equal(posix.filename, 'pnpm');
  assert.match(posix.bytes.toString('utf8'), /exec '\/runtime\/node' '\/pnpm\/pnpm\.cjs' "\$@"/u);
});

test('gives npm the launch form required by each platform', () => {
  assert.equal(nodeGypNpmConfigPath('win32', 'C:\\shim\\node-gyp.cmd', 'C:\\pnpm\\node-gyp.js'), 'C:\\pnpm\\node-gyp.js');
  assert.equal(nodeGypNpmConfigPath('darwin', '/shim/node-gyp', '/pnpm/node-gyp.js'), '/shim/node-gyp');
  assert.throws(() => nodeGypNpmConfigPath('linux', '', '/pnpm/node-gyp.js'), /launch path is invalid/u);
});
