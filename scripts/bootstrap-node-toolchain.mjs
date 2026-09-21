import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  closeSync,
  chmodSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  NODE_VERSION,
  PNPM_ARTIFACT,
  PNPM_VERSION,
  nodeArtifactFor,
  pnpmToolFileModeClass,
  runtimeNodeRelativePath,
  toolchainInventoryBytes,
  toolchainDirectoryName,
} from './node-toolchain-contract.mjs';
import { approvedRegularArtifact, extractNodeSelection, extractTarSelection, sha256File, tarEntries, validatedNodeArchive } from './node-toolchain-archive.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TOOLCHAINS_ROOT = join(REPO_ROOT, '.sapilume-toolchains');
function fail(message) {
  throw new Error(`NODE_TOOLCHAIN_BOOTSTRAP_FAILED: ${message}`);
}

function checkedCommand(commandName, argumentsList) {
  const result = spawnSync(commandName, argumentsList, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024,
    ...(process.platform === 'win32' ? { timeout: 10_000, windowsHide: true } : {}),
  });
  if (result.error !== undefined || result.status !== 0) {
    fail(`published runtime check failed: ${result.error?.message ?? result.stderr.trim()}`);
  }
  return result.stdout;
}

function parseArguments(argv) {
  if (argv.length !== 4 || argv[0] !== '--archive' || argv[2] !== '--pnpm-archive') {
    fail('usage: --archive <explicit-node-path> --pnpm-archive <explicit-pnpm-path>');
  }
  return { nodeArchive: argv[1], pnpmArchive: argv[3] };
}

function validatePnpmArchive(path) {
  const entries = tarEntries(path, 'z', fail);
  if (entries.length !== 1089 || entries.some((entry) => entry.type !== '-' || !entry.name.startsWith('package/'))) {
    fail('pnpm archive metadata does not match the approved regular-file contract');
  }
  const selected = entries
    .map((entry) => entry.name)
    .filter((name) => name === 'package/package.json' || name.startsWith('package/bin/') || name.startsWith('package/dist/'));
  if (selected.length !== 1087 || !selected.includes('package/bin/pnpm.cjs') || !selected.includes('package/dist/pnpm.cjs')) {
    fail('pnpm archive selection does not match the approved contract');
  }
  return selected;
}

function assertPrivateDirectory(path) {
  if (!existsSync(path)) mkdirSync(path, { mode: 0o700 });
  const entry = lstatSync(path, { bigint: true });
  if (!entry.isDirectory() || entry.isSymbolicLink() || (process.platform !== 'win32' && entry.uid !== BigInt(process.getuid?.() ?? -1))) {
    fail('toolchain directory is not an owned regular directory');
  }
  return realpathSync.native(path);
}

function assertInside(child, parent) {
  if (relative(parent, child).startsWith(`..${sep}`) || relative(parent, child) === '..') {
    fail('toolchain path escaped its owned staging root');
  }
}

function createDirectory(path, root) {
  assertInside(path, root);
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const entry = lstatSync(path);
  if (!entry.isDirectory() || entry.isSymbolicLink()) fail('staging directory is not safe');
}

function removeOwnedStagingDirectory(path, root) {
  assertInside(path, root);
  const entry = lstatSync(path, { bigint: true });
  if (!entry.isDirectory() || entry.isSymbolicLink()) fail('staging cleanup target is not an owned directory');
  rmSync(path, { recursive: true, force: false, maxRetries: 5, retryDelay: 100 });
}

function copyRegularFileNoFollow(source, destination, mode) {
  const before = lstatSync(source, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink()) fail('archive extraction produced a non-regular file');
  const input = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW);
  let output;
  const failures = [];
  try {
    output = openSync(destination, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const read = readSync(input, buffer);
      if (read === 0) break;
      let written = 0;
      while (written < read) {
        const bytes = writeSync(output, buffer, written, read - written);
        if (bytes === 0) fail('toolchain file copy made no progress');
        written += bytes;
      }
    }
    chmodSync(destination, mode);
    fsyncSync(output);
  } catch (error) {
    failures.push(error);
    throw error;
  } finally {
    for (const descriptor of [input, output]) {
      if (descriptor === undefined) continue;
      try {
        closeSync(descriptor);
      } catch (error) {
        if (process.platform !== 'win32') throw error;
        failures.push(error);
      }
    }
    if (failures.length > 1) throw new AggregateError(failures, 'toolchain copy failed and file handles could not be closed');
    if (failures.length === 1) throw failures[0];
  }
  const after = lstatSync(source, { bigint: true });
  if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size) {
    fail('archive extraction changed while its selected file was copied');
  }
}

function fileDescriptor(path, modeClass) {
  const entry = lstatSync(path, { bigint: true });
  if (!entry.isFile() || entry.isSymbolicLink()) fail('published toolchain contains a non-regular file');
  return { bytes: Number(entry.size), modeClass, sha256: sha256File(path) };
}

function writeRegular(path, bytes, mode) {
  const descriptor = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
  const failures = [];
  try {
    writeSync(descriptor, bytes);
    fsyncSync(descriptor);
  } catch (error) {
    failures.push(error);
    throw error;
  } finally {
    try {
      closeSync(descriptor);
    } catch (error) {
      if (process.platform === 'win32' && failures.length > 0) throw new AggregateError([...failures, error], 'toolchain write and close failed');
      throw error;
    }
  }
}

function fsyncDirectory(path) {
  // Windows does not expose directory handles compatible with fs.fsyncSync.
  // File fsync + same-volume rename remains the strongest Node filesystem seam.
  if (process.platform === 'win32') return;
  const descriptor = openSync(path, constants.O_RDONLY);
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function main() {
  const { nodeArchive: requestedNodeArchive, pnpmArchive: requestedPnpmArchive } = parseArguments(process.argv.slice(2));
  const artifact = nodeArtifactFor(process.platform, process.arch);
  const nodeArchive = approvedRegularArtifact(requestedNodeArchive, artifact, fail);
  const pnpmArchive = approvedRegularArtifact(requestedPnpmArchive, PNPM_ARTIFACT, fail);
  const node = validatedNodeArchive(nodeArchive, artifact, fail);
  const pnpm = validatePnpmArchive(pnpmArchive);
  const root = assertPrivateDirectory(TOOLCHAINS_ROOT);
  const target = join(root, toolchainDirectoryName(process.platform, process.arch));
  if (existsSync(target)) fail('approved toolchain target already exists; run its self-check instead');
  const staging = join(root, `staging-${randomUUID()}`);
  let published = false;
  try {
    createDirectory(staging, root);
    const extracted = join(staging, 'extracted');
    createDirectory(extracted, staging);
    extractNodeSelection(nodeArchive, node, [node.executable], extracted, fail);
    extractTarSelection(pnpmArchive, 'z', pnpm, extracted, fail);
    const runtimeRelativePath = runtimeNodeRelativePath(process.platform);
    const runtimePath = join(staging, runtimeRelativePath);
    const runtimeDirectory = dirname(runtimePath);
    const pnpmDirectory = join(staging, 'pnpm');
    createDirectory(runtimeDirectory, staging);
    createDirectory(pnpmDirectory, staging);
    copyRegularFileNoFollow(join(extracted, node.executable), runtimePath, 0o755);
    const pnpmFiles = pnpm
      .sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)))
      .map((entry) => {
        const relativePath = entry.slice('package/'.length);
        const destination = join(staging, 'pnpm', relativePath);
        const modeClass = pnpmToolFileModeClass(relativePath, process.platform);
        createDirectory(dirname(destination), staging);
        copyRegularFileNoFollow(join(extracted, entry), destination, modeClass === 'EXECUTABLE_0755' ? 0o755 : 0o644);
        return { path: `pnpm/${relativePath}`, ...fileDescriptor(destination, modeClass) };
      });
    const nodePath = runtimePath;
    const runtimeFiles = [{ path: runtimeRelativePath, ...fileDescriptor(nodePath, 'EXECUTABLE_0755') }];
    const pnpmEntrypoint = pnpmFiles.find((file) => file.path === 'pnpm/bin/pnpm.cjs');
    const pnpmDistEntrypoint = pnpmFiles.find((file) => file.path === 'pnpm/dist/pnpm.cjs');
    if (pnpmEntrypoint?.sha256 !== PNPM_ARTIFACT.entrypointSha256 || pnpmDistEntrypoint?.sha256 !== PNPM_ARTIFACT.distEntrypointSha256) {
      fail('pnpm entrypoint bytes do not match the approved contract');
    }
    removeOwnedStagingDirectory(extracted, staging);
    const inventory = { platform: process.platform, arch: process.arch, runtimeFiles, pnpmFiles };
    writeRegular(join(staging, 'inventory.scj1'), toolchainInventoryBytes(inventory), 0o600);
    fsyncDirectory(staging);
    renameSync(staging, target);
    published = true;
    fsyncDirectory(root);
    const version = checkedCommand(join(target, runtimeRelativePath), ['--version']).trim();
    if (version !== `v${NODE_VERSION}`) fail('published Node executable version does not match the approved contract');
    process.stdout.write(`${JSON.stringify({ status: 'BOOTSTRAPPED', toolchainRoot: target, nodeVersion: NODE_VERSION, pnpmVersion: PNPM_VERSION })}\n`);
  } catch (error) {
    const cleanup = published ? target : staging;
    if (existsSync(cleanup)) {
      try {
        removeOwnedStagingDirectory(cleanup, root);
      } catch (cleanupError) {
        process.stderr.write(`NODE_TOOLCHAIN_CLEANUP_FAILED: ${cleanup}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}\n`);
      }
    }
    throw error;
  }
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
