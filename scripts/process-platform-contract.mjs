import { delimiter } from 'node:path';

function fail(message) {
  throw new Error(`PROCESS_PLATFORM_CONTRACT_FAILED: ${message}`);
}

export function pathDelimiter(platform = process.platform) {
  if (platform === 'win32') return ';';
  if (platform === process.platform) return delimiter;
  return ':';
}

export function prependExecutableDirectory(directory, currentPath = '', platform = process.platform) {
  if (directory.length === 0 || directory.includes('\0')) fail('executable directory is invalid');
  return currentPath.length === 0 ? directory : `${directory}${pathDelimiter(platform)}${currentPath}`;
}

export function windowsRunnerArchitecture(runner) {
  if (runner === 'windows-2022') return 'x64';
  if (runner === 'windows-11-arm') return 'arm64';
  fail(`unsupported Windows runner: ${runner}`);
}

function quotedWindowsCommandArgument(value) {
  if (value.length === 0 || /[\r\n"%]/u.test(value)) fail('Windows command path is not safely representable');
  return `"${value}"`;
}

export function nodeGypShim(platform, nodeExecutable, nodeGypEntrypoint) {
  if (platform === 'win32') {
    return Object.freeze({
      filename: 'node-gyp.cmd',
      bytes: Buffer.from(`@echo off\r\n${quotedWindowsCommandArgument(nodeExecutable)} ${quotedWindowsCommandArgument(nodeGypEntrypoint)} %*\r\n`, 'utf8'),
    });
  }
  const shellQuote = (value) => `'${value.replaceAll("'", "'\"'\"'")}'`;
  return Object.freeze({
    filename: 'node-gyp',
    bytes: Buffer.from(`#!/bin/sh\nexec ${shellQuote(nodeExecutable)} ${shellQuote(nodeGypEntrypoint)} "$@"\n`, 'utf8'),
  });
}

export function pnpmShim(platform, nodeExecutable, pnpmEntrypoint) {
  if (platform === 'win32') {
    return Object.freeze({
      filename: 'pnpm.cmd',
      bytes: Buffer.from(`@echo off\r\n${quotedWindowsCommandArgument(nodeExecutable)} ${quotedWindowsCommandArgument(pnpmEntrypoint)} %*\r\n`, 'utf8'),
    });
  }
  const shellQuote = (value) => `'${value.replaceAll("'", "'\"'\"'")}'`;
  return Object.freeze({
    filename: 'pnpm',
    bytes: Buffer.from(`#!/bin/sh\nexec ${shellQuote(nodeExecutable)} ${shellQuote(pnpmEntrypoint)} "$@"\n`, 'utf8'),
  });
}

export function nodeGypNpmConfigPath(platform, shimPath, nodeGypEntrypoint) {
  if (shimPath.length === 0 || nodeGypEntrypoint.length === 0) fail('node-gyp launch path is invalid');
  return platform === 'win32' ? nodeGypEntrypoint : shimPath;
}
