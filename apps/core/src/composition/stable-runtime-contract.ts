import { isSupportedNodeVersion } from './node-runtime-policy.js';
import { createHash } from 'node:crypto';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import type { ArtifactFileV1 } from './artifact-tree.js';
import { parseArtifactPathV1, validateArtifactPathSetV1 } from './fs-target-discipline.js';

export class StableRuntimeInvalid extends Error {
  readonly code = 'STABLE_RUNTIME_INVALID';
  constructor(detail: string) {
    super(`Sapilume stable runtime is invalid: ${detail}`);
    this.name = 'StableRuntimeInvalid';
  }
}

const invalid = (detail: string): StableRuntimeInvalid => new StableRuntimeInvalid(detail);

export function stableRuntimeEntrypoint(platform: 'darwin' | 'win32'): 'bin/node' | 'node.exe' {
  return platform === 'darwin' ? 'bin/node' : 'node.exe';
}

export function stableRuntimeExecutablePaths(platform: 'darwin' | 'win32'): ReadonlySet<string> {
  return new Set([stableRuntimeEntrypoint(platform)]);
}

export function stableRuntimeContract(input: {
  readonly nodeVersion: string;
  readonly platform: 'darwin' | 'win32';
  readonly arch: 'x64' | 'arm64';
  readonly files: readonly ArtifactFileV1[];
}): {
  readonly entrypointRelative: 'bin/node' | 'node.exe';
  readonly inventory: Readonly<Record<string, unknown>>;
  readonly inventoryBytes: Buffer;
  readonly inventoryDigest: string;
} {
  if (!isSupportedNodeVersion(input.nodeVersion)) throw invalid('Node version is not exact');
  if (input.files.length < 2 || input.files.length > 100_000) {
    throw invalid('runtime must be a dependency-closed tree, not a copied process executable');
  }
  validateArtifactPathSetV1(
    input.files.map(({ path }) => path),
    invalid,
  );
  const files = [...input.files]
    .sort((left, right) => {
      const leftKey = parseArtifactPathV1(left.path, invalid).pathComparisonKey;
      const rightKey = parseArtifactPathV1(right.path, invalid).pathComparisonKey;
      return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
    })
    .map(({ path, bytes, sha256, modeClass }) => Object.freeze({ path, bytes, sha256, modeClass }));
  let totalBytes = 0;
  for (const file of files) {
    if (!Number.isSafeInteger(file.bytes) || file.bytes < 0 || file.bytes > 2 * 1024 ** 3 || !/^[0-9a-f]{64}$/u.test(file.sha256))
      throw invalid('runtime file descriptor is malformed');
    totalBytes += file.bytes;
    if (totalBytes > 4 * 1024 ** 3) throw invalid('runtime tree exceeds its aggregate byte bound');
  }
  const entrypointRelative = stableRuntimeEntrypoint(input.platform);
  if (files.find(({ path }) => path === entrypointRelative)?.modeClass !== 'EXECUTABLE_0755') {
    throw invalid('runtime entrypoint is missing or not executable');
  }
  const inventory = Object.freeze({
    schema: 'SAPILUME_RUNTIME_INVENTORY_V1',
    nodeVersion: input.nodeVersion,
    platform: input.platform,
    arch: input.arch,
    entrypointRelative,
    files: Object.freeze(files),
  });
  const inventoryBytes = Buffer.from(canonicalJsonScj1(inventory, invalid), 'utf8');
  return Object.freeze({
    entrypointRelative,
    inventory,
    inventoryBytes,
    inventoryDigest: createHash('sha256').update(inventoryBytes).digest('hex'),
  });
}
