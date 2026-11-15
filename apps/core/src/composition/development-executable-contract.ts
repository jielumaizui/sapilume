import { nativeExecutableArtifactPaths } from './native-executable-artifact-paths.js';
import { createHash } from 'node:crypto';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import type { ArtifactFileV1 } from './artifact-tree.js';
import { parseArtifactPathV1, validateArtifactPathSetV1 } from './fs-target-discipline.js';

export const DEVELOPMENT_CORE_ENTRYPOINT = 'core/main.mjs';
export const DEVELOPMENT_CANDIDATE_ENTRYPOINT = 'candidate/main.mjs';
export const DEVELOPMENT_UI_ROOT = 'control-center';
const DEVELOPMENT_EXECUTABLE_PATH_DECLARATIONS = Object.freeze([DEVELOPMENT_CANDIDATE_ENTRYPOINT, DEVELOPMENT_CORE_ENTRYPOINT]);

export function developmentExecutablePaths(platform: NodeJS.Platform = process.platform): ReadonlySet<string> {
  return new Set([...DEVELOPMENT_EXECUTABLE_PATH_DECLARATIONS, ...nativeExecutableArtifactPaths(platform)]);
}

export class DevelopmentExecutableInvalid extends Error {
  readonly code = 'DEVELOPMENT_EXECUTABLE_INVALID';
  constructor(detail: string) {
    super(`Sapilume development executable is invalid: ${detail}`);
    this.name = 'DevelopmentExecutableInvalid';
  }
}

const invalid = (detail: string): DevelopmentExecutableInvalid => new DevelopmentExecutableInvalid(detail);
const digest = (bytes: Buffer): Buffer => createHash('sha256').update(bytes).digest();

function lengthFrame(bytes: Buffer): Buffer {
  const length = Buffer.allocUnsafe(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

function sortedFiles(files: readonly ArtifactFileV1[]): readonly ArtifactFileV1[] {
  if (files.length < 1 || files.length > 100_000) throw invalid('file denominator is empty or oversized');
  const parsed = validateArtifactPathSetV1(
    files.map(({ path }) => path),
    invalid,
  );
  const byKey = new Map(parsed.map((path) => [path.pathComparisonKey, path]));
  const sorted = [...files].sort((left, right) => {
    const leftKey = parseArtifactPathV1(left.path, invalid).pathComparisonKey;
    const rightKey = parseArtifactPathV1(right.path, invalid).pathComparisonKey;
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
  let totalBytes = 0;
  for (const file of sorted) {
    if (
      !Number.isSafeInteger(file.bytes) ||
      file.bytes < 0 ||
      file.bytes > 2 * 1024 ** 3 ||
      !/^[0-9a-f]{64}$/u.test(file.sha256) ||
      byKey.get(parseArtifactPathV1(file.path, invalid).pathComparisonKey) === undefined
    ) {
      throw invalid('file descriptor is malformed');
    }
    totalBytes += file.bytes;
    if (totalBytes > 4 * 1024 ** 3) throw invalid('file denominator exceeds its aggregate byte bound');
  }
  const entrypoint = sorted.find(({ path }) => path === DEVELOPMENT_CORE_ENTRYPOINT);
  if (entrypoint?.modeClass !== 'EXECUTABLE_0755') throw invalid('Core entrypoint is missing or not executable');
  if (!sorted.some(({ path, modeClass }) => path === `${DEVELOPMENT_UI_ROOT}/index.html` && modeClass === 'REGULAR_0644')) {
    throw invalid('Control Center index is missing');
  }
  return Object.freeze(
    sorted.map(({ path, bytes, sha256, modeClass }) =>
      Object.freeze({
        path,
        bytes,
        sha256,
        modeClass,
      }),
    ),
  );
}

export function developmentExecutableContract(input: {
  readonly platform: 'darwin' | 'win32';
  readonly arch: 'x64' | 'arm64';
  readonly files: readonly ArtifactFileV1[];
}): {
  readonly descriptorBytes: Buffer;
  readonly buildIdentity: string;
  readonly inventory: Readonly<Record<string, unknown>>;
  readonly inventoryBytes: Buffer;
  readonly executableInventoryDigest: string;
} {
  const files = sortedFiles(input.files);
  const descriptor = {
    schema: 'SAPILUME_DEVELOPMENT_BUILD_INPUT_V1',
    platform: input.platform,
    arch: input.arch,
    entrypointRelative: DEVELOPMENT_CORE_ENTRYPOINT,
    uiRootRelative: DEVELOPMENT_UI_ROOT,
    files,
  };
  const descriptorBytes = Buffer.from(canonicalJsonScj1(descriptor, invalid), 'utf8');
  const buildIdentity = digest(Buffer.concat([Buffer.from('sapilume-development-build/v1\0', 'ascii'), lengthFrame(descriptorBytes)])).toString('base64url');
  if (buildIdentity.length !== 43) throw invalid('build identity length is invalid');
  const inventory = Object.freeze({
    schema: 'SAPILUME_EXECUTABLE_GENERATION_V1',
    buildIdentity,
    platform: input.platform,
    arch: input.arch,
    entrypointRelative: DEVELOPMENT_CORE_ENTRYPOINT,
    uiRootRelative: DEVELOPMENT_UI_ROOT,
    files,
  });
  const inventoryBytes = Buffer.from(canonicalJsonScj1(inventory, invalid), 'utf8');
  return Object.freeze({
    descriptorBytes,
    buildIdentity,
    inventory,
    inventoryBytes,
    executableInventoryDigest: digest(inventoryBytes).toString('hex'),
  });
}
