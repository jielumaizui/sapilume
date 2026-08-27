import { fstatSync, lstatSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { secureNativeFiles } from '@sapilume/agent-connector-bridge/secure-native-files';
import { windowsResourceCleanupPolicy } from '../support/resource-cleanup.js';
import type { ArtifactCopySecurity, ArtifactCopySecurityInput, ArtifactCopySecuritySession } from './artifact-materializer.js';
import { parseArtifactPathV1 } from './artifact-path-v1.js';
import { type DirectoryIdentity, ownerOnlyDirectoryIdentity, type RegularFileIdentity, regularFileIdentity, sameDirectory } from './fs-target-discipline.js';

const COPY_CHUNK_BYTES = 1024 * 1024;

/** Windows owns artifact security verification and reuses one bounded buffer/cache per publication. */
export const windowsArtifactCopySecurity: ArtifactCopySecurity = Object.freeze({
  cleanup: windowsResourceCleanupPolicy,
  cleanupPublishedFailure: true,
  begin: (input: ArtifactCopySecurityInput): ArtifactCopySecuritySession => {
    const invalid = input.invalid;
    let root = input.stagingRoot;
    const chunk = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
    const directories = new Map<string, DirectoryIdentity>([['', root]]);
    const files = new Map<string, RegularFileIdentity>();
    let openFileIdentity: Pick<RegularFileIdentity, 'dev' | 'ino' | 'size'> | null = null;
    const verify = (expected: DirectoryIdentity): DirectoryIdentity => {
      const current = ownerOnlyDirectoryIdentity(expected.path, invalid);
      if (!sameDirectory(current, expected)) throw invalid('artifact parent identity changed during materialization');
      return current;
    };
    const parentIdentity = (components: readonly string[]): DirectoryIdentity => {
      let expected = directories.get('')!;
      for (let depth = 1; depth <= components.length; depth += 1) {
        const path = components.slice(0, depth);
        const key = path.map((component) => component.toLowerCase()).join('/');
        const cached = directories.get(key);
        if (cached !== undefined) {
          expected = cached;
          continue;
        }
        const child = secureNativeFiles.createOwnerOnlyDirectory(expected.path, BigInt(expected.dev), BigInt(expected.ino), components[depth - 1]!);
        const current = { path: child.path, dev: child.dev, ino: child.ino };
        directories.set(key, current);
        expected = current;
      }
      return verify(expected);
    };
    verify(root);
    return {
      parentIdentity(parentComponents) {
        return parentIdentity(parentComponents);
      },
      copyChunk: () => chunk,
      finalizeOpenFile(fd) {
        if (openFileIdentity !== null) throw invalid('artifact file finalization overlapped');
        const opened = fstatSync(fd, { bigint: true });
        if (!opened.isFile() || opened.nlink !== 1n || opened.dev === 0n || opened.ino === 0n || !Number.isSafeInteger(Number(opened.size))) {
          throw invalid('artifact open file identity is invalid');
        }
        openFileIdentity = { dev: opened.dev, ino: opened.ino, size: Number(opened.size) };
      },
      finalizeClosedFile(path) {
        const expected = openFileIdentity;
        if (expected === null) throw invalid('artifact open file identity is absent');
        const finalized = regularFileIdentity(path, invalid, { ownerOnly: true, requireSingleLink: true });
        if (finalized.dev !== expected.dev || finalized.ino !== expected.ino || finalized.size !== expected.size) {
          throw invalid('artifact file identity changed before closed-file verification');
        }
        const relativePath = parseArtifactPathV1(relative(root.path, finalized.path).replaceAll('\\', '/'), invalid);
        files.set(relativePath.pathComparisonKey, finalized);
        openFileIdentity = null;
      },
      rebindPublishedRoot(publishedRoot) {
        const current = ownerOnlyDirectoryIdentity(publishedRoot.path, invalid);
        if (!sameDirectory(current, root) || !sameDirectory(current, publishedRoot)) {
          throw invalid('artifact root identity changed during publication');
        }
        const previousRoot = root;
        root = current;
        for (const [key, expected] of directories) {
          const suffix = relative(previousRoot.path, expected.path);
          directories.set(key, { ...expected, path: suffix.length === 0 ? root.path : join(root.path, suffix) });
        }
        for (const expected of directories.values()) verify(expected);
      },
      attestTree(input) {
        const rootBefore = verify(root);
        const actualDirectories = new Map<string, string>();
        const actualFiles = new Map<string, string>();
        const pending: Array<{ readonly path: string; readonly components: readonly string[] }> = [{ path: root.path, components: [] }];
        while (pending.length > 0) {
          const current = pending.pop()!;
          for (const name of readdirSync(current.path).sort().reverse()) {
            const components = [...current.components, name];
            const parsed = parseArtifactPathV1(components.join('/'), invalid);
            const path = join(current.path, name);
            const metadata = lstatSync(path, { bigint: true });
            if (metadata.isSymbolicLink()) throw invalid('artifact security attestation found a link or reparse point');
            if (metadata.isDirectory()) {
              if (actualDirectories.has(parsed.pathComparisonKey) || actualFiles.has(parsed.pathComparisonKey)) {
                throw invalid('artifact security attestation found a case-aliased path');
              }
              actualDirectories.set(parsed.pathComparisonKey, parsed.path);
              const currentDirectory = ownerOnlyDirectoryIdentity(path, invalid);
              const expectedDirectory = directories.get(parsed.pathComparisonKey);
              if (expectedDirectory !== undefined && !sameDirectory(currentDirectory, expectedDirectory)) {
                throw invalid('artifact parent identity changed during materialization');
              }
              directories.set(parsed.pathComparisonKey, currentDirectory);
              pending.push({ path, components });
            } else if (metadata.isFile()) {
              if (actualFiles.has(parsed.pathComparisonKey) || actualDirectories.has(parsed.pathComparisonKey)) {
                throw invalid('artifact security attestation found a case-aliased path');
              }
              actualFiles.set(parsed.pathComparisonKey, parsed.path);
              const currentFile = regularFileIdentity(path, invalid, { ownerOnly: true, requireSingleLink: true });
              const expectedFile = files.get(parsed.pathComparisonKey);
              if (
                expectedFile !== undefined &&
                (currentFile.dev !== expectedFile.dev ||
                  currentFile.ino !== expectedFile.ino ||
                  currentFile.size !== expectedFile.size ||
                  currentFile.mtimeNs !== expectedFile.mtimeNs ||
                  currentFile.changeNs !== expectedFile.changeNs)
              ) {
                throw invalid('artifact file identity changed during materialization');
              }
              files.set(parsed.pathComparisonKey, currentFile);
            } else {
              throw invalid('artifact security attestation found an unsupported object');
            }
          }
        }
        const expectedDirectories = new Map(
          input.directories.map((path) => {
            const parsed = parseArtifactPathV1(path, invalid);
            return [parsed.pathComparisonKey, parsed.path] as const;
          }),
        );
        if (actualDirectories.size !== expectedDirectories.size || [...actualDirectories.keys()].some((key) => !expectedDirectories.has(key))) {
          throw invalid('artifact directory denominator changed during materialization');
        }
        const expectedFiles = new Map(
          input.files.map((path) => {
            const parsed = parseArtifactPathV1(path, invalid);
            return [parsed.pathComparisonKey, parsed.path] as const;
          }),
        );
        if (actualFiles.size !== expectedFiles.size || [...actualFiles.keys()].some((key) => !expectedFiles.has(key))) {
          throw invalid('artifact file denominator changed during materialization');
        }
        const rootAfter = verify(root);
        if (!sameDirectory(rootBefore, rootAfter)) throw invalid('artifact root identity changed during security attestation');
      },
    };
  },
});
