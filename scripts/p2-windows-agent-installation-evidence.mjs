import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, writeSync } from 'node:fs';
import { basename, isAbsolute, join, relative, sep } from 'node:path';

const DESCRIPTOR_RELATIVE = 'agent-cell.json';

function invalid(message) {
  throw new Error(`P2_WINDOWS_AGENT_EVIDENCE_INVALID: ${message}`);
}

function hashFile(path) {
  const descriptor = openSync(path, constants.O_RDONLY);
  const failures = [];
  try {
    const before = fstatSync(descriptor, { bigint: true });
    if (!before.isFile()) invalid('inventory entry is not a regular file');
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let bytes = 0;
    for (let count = readSync(descriptor, chunk, 0, chunk.length, null); count > 0; count = readSync(descriptor, chunk, 0, chunk.length, null)) {
      hash.update(chunk.subarray(0, count));
      bytes += count;
    }
    const after = fstatSync(descriptor, { bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || BigInt(bytes) !== after.size) {
      invalid('regular file changed while its inventory was computed');
    }
    return Object.freeze({ bytes, sha256: hash.digest('hex') });
  } catch (error) {
    failures.push(error);
    throw error;
  } finally {
    try {
      closeSync(descriptor);
    } catch (error) {
      if (process.platform === 'win32' && failures.length > 0) throw new AggregateError([...failures, error], 'file operation and handle close failed');
      throw error;
    }
  }
}

function canonicalRelative(root, path) {
  const value = relative(root, path);
  if (value === '' || isAbsolute(value) || value === '..' || value.startsWith(`..${sep}`)) invalid('inventory entry escaped its installation root');
  return value.split(sep).join('/');
}

export function installedAgentTreeInventory(rootPath) {
  const rootMetadata = lstatSync(rootPath);
  if (!rootMetadata.isDirectory() || rootMetadata.isSymbolicLink()) invalid('installation root is not a direct directory');
  const root = realpathSync.native(rootPath);
  const tree = createHash('sha256');
  let directoryCount = 1;
  let fileCount = 0;
  let linkCount = 0;
  let totalBytes = 0;

  const walk = (directory) => {
    for (const name of readdirSync(directory, { encoding: 'utf8' }).sort()) {
      const path = join(directory, name);
      const relativePath = canonicalRelative(root, path);
      if (relativePath === DESCRIPTOR_RELATIVE) continue;
      const metadata = lstatSync(path);
      if (metadata.isSymbolicLink()) {
        const target = canonicalRelative(root, realpathSync.native(path));
        tree.update(`L\0${relativePath}\0${target}\n`);
        linkCount += 1;
      } else if (metadata.isDirectory()) {
        tree.update(`D\0${relativePath}\n`);
        directoryCount += 1;
        walk(path);
      } else if (metadata.isFile()) {
        const identity = hashFile(path);
        tree.update(`F\0${relativePath}\0${identity.bytes}\0${identity.sha256}\n`);
        fileCount += 1;
        totalBytes += identity.bytes;
        if (!Number.isSafeInteger(totalBytes)) invalid('installation byte count exceeded the safe integer range');
      } else {
        invalid(`unsupported installation entry: ${relativePath}`);
      }
    }
  };
  walk(root);
  if (fileCount === 0) invalid('installation tree is empty');
  return Object.freeze({
    schema: 'P2_WINDOWS_AGENT_INSTALLED_TREE_V1',
    excludedDescriptorRelative: DESCRIPTOR_RELATIVE,
    directoryCount,
    fileCount,
    linkCount,
    totalBytes,
    treeSha256: tree.digest('hex'),
  });
}

function executableIdentity(prefix, executable, expectedName) {
  const metadata = lstatSync(executable);
  const real = realpathSync.native(executable);
  const relativeExecutable = relative(prefix, real);
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    real !== executable ||
    relativeExecutable === '' ||
    isAbsolute(relativeExecutable) ||
    relativeExecutable === '..' ||
    relativeExecutable.startsWith(`..${sep}`) ||
    basename(real).toLowerCase() !== expectedName.toLowerCase()
  ) {
    invalid('installed executable is not its pinned regular file');
  }
  return Object.freeze({ relative: relativeExecutable.split(sep).join('/'), ...hashFile(real) });
}

function sourceInventoryDigest(prefix) {
  return createHash('sha256')
    .update(readFileSync(join(prefix, 'agent-inventory.json')))
    .digest('hex');
}

export function createWindowsAgentCellDescriptor(prefixPath, executablePath, identity) {
  const prefix = realpathSync.native(prefixPath);
  const executable = realpathSync.native(executablePath);
  const sourceDigest = sourceInventoryDigest(prefix);
  if (sourceDigest !== identity.inventoryDigest) invalid('source inventory differs from the committed frozen dependency owner');
  return Object.freeze({
    schema: 'P2_WINDOWS_AGENT_CELL_V3',
    state: 'INSTALLED',
    suite: identity.suite,
    executable,
    executableIdentity: executableIdentity(prefix, executable, identity.executable),
    sourceIdentity: identity.sourceIdentity,
    sourceInventorySha256: sourceDigest,
    installationInventory: installedAgentTreeInventory(prefix),
  });
}

export function writeWindowsAgentCellDescriptor(prefix, executable, identity) {
  const descriptor = createWindowsAgentCellDescriptor(prefix, executable, identity);
  const bytes = Buffer.from(`${JSON.stringify(descriptor)}\n`, 'utf8');
  const output = join(prefix, DESCRIPTOR_RELATIVE);
  const handle = openSync(output, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  const failures = [];
  try {
    if (writeSync(handle, bytes) !== bytes.length) invalid('Agent cell descriptor write was short');
    fsyncSync(handle);
  } catch (error) {
    failures.push(error);
    throw error;
  } finally {
    try {
      closeSync(handle);
    } catch (error) {
      if (process.platform === 'win32' && failures.length > 0) throw new AggregateError([...failures, error], 'file operation and handle close failed');
      throw error;
    }
  }
  return descriptor;
}

export function verifyWindowsAgentCellDescriptor(prefixPath, expected) {
  const prefix = realpathSync.native(prefixPath);
  const markerPath = join(prefix, DESCRIPTOR_RELATIVE);
  const markerMetadata = lstatSync(markerPath);
  if (!markerMetadata.isFile() || markerMetadata.isSymbolicLink()) invalid('Agent cell descriptor is not a regular file');
  const marker = JSON.parse(readFileSync(markerPath, 'utf8'));
  const actualSourceInventorySha256 = sourceInventoryDigest(prefix);
  if (actualSourceInventorySha256 !== expected.inventoryDigest) invalid('source inventory differs from the committed frozen dependency owner');
  const actualExecutable = executableIdentity(prefix, marker.executable, expected.executable);
  const actualTree = installedAgentTreeInventory(prefix);
  if (
    marker.schema !== 'P2_WINDOWS_AGENT_CELL_V3' ||
    marker.state !== 'INSTALLED' ||
    marker.suite !== expected.suite ||
    marker.sourceIdentity !== expected.sourceIdentity ||
    marker.sourceInventorySha256 !== expected.inventoryDigest ||
    actualSourceInventorySha256 !== expected.inventoryDigest ||
    JSON.stringify(marker.executableIdentity) !== JSON.stringify(actualExecutable) ||
    JSON.stringify(marker.installationInventory) !== JSON.stringify(actualTree)
  ) {
    invalid('Agent cell descriptor no longer binds its executable and complete installed tree');
  }
  return Object.freeze({ executable: actualExecutable, installation: actualTree, sourceInventorySha256: expected.inventoryDigest });
}
