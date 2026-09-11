import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { approvedRegularArtifact, extractTarSelection, tarEntries } from './node-toolchain-archive.mjs';
import { NODE_HEADERS_ARTIFACT, NODE_VERSION, nodeImportLibraryArtifactFor } from './node-toolchain-contract.mjs';

function fail(message) {
  throw new Error(`NODE_BUILD_HEADERS_FAILED: ${message}`);
}

function parseArguments(argv) {
  const windows = process.platform === 'win32';
  const expectedLength = windows ? 6 : 4;
  if (argv.length !== expectedLength || argv[0] !== '--archive' || argv[2] !== '--destination' || (windows && argv[4] !== '--node-import-library')) {
    fail(
      windows
        ? 'usage: --archive <node-headers> --destination <absent-headers-root> --node-import-library <node.lib>'
        : 'usage: --archive <node-headers> --destination <absent-headers-root>',
    );
  }
  const destination = resolve(argv[3]);
  if (!isAbsolute(argv[3]) || existsSync(destination)) fail('header destination must be an absent absolute path');
  return { archive: argv[1], destination, nodeImportLibrary: windows ? argv[5] : null };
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
  const { archive: requestedArchive, destination, nodeImportLibrary: requestedNodeImportLibrary } = parseArguments(process.argv.slice(2));
  const archive = approvedRegularArtifact(requestedArchive, NODE_HEADERS_ARTIFACT, fail);
  const nodeImportLibrary =
    requestedNodeImportLibrary === null
      ? null
      : approvedRegularArtifact(requestedNodeImportLibrary, nodeImportLibraryArtifactFor(process.platform, process.arch), fail);
  const root = `node-v${NODE_VERSION}`;
  const entries = tarEntries(archive, 'z', fail);
  const parent = dirname(destination);
  safeDirectory(parent, 'header destination parent is not a real directory');
  const staging = process.platform === 'win32' ? parent : join(parent, `.sapilume-node-headers-${process.pid}-${Date.now()}`);
  if (process.platform === 'win32') {
    if (!inside(destination, parent) || destination !== join(parent, root)) fail('header destination must use the artifact root name');
  } else {
    if (!inside(staging, parent) || existsSync(staging)) fail('header staging path is unsafe');
    mkdirSync(staging, { mode: 0o700 });
  }
  const extractionRoot = process.platform === 'win32' ? parent : staging;
  let published = false;
  let preparationFailed = false;
  let preparationError;
  try {
    const selected = entries.filter((entry) => entry.name.startsWith(`${root}/include/node/`) && entry.type === '-').map((entry) => entry.name);
    if (selected.length === 0) fail('approved Node headers artifact has no headers');
    extractTarSelection(archive, 'z', selected, extractionRoot, fail);
    const extractedRoot = process.platform === 'win32' ? destination : join(staging, root);
    safeDirectory(extractedRoot, 'header archive did not produce its exact root');
    const expected = expectedTree(selected.map((entry) => entry.slice(root.length + 1)));
    const actual = walk(extractedRoot)
      .filter((entry) => entry !== '')
      .sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
    if (actual.join('\n') !== expected.join('\n')) fail('extracted Node headers do not match the verified archive selection');
    if (nodeImportLibrary !== null) {
      const release = join(extractedRoot, 'Release');
      mkdirSync(release, { mode: 0o700 });
      copyFileSync(nodeImportLibrary, join(release, 'node.lib'));
      chmodSync(join(release, 'node.lib'), 0o600);
    }
    if (process.platform !== 'win32') renameSync(extractedRoot, destination);
    published = true;
    safeDirectory(destination, 'published header root changed identity');
    process.stdout.write(`${JSON.stringify({ schema: 'NODE_BUILD_HEADERS_V2', headersRoot: destination })}\n`);
  } catch (error) {
    preparationFailed = true;
    preparationError = error;
    throw error;
  } finally {
    try {
      if (!published && existsSync(destination)) rmSync(destination, { recursive: true, force: true });
      if (process.platform !== 'win32' && existsSync(staging)) rmSync(staging, { recursive: true, force: true });
    } catch (error) {
      if (process.platform === 'win32' && preparationFailed) {
        const preparationDetail = preparationError instanceof Error ? preparationError.message : String(preparationError);
        const cleanupDetail = error instanceof Error ? error.message : String(error);
        throw new AggregateError([preparationError, error], `${preparationDetail}; header cleanup failed: ${cleanupDetail}`);
      }
      throw error;
    }
  }
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
