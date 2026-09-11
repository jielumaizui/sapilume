import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

const COMMIT_PATTERN = /^[a-f0-9]{40}$/u;
const MANIFEST_MAXIMUM_BYTES = 1024 * 1024;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

function samePath(left, right, platform = process.platform) {
  return platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

function readStableRegularFile(path, maximumBytes) {
  const before = lstatSync(path, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.size > BigInt(maximumBytes)) {
    throw new Error('manifest is not a bounded nofollow regular file');
  }
  const descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  const failures = [];
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    if (!opened.isFile() || !sameIdentity(before, opened)) throw new Error('manifest identity changed before read');
    const bytes = Buffer.alloc(Number(opened.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(descriptor, bytes, offset, bytes.length - offset, offset);
      if (count === 0) throw new Error('manifest ended before its declared size');
      offset += count;
    }
    if (!sameIdentity(opened, fstatSync(descriptor, { bigint: true })) || !sameIdentity(opened, lstatSync(path, { bigint: true }))) {
      throw new Error('manifest identity changed during read');
    }
    return bytes;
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

function gitText(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1024 * 1024 }).trim();
}

export function requireBlueprintRootArgument(args) {
  if (args.length !== 2 || args[0] !== '--blueprint-root' || typeof args[1] !== 'string' || !isAbsolute(args[1])) {
    throw new Error('P2_STANDING_BLUEPRINT_ROOT_REQUIRED: requires --blueprint-root with one explicit absolute path');
  }
  return resolve(args[1]);
}

export function parseStandingArguments(args) {
  const remaining = [...args];
  const runTestsAt = remaining.indexOf('--run-tests');
  const runTests = runTestsAt >= 0;
  if (runTests) remaining.splice(runTestsAt, 1);
  if (remaining.includes('--run-tests')) throw new Error('P2_STANDING_ARGUMENTS_INVALID: duplicate --run-tests');
  return { blueprintRoot: requireBlueprintRootArgument(remaining), runTests };
}

function inspectBlueprintRootUnchecked(inputRoot) {
  const requested = resolve(inputRoot);
  const rootMetadata = lstatSync(requested, { bigint: true });
  if (!rootMetadata.isDirectory() || rootMetadata.isSymbolicLink()) {
    throw new Error('P2_STANDING_BLUEPRINT_ROOT_INVALID: root is not a nofollow directory');
  }
  const canonicalPath = realpathSync.native(requested);
  if (!samePath(requested, canonicalPath)) {
    throw new Error('P2_STANDING_BLUEPRINT_ROOT_INVALID: root resolves through a link or reparse point');
  }
  const manifestPath = join(canonicalPath, 'manifest.json');
  const canonicalManifestPath = realpathSync.native(manifestPath);
  if (!samePath(manifestPath, canonicalManifestPath)) {
    throw new Error('P2_STANDING_BLUEPRINT_ROOT_INVALID: manifest resolves through a link or reparse point');
  }
  const manifestRelative = relative(canonicalPath, canonicalManifestPath);
  if (manifestRelative === '' || manifestRelative === '..' || manifestRelative.startsWith(`..${sep}`) || isAbsolute(manifestRelative)) {
    throw new Error('P2_STANDING_BLUEPRINT_ROOT_INVALID: manifest escapes the blueprint root');
  }
  const manifestBytes = readStableRegularFile(canonicalManifestPath, MANIFEST_MAXIMUM_BYTES);
  JSON.parse(UTF8_DECODER.decode(manifestBytes));
  const gitRoot = realpathSync.native(gitText(canonicalPath, ['rev-parse', '--show-toplevel']));
  if (!samePath(gitRoot, canonicalPath)) throw new Error('P2_STANDING_BLUEPRINT_ROOT_INVALID: path is not the blueprint Git root');
  const gitHead = gitText(canonicalPath, ['rev-parse', 'HEAD']);
  if (!COMMIT_PATTERN.test(gitHead)) throw new Error('P2_STANDING_BLUEPRINT_ROOT_INVALID: blueprint HEAD is malformed');
  if (!sameIdentity(rootMetadata, lstatSync(canonicalPath, { bigint: true }))) {
    throw new Error('P2_STANDING_BLUEPRINT_ROOT_INVALID: blueprint root identity changed during inspection');
  }
  return Object.freeze({
    schema: 'P2_STANDING_BLUEPRINT_ROOT_RECEIPT_V1',
    canonicalPath,
    gitHead,
    rootDevice: String(rootMetadata.dev),
    rootInode: String(rootMetadata.ino),
    manifestBytes: manifestBytes.length,
    manifestSha256: createHash('sha256').update(manifestBytes).digest('hex'),
  });
}

export function inspectBlueprintRoot(inputRoot) {
  try {
    return inspectBlueprintRootUnchecked(inputRoot);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('P2_STANDING_BLUEPRINT_ROOT_INVALID:')) throw error;
    throw new Error(`P2_STANDING_BLUEPRINT_ROOT_INVALID: ${error instanceof Error ? error.message : String(error)}`);
  }
}
