import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { nodeArtifactFor } from './node-toolchain-contract.mjs';
import {
  approvedRegularArtifact,
  extractNodeSelection,
  validatedNodeArchive,
} from './node-toolchain-archive.mjs';

function fail(message) {
  throw new Error(`NODE_BUILD_HEADERS_FAILED: ${message}`);
}

function parseArguments(argv) {
  if (argv.length !== 4 || argv[0] !== '--archive' || argv[2] !== '--destination') {
    fail('usage: --archive <explicit-node-path> --destination <absent-absolute-headers-root>');
  }
  const destination = resolve(argv[3]);
  if (!isAbsolute(argv[3]) || existsSync(destination)) fail('header destination must be an absent absolute path');
  return { archive: argv[1], destination };
}

function safeDirectory(path, detail) {
  const metadata = lstatSync(path, { bigint: true });
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) fail(detail);
}

function inside(child, parent) {
  const candidate = relative(parent, child);
  return candidate !== '..' && !candidate.startsWith(`..${sep}`) && !isAbsolute(candidate);
}

function walk(path, relativePath = '') {
  const metadata = lstatSync(path, { bigint: true });
  if (metadata.isSymbolicLink()) fail('extracted headers contain a link or reparse point');
  if (metadata.isFile()) {
    chmodSync(path, 0o600);
    return [relativePath];
  }
  if (!metadata.isDirectory()) fail('extracted headers contain an unsupported entry');
  chmodSync(path, 0o700);
  const files = [relativePath === '' ? '' : `${relativePath}/`];
  for (const name of readdirSync(path, { encoding: 'utf8' }).sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)))) {
    files.push(...walk(join(path, name), relativePath === '' ? name : `${relativePath}/${name}`));
  }
  return files;
}

function expectedTree(files) {
  const entries = new Set();
  for (const file of files) {
    const segments = file.split('/');
    for (let index = 1; index < segments.length; index += 1) {
      entries.add(`${segments.slice(0, index).join('/')}/`);
    }
    entries.add(file);
  }
  return [...entries].sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
}

function main() {
  const { archive: requestedArchive, destination } = parseArguments(process.argv.slice(2));
  const artifact = nodeArtifactFor(process.platform, process.arch);
  const archive = approvedRegularArtifact(requestedArchive, artifact, fail);
  const layout = validatedNodeArchive(archive, artifact, fail);
  const parent = dirname(destination);
  safeDirectory(parent, 'header destination parent is not a real directory');
  const staging = join(parent, `.sapilume-node-headers-${process.pid}-${Date.now()}`);
  if (!inside(staging, parent) || existsSync(staging)) fail('header staging path is unsafe');
  mkdirSync(staging, { mode: 0o700 });
  let published = false;
  try {
    const selected = layout.entries
      .filter((entry) => entry.name.startsWith(`${layout.root}/include/node/`)
        && (layout.archiveType === 'zip' ? !entry.directory : entry.type === '-'))
      .map((entry) => entry.name);
    if (selected.length === 0) fail('Node archive has no headers');
    extractNodeSelection(archive, layout, selected, staging, fail);
    const extractedRoot = join(staging, layout.root);
    safeDirectory(extractedRoot, 'header archive did not produce its exact root');
    const expected = expectedTree(selected.map((entry) => entry.slice(layout.root.length + 1)));
    const actual = walk(extractedRoot).filter((entry) => entry !== '').sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
    if (actual.join('\n') !== expected.join('\n')) fail('extracted Node headers do not match the verified archive selection');
    renameSync(extractedRoot, destination);
    published = true;
    safeDirectory(destination, 'published header root changed identity');
    process.stdout.write(`${JSON.stringify({ schema: 'NODE_BUILD_HEADERS_V1', headersRoot: destination })}\n`);
  } finally {
    if (!published && existsSync(destination)) rmSync(destination, { recursive: true, force: true });
    if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
