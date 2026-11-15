import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, readdirSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { parseArtifactPathV1, validateArtifactPathSetV1 } from './fs-target-discipline.js';

export interface ArtifactFileV1 {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly modeClass: 'REGULAR_0644' | 'EXECUTABLE_0755';
}

export interface ArtifactTreeInput {
  readonly root: string;
  readonly invalid: (detail: string) => Error;
  readonly maximumFiles?: number | undefined;
  readonly maximumFileBytes?: number | undefined;
  readonly maximumTotalBytes?: number | undefined;
  readonly executablePaths?: ReadonlySet<string> | undefined;
}

export function walkArtifactFilesV1WithOpen(input: ArtifactTreeInput, openRegularFileNoFollow: (path: string) => number): readonly ArtifactFileV1[] {
  const maximumFiles = input.maximumFiles ?? 100_000;
  const maximumFileBytes = input.maximumFileBytes ?? 2 * 1024 ** 3;
  const maximumTotalBytes = input.maximumTotalBytes ?? 4 * 1024 ** 3;
  const rootMetadata = lstatSync(input.root, { bigint: true });
  if (!rootMetadata.isDirectory() || rootMetadata.isSymbolicLink()) throw input.invalid('artifact root is not a direct directory');
  const pending: Array<{ absolute: string; components: string[] }> = [{ absolute: input.root, components: [] }];
  const files: ArtifactFileV1[] = [];
  let totalBytes = 0;
  let chunk: Buffer | undefined;
  while (pending.length > 0) {
    const directory = pending.pop()!;
    const names = readdirSync(directory.absolute).sort().reverse();
    for (const name of names) {
      const components = [...directory.components, name];
      const path = components.join('/');
      const parsed = parseArtifactPathV1(path, input.invalid);
      const absolute = join(directory.absolute, name);
      const metadata = lstatSync(absolute, { bigint: true });
      if (metadata.isSymbolicLink()) throw input.invalid('artifact inventory contains a link or reparse point');
      if (metadata.isDirectory()) {
        pending.push({ absolute, components });
        continue;
      }
      if (!metadata.isFile() || metadata.nlink !== 1n || metadata.size > BigInt(maximumFileBytes))
        throw input.invalid('artifact inventory contains an unsupported, linked or oversized object');
      const bytes = Number(metadata.size);
      if (!Number.isSafeInteger(bytes)) throw input.invalid('artifact file size is unsafe');
      totalBytes += bytes;
      if (files.length >= maximumFiles || totalBytes > maximumTotalBytes) throw input.invalid('artifact inventory exceeds its aggregate bound');
      const actualMode = Number(metadata.mode & 0o777n);
      const executable = input.executablePaths?.has(parsed.pathComparisonKey) ?? actualMode === 0o700;
      if (process.platform !== 'win32' && actualMode !== (executable ? 0o700 : 0o600))
        throw input.invalid('artifact file does not match SAPILUME_OWNER_ONLY_V1 mode');
      const hash = createHash('sha256');
      const fd = openRegularFileNoFollow(absolute);
      try {
        const opened = fstatSync(fd, { bigint: true });
        if (opened.dev !== metadata.dev || opened.ino !== metadata.ino || opened.size !== metadata.size || opened.mtimeNs !== metadata.mtimeNs) {
          throw input.invalid('artifact identity changed before hashing');
        }
        const requiredBytes = Math.min(1024 * 1024, bytes);
        if (chunk === undefined || chunk.length < requiredBytes) {
          // Geometric growth bounds scratch requests across this synchronous walk.
          const capacity = requiredBytes === 0 ? 0 : 2 ** Math.ceil(Math.log2(requiredBytes));
          chunk = Buffer.allocUnsafe(capacity);
        }
        for (let position = 0; position < bytes; ) {
          const read = readSync(fd, chunk, 0, Math.min(chunk.length, bytes - position), position);
          if (read <= 0) throw input.invalid('artifact hashing made no progress');
          hash.update(chunk.subarray(0, read));
          position += read;
        }
      } finally {
        closeSync(fd);
      }
      const after = lstatSync(absolute, { bigint: true });
      if (after.dev !== metadata.dev || after.ino !== metadata.ino || after.size !== metadata.size || after.mtimeNs !== metadata.mtimeNs) {
        throw input.invalid('artifact identity changed during hashing');
      }
      files.push({
        path,
        bytes,
        sha256: hash.digest('hex'),
        modeClass: executable ? 'EXECUTABLE_0755' : 'REGULAR_0644',
      });
    }
  }
  validateArtifactPathSetV1(
    files.map(({ path }) => path),
    input.invalid,
  );
  return files.sort((left, right) => {
    const leftKey = parseArtifactPathV1(left.path, input.invalid).pathComparisonKey;
    const rightKey = parseArtifactPathV1(right.path, input.invalid).pathComparisonKey;
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
  });
}
