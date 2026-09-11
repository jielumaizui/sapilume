import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

const NODE_LINKS = new Map([
  ['bin/corepack', '../lib/node_modules/corepack/dist/corepack.js'],
  ['bin/npm', '../lib/node_modules/npm/bin/npm-cli.js'],
  ['bin/npx', '../lib/node_modules/npm/bin/npx-cli.js'],
]);

export function sha256File(path) {
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const failures = [];
  try {
    for (;;) {
      const bytes = readSync(descriptor, buffer);
      if (bytes === 0) return hash.digest('hex');
      hash.update(buffer.subarray(0, bytes));
    }
  } catch (error) {
    failures.push(error);
    throw error;
  } finally {
    try {
      closeSync(descriptor);
    } catch (error) {
      if (process.platform === 'win32' && failures.length > 0) throw new AggregateError([...failures, error], 'artifact hash and close failed');
      throw error;
    }
  }
}

export function approvedRegularArtifact(path, expected, fail) {
  const resolved = resolve(path);
  let entry;
  try {
    entry = lstatSync(resolved, { bigint: true });
  } catch {
    fail('artifact is not a regular file');
  }
  if (!entry.isFile() || entry.isSymbolicLink()) fail('artifact is not a regular file');
  const canonical = realpathSync.native(resolved);
  const reopened = lstatSync(canonical, { bigint: true });
  if (!reopened.isFile() || reopened.isSymbolicLink() || reopened.dev !== entry.dev || reopened.ino !== entry.ino) {
    fail('artifact identity changed before verification');
  }
  if (canonical.endsWith(`${sep}${expected.name}`) === false) {
    fail('artifact path must name the exact approved artifact');
  }
  const metadata = statSync(canonical, { bigint: true });
  if (expected.bytes !== undefined && metadata.size !== BigInt(expected.bytes)) {
    fail('artifact byte length does not match the approved artifact');
  }
  if (sha256File(canonical) !== expected.sha256) fail('artifact SHA-256 does not match the approved artifact');
  return canonical;
}

export function archiveTools() {
  return process.platform === 'win32' ? { tar: 'tar.exe', unzip: 'unzip.exe' } : { tar: '/usr/bin/tar', unzip: '/usr/bin/unzip' };
}

function command(commandName, args, fail) {
  const result = spawnSync(commandName, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...(process.platform === 'win32' ? { timeout: 60_000, windowsHide: true } : {}),
  });
  if (result.error !== undefined || result.status !== 0) {
    fail(`archive inspection failed: ${result.error?.message ?? result.stderr.trim()}`);
  }
  return result.stdout;
}

function archivePathIsSafe(name) {
  const normalized = name.endsWith('/') ? name.slice(0, -1) : name;
  return (
    normalized.length > 0 &&
    /^[\x21-\x7e]+$/u.test(normalized) &&
    !normalized.startsWith('/') &&
    !normalized.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
  );
}

function assertUniquePaths(names, fail) {
  const seen = new Set();
  for (const name of names) {
    if (!archivePathIsSafe(name)) fail('archive contains an unsafe entry path');
    const folded = name.toLocaleLowerCase('en-US');
    if (seen.has(folded)) fail('archive contains duplicate-case entry paths');
    seen.add(folded);
  }
}

export function tarEntries(path, compressionFlag, fail) {
  const { tar } = archiveTools();
  return tarEntriesFromListings(command(tar, [`-t${compressionFlag}f`, path], fail), command(tar, [`-t${compressionFlag}vf`, path], fail), fail);
}

export function tarEntriesFromListings(namesOutput, detailsOutput, fail) {
  const names = namesOutput.trimEnd().split(/\r?\n/u);
  const details = detailsOutput.trimEnd().split(/\r?\n/u);
  if (names.length === 0 || names.length !== details.length) fail('archive metadata listing is inconsistent');
  assertUniquePaths(names, fail);
  return names.map((name, index) => {
    const detail = details[index];
    const type = detail[0];
    if (!['-', 'd', 'l'].includes(type)) fail('archive contains an unsupported entry type');
    const marker = ` ${name}${type === 'l' ? ' -> ' : ''}`;
    const offset = detail.indexOf(marker);
    if (offset < 0) fail('archive metadata path does not match the entry listing');
    const linkTarget = type === 'l' ? detail.slice(offset + marker.length) : null;
    if (type !== 'l' && detail.slice(offset + 1) !== name) fail('archive metadata path is ambiguous');
    return { name, type, linkTarget };
  });
}

const ZIP_END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const ZIP_CENTRAL_DIRECTORY = 0x02014b50;
const ZIP_LOCAL_FILE = 0x04034b50;
const ZIP64_SENTINEL = 0xffffffff;
const ZIP_ENCRYPTED_OR_DESCRIPTOR_FLAGS = 0x0009;

function zipEntryPath(bytes, fail) {
  if (bytes.includes(0)) fail('zip contains a NUL entry path');
  let name;
  try {
    name = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    fail('zip contains a non-UTF-8 entry path');
  }
  return name;
}

function zipDirectoryEnd(bytes, fail) {
  const earliest = Math.max(0, bytes.length - 0xffff - 22);
  for (let offset = bytes.length - 22; offset >= earliest; offset -= 1) {
    if (bytes.readUInt32LE(offset) !== ZIP_END_OF_CENTRAL_DIRECTORY) continue;
    const commentLength = bytes.readUInt16LE(offset + 20);
    if (offset + 22 + commentLength !== bytes.length) continue;
    const disk = bytes.readUInt16LE(offset + 4);
    const centralDisk = bytes.readUInt16LE(offset + 6);
    const diskEntries = bytes.readUInt16LE(offset + 8);
    const entries = bytes.readUInt16LE(offset + 10);
    const centralSize = bytes.readUInt32LE(offset + 12);
    const centralOffset = bytes.readUInt32LE(offset + 16);
    if (
      disk !== 0 ||
      centralDisk !== 0 ||
      diskEntries !== entries ||
      centralSize === ZIP64_SENTINEL ||
      centralOffset === ZIP64_SENTINEL ||
      entries === 0xffff ||
      centralOffset + centralSize > offset
    )
      fail('zip requires unsupported multi-disk or Zip64 metadata');
    return { entries, centralOffset, centralSize };
  }
  fail('zip has no valid end of central directory');
}

function zipEntries(path, fail) {
  let bytes;
  try {
    bytes = readFileSync(path);
  } catch {
    fail('zip archive cannot be read');
  }
  const directory = zipDirectoryEnd(bytes, fail);
  const entries = [];
  let offset = directory.centralOffset;
  const end = directory.centralOffset + directory.centralSize;
  for (let index = 0; index < directory.entries; index += 1) {
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== ZIP_CENTRAL_DIRECTORY) {
      fail('zip central directory is truncated or malformed');
    }
    const madeBy = bytes.readUInt16LE(offset + 4);
    const flags = bytes.readUInt16LE(offset + 8);
    const method = bytes.readUInt16LE(offset + 10);
    const compressedBytes = bytes.readUInt32LE(offset + 20);
    const uncompressedBytes = bytes.readUInt32LE(offset + 24);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    const disk = bytes.readUInt16LE(offset + 34);
    const externalAttributes = bytes.readUInt32LE(offset + 38);
    const localOffset = bytes.readUInt32LE(offset + 42);
    const next = offset + 46 + nameLength + extraLength + commentLength;
    if (
      next > end ||
      disk !== 0 ||
      compressedBytes === ZIP64_SENTINEL ||
      uncompressedBytes === ZIP64_SENTINEL ||
      localOffset === ZIP64_SENTINEL ||
      (flags & ZIP_ENCRYPTED_OR_DESCRIPTOR_FLAGS) !== 0 ||
      (flags & ~0x0800) !== 0 ||
      (method !== 0 && method !== 8)
    )
      fail('zip entry uses an unsupported encoding');
    const name = zipEntryPath(bytes.subarray(offset + 46, offset + 46 + nameLength), fail);
    const unixMode = madeBy >>> 8 === 3 ? externalAttributes >>> 16 : 0;
    const type = unixMode & 0xf000;
    const directoryEntry = name.endsWith('/');
    if (
      (unixMode !== 0 && type !== 0x8000 && type !== 0x4000) ||
      (directoryEntry && unixMode !== 0 && type !== 0x4000) ||
      (!directoryEntry && unixMode !== 0 && type !== 0x8000)
    )
      fail('zip contains a non-regular or link entry');
    entries.push({
      name,
      directory: directoryEntry,
      flags,
      method,
      compressedBytes,
      uncompressedBytes,
      localOffset,
    });
    offset = next;
  }
  if (offset !== end) fail('zip central directory has trailing metadata');
  assertUniquePaths(
    entries.map((entry) => entry.name),
    fail,
  );
  return { bytes, entries };
}

function zipEntryBytes(archive, entry, fail) {
  const { bytes } = archive;
  const offset = entry.localOffset;
  if (offset + 30 > bytes.length || bytes.readUInt32LE(offset) !== ZIP_LOCAL_FILE) {
    fail('zip local entry is missing or malformed');
  }
  const flags = bytes.readUInt16LE(offset + 6);
  const method = bytes.readUInt16LE(offset + 8);
  const nameLength = bytes.readUInt16LE(offset + 26);
  const extraLength = bytes.readUInt16LE(offset + 28);
  const name = zipEntryPath(bytes.subarray(offset + 30, offset + 30 + nameLength), fail);
  const start = offset + 30 + nameLength + extraLength;
  const end = start + entry.compressedBytes;
  if (name !== entry.name || flags !== entry.flags || method !== entry.method || end > bytes.length || entry.directory)
    fail('zip local entry does not match central metadata');
  let output;
  try {
    const compressed = bytes.subarray(start, end);
    output = entry.method === 0 ? Buffer.from(compressed) : inflateRawSync(compressed);
  } catch {
    fail('zip entry could not be decompressed');
  }
  if (output.length !== entry.uncompressedBytes) fail('zip entry byte length does not match metadata');
  return output;
}

export function validatedNodeArchive(path, artifact, fail) {
  if (artifact.name.endsWith('.zip')) {
    const root = artifact.name.replace(/\.zip$/u, '');
    const archive = zipEntries(path, fail);
    for (const entry of archive.entries) {
      if (entry.name !== `${root}/` && !entry.name.startsWith(`${root}/`)) {
        fail('Node archive entry escapes its versioned root');
      }
    }
    const executable = `${root}/node.exe`;
    if (archive.entries.filter((entry) => entry.name === executable && !entry.directory).length !== 1) {
      fail('Node archive lacks exactly one regular node executable');
    }
    return { executable, root, entries: archive.entries, archiveType: 'zip', archive };
  }
  const root = artifact.name.replace(/\.tar\.xz$/u, '');
  const entries = tarEntries(path, 'J', fail);
  for (const entry of entries) {
    if (entry.name !== `${root}/` && !entry.name.startsWith(`${root}/`)) {
      fail('Node archive entry escapes its versioned root');
    }
    if (entry.type === 'l') {
      const relativeName = entry.name.slice(root.length + 1);
      if (NODE_LINKS.get(relativeName) !== entry.linkTarget) fail('Node archive contains an unapproved link');
    }
  }
  const executable = `${root}/bin/node`;
  if (entries.filter((entry) => entry.name === executable && entry.type === '-').length !== 1) {
    fail('Node archive lacks exactly one regular node executable');
  }
  return { executable, root, entries, archiveType: 'tar' };
}

/** Extracts an already validated, explicit selection without shelling out for ZIP support. */
export function extractNodeSelection(archivePath, validated, selection, destination, fail) {
  if (validated.archiveType === 'tar') {
    extractTarSelection(archivePath, 'J', selection, destination, fail);
    return;
  }
  const indexed = new Map(validated.entries.map((entry) => [entry.name, entry]));
  for (const name of selection) {
    const entry = indexed.get(name);
    if (entry === undefined || entry.directory) fail('zip selection is not a regular archive entry');
    const destinationPath = join(destination, name);
    mkdirSync(dirname(destinationPath), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(destinationPath, zipEntryBytes(validated.archive, entry, fail), {
        mode: 0o600,
        flag: 'wx',
      });
    } catch (error) {
      fail(`zip extraction could not create selected entry: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

export function extractTarSelection(archive, compressionFlag, selection, destination, fail) {
  const { tar } = archiveTools();
  const selectionPath = `${destination}/.selection`;
  const descriptor = openSync(selectionPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  const failures = [];
  try {
    try {
      writeSync(descriptor, `${selection.join('\n')}\n`);
      fsyncSync(descriptor);
    } catch (error) {
      failures.push(error);
      throw error;
    } finally {
      try {
        closeSync(descriptor);
      } catch (error) {
        if (process.platform === 'win32' && failures.length > 0) {
          throw new AggregateError([...failures, error], 'archive selection write and close failed');
        }
        throw error;
      }
    }
    const result = spawnSync(tar, [`-x${compressionFlag}f`, archive, '-C', destination, '-T', selectionPath], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      ...(process.platform === 'win32' ? { timeout: 60_000, windowsHide: true } : {}),
    });
    if (process.platform !== 'win32') unlinkSync(selectionPath);
    if (result.error !== undefined || result.status !== 0) {
      fail(`archive extraction failed: ${result.error?.message ?? result.stderr.trim()}`);
    }
  } catch (error) {
    failures.splice(0, failures.length, error);
    throw error;
  } finally {
    if (process.platform === 'win32') {
      try {
        unlinkSync(selectionPath);
      } catch (error) {
        if (failures.length > 0) throw new AggregateError([...failures, error], 'archive extraction and selection cleanup failed');
        throw error;
      }
    }
  }
}
