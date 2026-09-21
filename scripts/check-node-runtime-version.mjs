import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  NODE_VERSION,
  PNPM_ARTIFACT,
  PNPM_VERSION,
  nodeArtifactFor,
  pnpmInventoryBytes,
  pnpmToolFileModeClass,
  runtimeInventoryBytes,
  runtimeNodeRelativePath,
  toolchainInventoryBytes,
} from './node-toolchain-contract.mjs';
import { requirePublishedNodeRuntime } from './node-toolchain-runtime.mjs';
import { sha256File } from './node-toolchain-archive.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function fail(message) {
  throw new Error(`NODE_TOOLCHAIN_CHECK_FAILED: ${message}`);
}

function sha256Bytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function fileDescriptor(root, path, modeClass) {
  const absolute = join(root, path);
  const entry = lstatSync(absolute, { bigint: true });
  if (!entry.isFile() || entry.isSymbolicLink() || entry.size > BigInt(Number.MAX_SAFE_INTEGER)) {
    fail('toolchain inventory contains a non-regular or oversized file');
  }
  const expectedMode = modeClass === 'EXECUTABLE_0755' ? 0o755 : 0o644;
  if (process.platform !== 'win32' && Number(entry.mode & 0o777n) !== expectedMode) {
    fail('toolchain file mode does not match its inventory class');
  }
  return { path, bytes: Number(entry.size), modeClass, sha256: sha256File(absolute) };
}

function listedRegularFiles(root, relativePath = '') {
  const absolute = relativePath === '' ? root : join(root, relativePath);
  const entries = readdirSync(absolute, { encoding: 'utf8' }).sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  const result = [];
  for (const entryName of entries) {
    const childRelative = relativePath === '' ? entryName : `${relativePath}/${entryName}`;
    const child = join(root, childRelative);
    const metadata = lstatSync(child, { bigint: true });
    if (metadata.isSymbolicLink()) fail('toolchain inventory contains a link or reparse point');
    if (metadata.isDirectory()) {
      result.push(...listedRegularFiles(root, childRelative));
    } else if (metadata.isFile()) {
      result.push(childRelative);
    } else {
      fail('toolchain inventory contains an unsupported entry type');
    }
  }
  return result;
}

function receiptBytes(receipt) {
  const token = [
    `{"arch":${JSON.stringify(receipt.toolchainRootToken.arch)}`,
    `,"canonicalPathSha256":${JSON.stringify(receipt.toolchainRootToken.canonicalPathSha256)}`,
    `,"platform":${JSON.stringify(receipt.toolchainRootToken.platform)}`,
    ',"schema":"TOOLCHAIN_ROOT_TOKEN_V1"}',
  ].join('');
  const fields = [
    `{"arch":${JSON.stringify(receipt.arch)}`,
    `,"nodeArtifactName":${JSON.stringify(receipt.nodeArtifactName)}`,
    `,"nodeArtifactSha256":${JSON.stringify(receipt.nodeArtifactSha256)}`,
    `,"nodeExecutableRelative":${JSON.stringify(receipt.nodeExecutableRelative)}`,
    `,"nodeExecutableSha256":${JSON.stringify(receipt.nodeExecutableSha256)}`,
    `,"nodeVersion":${JSON.stringify(receipt.nodeVersion)}`,
    `,"platform":${JSON.stringify(receipt.platform)}`,
    `,"pnpmArtifactBytes":${receipt.pnpmArtifactBytes}`,
    `,"pnpmArtifactIntegrity":${JSON.stringify(receipt.pnpmArtifactIntegrity)}`,
    `,"pnpmArtifactName":${JSON.stringify(receipt.pnpmArtifactName)}`,
    `,"pnpmArtifactSha256":${JSON.stringify(receipt.pnpmArtifactSha256)}`,
    `,"pnpmEntrypointRelative":${JSON.stringify(receipt.pnpmEntrypointRelative)}`,
    `,"pnpmEntrypointSha256":${JSON.stringify(receipt.pnpmEntrypointSha256)}`,
    `,"pnpmInventoryDigest":${JSON.stringify(receipt.pnpmInventoryDigest)}`,
    `,"pnpmVersion":${JSON.stringify(receipt.pnpmVersion)}`,
    `,"runtimeInventoryDigest":${JSON.stringify(receipt.runtimeInventoryDigest)}`,
    ',"schema":"NODE_TOOLCHAIN_RECEIPT_V1"',
    `,"toolchainInventoryDigest":${JSON.stringify(receipt.toolchainInventoryDigest)}`,
    `,"toolchainRootToken":${token}}`,
  ];
  return Buffer.from(fields.join(''), 'utf8');
}

export async function runPnpmVersion(nodeExecutable, pnpmEntrypoint) {
  let networkHits = 0;
  let primaryFailure;
  const sentinel = createServer((_request, response) => {
    networkHits += 1;
    if (process.platform === 'win32') {
      response.writeHead(503, { Connection: 'close' });
      response.end();
    }
  });
  try {
    await new Promise((resolveListen, rejectListen) => {
      sentinel.once('error', rejectListen);
      sentinel.listen(0, '127.0.0.1', () => {
        sentinel.off('error', rejectListen);
        resolveListen();
      });
    });
    const address = sentinel.address();
    if (address === null || typeof address === 'string') fail('network sentinel could not bind a loopback port');
    const proxy = `http://127.0.0.1:${address.port}`;
    const result = await new Promise((resolveResult, rejectResult) => {
      const child = spawn(nodeExecutable, [pnpmEntrypoint, '--version'], {
        cwd: REPO_ROOT,
        env: {
          PATH: process.env.PATH ?? '',
          HOME: process.env.HOME ?? '',
          HTTP_PROXY: proxy,
          HTTPS_PROXY: proxy,
          ALL_PROXY: proxy,
          NO_PROXY: '',
          npm_config_cache: join(dirname(nodeExecutable), '.network-forbidden-cache'),
          npm_config_registry: proxy,
          PNPM_HOME: '',
          COREPACK_HOME: '',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(process.platform === 'win32' ? { windowsHide: true } : {}),
      });
      let stdout = '';
      let stderr = '';
      let outputBytes = 0;
      let failure;
      let closeDeadline;
      const stop = (error) => {
        failure ??= error;
        if (closeDeadline !== undefined) return;
        clearTimeout(deadline);
        closeDeadline = setTimeout(() => {
          rejectResult(new AggregateError([failure, new Error('pnpm version child did not close within 2 seconds')], 'pnpm version cleanup failed'));
        }, 2_000);
        if (child.pid !== undefined && child.exitCode === null && child.signalCode === null && !child.kill()) {
          failure = new AggregateError([failure, new Error('pnpm version child termination was not accepted')], 'pnpm version termination failed');
        }
      };
      const deadline = process.platform === 'win32' ? setTimeout(() => stop(new Error('pnpm version check exceeded 10 seconds')), 10_000) : undefined;
      child.stdout.on('data', (chunk) => {
        if (process.platform === 'win32') {
          outputBytes += chunk.length;
          if (outputBytes > 64 * 1024) {
            stop(new Error('pnpm version output exceeded 64 KiB'));
            return;
          }
        }
        stdout += String(chunk);
      });
      child.stderr.on('data', (chunk) => {
        if (process.platform === 'win32') {
          outputBytes += chunk.length;
          if (outputBytes > 64 * 1024) {
            stop(new Error('pnpm version output exceeded 64 KiB'));
            return;
          }
        }
        stderr += String(chunk);
      });
      child.once('error', (error) => {
        if (process.platform === 'win32') stop(error);
        else rejectResult(error);
      });
      child.once('close', (code) => {
        clearTimeout(deadline);
        clearTimeout(closeDeadline);
        if (failure !== undefined) rejectResult(failure);
        else resolveResult({ code, stdout, stderr });
      });
    });
    if (result.code !== 0 || result.stdout !== `${PNPM_VERSION}\n`) {
      fail(`published pnpm did not report its exact version: ${result.stderr.trim()}`);
    }
    await new Promise((resolveTurn) => setImmediate(resolveTurn));
    if (networkHits !== 0) fail('published pnpm attempted network access during the version self-check');
  } catch (error) {
    primaryFailure = error;
    throw error;
  } finally {
    if (process.platform === 'win32') {
      if (sentinel.listening) {
        try {
          await new Promise((resolveClose, rejectClose) => {
            const deadline = setTimeout(() => rejectClose(new Error('pnpm network sentinel did not close within 2 seconds')), 2_000);
            sentinel.close((error) => {
              clearTimeout(deadline);
              if (error === undefined) resolveClose();
              else rejectClose(error);
            });
            sentinel.closeAllConnections();
          });
        } catch (error) {
          if (primaryFailure !== undefined) throw new AggregateError([primaryFailure, error], 'pnpm version check and sentinel cleanup failed');
          throw error;
        }
      }
    } else {
      await new Promise((resolveClose) => sentinel.close(resolveClose));
    }
  }
}

async function main() {
  const artifact = nodeArtifactFor(process.platform, process.arch);
  const { nodeExecutable, toolchainRoot } = requirePublishedNodeRuntime();
  if (readFileSync(join(REPO_ROOT, '.node-version'), 'utf8') !== `${NODE_VERSION}\n`) {
    fail('.node-version is not the exact approved runtime version');
  }
  if (process.version !== `v${NODE_VERSION}`) fail('published Node runtime version drifted');
  const rootRelative = relative(REPO_ROOT, toolchainRoot);
  if (rootRelative.startsWith('..')) fail('published Node runtime escaped the repository-local toolchain root');
  const nodeExecutableRelative = runtimeNodeRelativePath(process.platform);
  const runtimeFiles = [fileDescriptor(toolchainRoot, nodeExecutableRelative, 'EXECUTABLE_0755')];
  const discoveredPnpmFiles = listedRegularFiles(join(toolchainRoot, 'pnpm')).sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  if (discoveredPnpmFiles.length !== 1087 || !discoveredPnpmFiles.includes('bin/pnpm.cjs') || !discoveredPnpmFiles.includes('dist/pnpm.cjs')) {
    fail('published pnpm inventory does not match the approved bounded file set');
  }
  const pnpmFiles = discoveredPnpmFiles.map((path) => {
    return fileDescriptor(toolchainRoot, `pnpm/${path}`, pnpmToolFileModeClass(path, process.platform));
  });
  const expectedInventory = toolchainInventoryBytes({
    platform: process.platform,
    arch: process.arch,
    runtimeFiles,
    pnpmFiles,
  });
  const storedInventory = readFileSync(join(toolchainRoot, 'inventory.scj1'));
  if (!storedInventory.equals(expectedInventory)) fail('published toolchain inventory does not match a nofollow rebuild');
  if (pnpmFiles.find((file) => file.path === 'pnpm/bin/pnpm.cjs')?.sha256 !== PNPM_ARTIFACT.entrypointSha256) {
    fail('published pnpm entrypoint hash drifted');
  }
  const rootFiles = listedRegularFiles(toolchainRoot).sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
  const expectedFiles = ['inventory.scj1', ...runtimeFiles.map((file) => file.path), ...pnpmFiles.map((file) => file.path)].sort((left, right) =>
    Buffer.compare(Buffer.from(left), Buffer.from(right)),
  );
  if (rootFiles.join('\n') !== expectedFiles.join('\n')) fail('published toolchain contains extra or missing files');
  const runtimeInventoryDigest = sha256Bytes(runtimeInventoryBytes(runtimeFiles));
  const pnpmInventoryDigest = sha256Bytes(pnpmInventoryBytes(pnpmFiles));
  const toolchainInventoryDigest = sha256Bytes(expectedInventory);
  await runPnpmVersion(nodeExecutable, join(toolchainRoot, 'pnpm', 'bin', 'pnpm.cjs'));
  const receipt = {
    schema: 'NODE_TOOLCHAIN_RECEIPT_V1',
    nodeVersion: NODE_VERSION,
    pnpmVersion: PNPM_VERSION,
    platform: process.platform,
    arch: process.arch,
    nodeArtifactName: artifact.name,
    nodeArtifactSha256: artifact.sha256,
    pnpmArtifactName: PNPM_ARTIFACT.name,
    pnpmArtifactBytes: PNPM_ARTIFACT.bytes,
    pnpmArtifactSha256: PNPM_ARTIFACT.sha256,
    pnpmArtifactIntegrity: PNPM_ARTIFACT.integrity,
    toolchainRootToken: {
      schema: 'TOOLCHAIN_ROOT_TOKEN_V1',
      platform: process.platform,
      arch: process.arch,
      canonicalPathSha256: sha256Bytes(Buffer.from(toolchainRoot, 'utf8')),
    },
    runtimeInventoryDigest,
    pnpmInventoryDigest,
    toolchainInventoryDigest,
    nodeExecutableRelative,
    nodeExecutableSha256: runtimeFiles[0].sha256,
    pnpmEntrypointRelative: 'pnpm/bin/pnpm.cjs',
    pnpmEntrypointSha256: PNPM_ARTIFACT.entrypointSha256,
  };
  process.stdout.write(`${receiptBytes(receipt).toString('utf8')}\n`);
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
