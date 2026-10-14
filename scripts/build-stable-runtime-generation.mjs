import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { approvedRegularArtifact, extractNodeSelection, validatedNodeArchive } from './node-toolchain-archive.mjs';
import { NODE_VERSION, nodeArtifactFor } from './node-toolchain-contract.mjs';
import { isSupportedNodeVersion } from '../apps/core/src/composition/node-runtime-policy.ts';
import { replaceGeneratedDirectory } from './publish-generated-directory.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const coreRoot = join(repoRoot, 'apps', 'core');
const finalRoot = join(coreRoot, 'dist', 'stable-runtime');
const stagingRoot = join(coreRoot, 'dist', `.stable-runtime-${randomUUID()}`);
const previousRoot = join(coreRoot, 'dist', `.stable-runtime-previous-${randomUUID()}`);
const extractionRoot = join(coreRoot, 'dist', `.stable-runtime-source-${randomUUID()}`);
const archiveArgument = process.env.SAPILUME_VERIFIED_NODE_ARCHIVE;
const platform = process.platform;
const arch = process.arch;
const fail = (detail) => {
  throw new Error(`STABLE_RUNTIME_BUILD_FAILED: ${detail}`);
};

if (archiveArgument === undefined) fail('SAPILUME_VERIFIED_NODE_ARCHIVE is required');
if (!['darwin', 'win32'].includes(platform) || !['x64', 'arm64'].includes(arch) || (platform === 'win32' && arch !== 'x64')) {
  fail(`unsupported target ${platform}/${arch}`);
}

const nodeVersion = process.versions.node;
if (!isSupportedNodeVersion(nodeVersion)) fail('unsupported Node release');
const artifactName = `node-v${nodeVersion}-${platform === 'win32' ? 'win' : platform}-${arch}.${platform === 'win32' ? 'zip' : 'tar.xz'}`;
// Reference gates retain the checked-in checksum. Other stable releases require explicit release checksums.
let artifact;
if (nodeVersion === NODE_VERSION) artifact = nodeArtifactFor(platform, arch);
else {
  const sumsPath = process.env.SAPILUME_NODE_RELEASE_SHASUMS;
  if (sumsPath === undefined) fail('SAPILUME_NODE_RELEASE_SHASUMS from the official Node release is required');
  const matches = readFileSync(sumsPath, 'utf8')
    .split(/\r?\n/u)
    .map((line) => /^([0-9a-f]{64})  (.+)$/u.exec(line))
    .filter((match) => match?.[2] === artifactName);
  if (matches.length !== 1) fail('release checksums must contain exactly one matching archive');
  artifact = { name: artifactName, sha256: matches[0][1] };
}
const archive = approvedRegularArtifact(archiveArgument, artifact, fail);
const validated = validatedNodeArchive(archive, artifact, fail);
const relativeFiles = platform === 'win32' ? ['node.exe', 'LICENSE', 'README.md'] : ['bin/node', 'LICENSE', 'README.md'];
const selected = relativeFiles.map((path) => `${validated.root}/${path}`);

function descriptor(path, modeClass) {
  const bytes = readFileSync(path);
  return {
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    modeClass,
  };
}

const failures = [];
try {
  mkdirSync(extractionRoot, { recursive: false, mode: 0o700 });
  mkdirSync(stagingRoot, { recursive: false, mode: 0o700 });
  extractNodeSelection(archive, validated, selected, extractionRoot, fail);
  const files = relativeFiles.map((path) => {
    const source = join(extractionRoot, validated.root, ...path.split('/'));
    const target = join(stagingRoot, ...path.split('/'));
    const executable = path === (platform === 'win32' ? 'node.exe' : 'bin/node');
    const metadata = lstatSync(source, { bigint: true });
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1n) fail(`invalid selected source ${path}`);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    copyFileSync(source, target);
    chmodSync(target, executable ? 0o700 : 0o600);
    return { path, ...descriptor(target, executable ? 'EXECUTABLE_0755' : 'REGULAR_0644') };
  });
  writeFileSync(join(stagingRoot, 'node-version'), `${nodeVersion}\n`, { mode: 0o600 });
  files.push({ path: 'node-version', ...descriptor(join(stagingRoot, 'node-version'), 'REGULAR_0644') });
  const unexpected = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (!entry.isFile() || entry.isSymbolicLink()) unexpected.push(relative(stagingRoot, path).split(sep).join('/'));
    }
  };
  walk(stagingRoot);
  if (unexpected.length > 0) fail(`unsupported output objects: ${unexpected.join(',')}`);
  const contractModule = await import(pathToFileURL(join(coreRoot, 'dist', 'composition', 'stable-runtime-contract.js')));
  const inspectorModule = await import(pathToFileURL(join(coreRoot, 'dist', 'composition', 'runtime-dependency-inspector.js')));
  const contract = contractModule.stableRuntimeContract({ nodeVersion, platform, arch, files });
  if (platform === 'darwin') {
    inspectorModule.inspectMacosRuntimeDependencies({
      runtimeRoot: stagingRoot,
      executablePath: join(stagingRoot, 'bin', 'node'),
      inventoryPaths: new Set(files.map(({ path }) => path.toLocaleLowerCase('en-US'))),
    });
  }
  replaceGeneratedDirectory(stagingRoot, finalRoot, previousRoot);
  process.stdout.write(
    `${JSON.stringify({
      schema: 'SAPILUME_STABLE_RUNTIME_BUILD_RECEIPT_V1',
      nodeVersion,
      platform,
      arch,
      entrypointRelative: contract.entrypointRelative,
      inventoryDigest: contract.inventoryDigest,
      files: files.length,
    })}\n`,
  );
} catch (error) {
  failures.push(error);
  throw error;
} finally {
  for (const path of [stagingRoot, extractionRoot]) {
    try {
      rmSync(path, { recursive: true, force: true });
    } catch (error) {
      if (process.platform !== 'win32') throw error;
      failures.push(error);
    }
  }
  if (failures.length > 1) throw new AggregateError(failures, 'stable runtime build failed and cleanup was incomplete');
  if (failures.length === 1) throw failures[0];
}
