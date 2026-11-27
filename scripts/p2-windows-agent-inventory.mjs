import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readAgentPatches } from './p2-windows-agent-patches.mjs';

const LOCK_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), 'p2-windows-agent-locks');
const REGISTRY = 'https://registry.npmjs.org';
const SUITES = new Set(['cline', 'codex', 'openclaw', 'opencode']);

function invalid(message) {
  throw new Error(`P2_WINDOWS_AGENT_INVENTORY_INVALID: ${message}`);
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function readRegular(path) {
  const metadata = lstatSync(path);
  if (!metadata.isFile() || metadata.isSymbolicLink()) invalid('inventory source is not a regular file');
  return readFileSync(path);
}

function packageIdentity(key) {
  const withoutPeers = key.includes('(') ? key.slice(0, key.indexOf('(')) : key;
  const separator = withoutPeers.lastIndexOf('@');
  if (separator < 1) invalid('lock package identity is malformed');
  const name = withoutPeers.slice(0, separator);
  const version = withoutPeers.slice(separator + 1);
  if (!/^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/iu.test(name) || !/^[0-9][0-9A-Za-z.+_-]*$/u.test(version)) {
    invalid('lock package identity is not an exact registry version');
  }
  return { name, version };
}

function resolvedArtifact(name, version) {
  const artifactName = name.startsWith('@') ? name.slice(name.indexOf('/') + 1) : name;
  return `${REGISTRY}/${name}/-/${artifactName}-${version}.tgz`;
}

function lockedPackages(lockBytes) {
  const lock = lockBytes.toString('utf8');
  if (lock.includes('\r') || !lock.startsWith("lockfileVersion: '9.0'\n")) invalid('lockfile encoding or version drifted');
  const packagesStart = lock.indexOf('\npackages:\n');
  const snapshotsStart = lock.indexOf('\nsnapshots:\n');
  if (packagesStart < 0 || snapshotsStart <= packagesStart) invalid('lockfile package graph is absent');
  const section = lock.slice(packagesStart + '\npackages:\n'.length, snapshotsStart);
  const header = /^  (?:'([^'\r\n]+)'|([^ \r\n][^:\r\n]*)):$/gmu;
  const entries = [...section.matchAll(header)];
  if (entries.length === 0) invalid('lockfile package inventory is empty');
  const packages = entries.map((entry, index) => {
    const start = (entry.index ?? 0) + entry[0].length;
    const end = index + 1 < entries.length ? entries[index + 1].index : section.length;
    const block = section.slice(start, end);
    const resolutions = [...block.matchAll(/^    resolution: \{integrity: (sha512-[A-Za-z0-9+/]+=*)\}$/gmu)];
    if (resolutions.length !== 1) invalid('each locked package must have one SHA-512 registry artifact');
    const identity = packageIdentity(entry[1] ?? entry[2]);
    return {
      integrity: resolutions[0][1],
      name: identity.name,
      resolved: resolvedArtifact(identity.name, identity.version),
      version: identity.version,
    };
  });
  packages.sort((left, right) =>
    `${left.name}\u0000${left.version}\u0000${left.integrity}`.localeCompare(`${right.name}\u0000${right.version}\u0000${right.integrity}`, 'en-US'),
  );
  return packages;
}

export function readAgentLockInventory(suite) {
  return readAgentLockProjectInventory(suite, join(LOCK_ROOT, suite));
}

export function readAgentLockProjectInventory(suite, root) {
  if (!SUITES.has(suite)) invalid('suite has no npm lock inventory');
  const manifestPath = join(root, 'package.json');
  const lockfilePath = join(root, 'pnpm-lock.yaml');
  const manifestBytes = readRegular(manifestPath);
  const lockfileBytes = readRegular(lockfilePath);
  let manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8'));
  } catch {
    invalid('package manifest is not JSON');
  }
  if (manifest.packageManager !== 'pnpm@10.30.3' || manifest.private !== true || Object.keys(manifest.dependencies ?? {}).length !== 1) {
    invalid('package manifest is not the frozen single-Agent owner');
  }
  const [rootName] = Object.keys(manifest.dependencies);
  const rootResolved = manifest.dependencies[rootName];
  if (typeof rootResolved !== 'string' || !rootResolved.startsWith(`${REGISTRY}/`) || !rootResolved.endsWith('.tgz')) {
    invalid('root package does not use an exact official registry artifact');
  }
  const packages = lockedPackages(lockfileBytes);
  const rootPackage = packages.find(({ name, resolved }) => name === rootName && resolved === rootResolved);
  if (rootPackage === undefined) invalid('manifest root artifact is absent from the lock inventory');
  const { patches, patchFiles } = readAgentPatches(root, manifest, lockfileBytes, packages);
  const inventory = {
    schema: 'P2_WINDOWS_NPM_AGENT_INVENTORY_V2',
    suite,
    packageManager: manifest.packageManager,
    registry: REGISTRY,
    manifestSha256: sha256(manifestBytes),
    lockfileSha256: sha256(lockfileBytes),
    root: rootPackage,
    packages,
    patches,
  };
  const bytes = Buffer.from(`${JSON.stringify(inventory)}\n`, 'utf8');
  return Object.freeze({
    bytes,
    digest: sha256(bytes),
    inventory,
    lockfileBytes,
    manifestBytes,
    patchFiles,
  });
}
