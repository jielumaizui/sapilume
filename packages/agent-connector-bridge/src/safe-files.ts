import { secureNativeFiles } from './secure-native-files.js';

export class ConnectorPathRejected extends Error {
  constructor(
    readonly code: string,
    path: string,
    nativeMessage?: string,
  ) {
    super(nativeMessage ?? `${code}: ${path}`);
    this.name = 'ConnectorPathRejected';
  }
}

export interface RegularFileSnapshot {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: number;
  readonly mtimeMs: number;
}

function translateNativePathError(error: unknown, path: string): never {
  const nativeError = error instanceof Error ? (error as NodeJS.ErrnoException) : undefined;
  const candidate = nativeError?.code;
  const code = typeof candidate === 'string' ? candidate : 'CONNECTOR_PATH_OPERATION_FAILED';
  if (code === 'ENOENT') {
    const missing = new Error(`ENOENT: ${path}`) as NodeJS.ErrnoException;
    missing.code = 'ENOENT';
    throw missing;
  }
  throw new ConnectorPathRejected(code, path, nativeError?.message);
}

/** Rejects a directory that cannot be reached solely through real directory handles. */
export function assertNonSymlinkDirectory(path: string): void {
  try {
    secureNativeFiles.assertDirectory(path);
  } catch (error) {
    translateNativePathError(error, path);
  }
}

/** Creates every missing component through an already-open real parent directory. */
export function ensureNonSymlinkDirectory(path: string): void {
  try {
    secureNativeFiles.ensureDirectory(path);
  } catch (error) {
    translateNativePathError(error, path);
  }
}

/** Reads one regular file through a stable no-follow descriptor anchored at the filesystem root. */
export function readUtf8RegularFileNoFollow(
  path: string,
  maxBytes: number,
): {
  readonly content: string;
  readonly identity: RegularFileSnapshot;
} {
  try {
    const result = secureNativeFiles.readFile(path, maxBytes);
    return {
      content: result.content,
      identity: {
        dev: result.dev,
        ino: result.ino,
        size: result.size,
        mtimeMs: result.mtimeMs,
      },
    };
  } catch (error) {
    translateNativePathError(error, path);
  }
}

/** Appends and trims one diagnostics stream while holding a real-file lock. */
export function appendBoundedUtf8RegularFileNoFollow(path: string, content: string, maxBytes: number, retainedBytes: number): void {
  try {
    secureNativeFiles.appendBoundedFile(path, content, maxBytes, retainedBytes);
  } catch (error) {
    translateNativePathError(error, path);
  }
}

/** Atomically replaces one regular file through a root-anchored no-follow parent descriptor. */
export function replaceUtf8RegularFileNoFollow(path: string, content: string): void {
  try {
    secureNativeFiles.replaceFile(path, content);
  } catch (error) {
    translateNativePathError(error, path);
  }
}

/** Replaces one regular file only while its complete bytes still equal the caller's snapshot. */
export function replaceUtf8RegularFileIfExact(path: string, expectedContent: string, content: string): void {
  try {
    secureNativeFiles.replaceFileIfExact(path, expectedContent, content);
  } catch (error) {
    translateNativePathError(error, path);
  }
}

/** Atomically replaces one stable owner-only file, sealing its Windows DACL before publication. */
export function replaceOwnerOnlyUtf8RegularFileNoFollow(path: string, content: string): void {
  try {
    secureNativeFiles.replaceOwnerOnlyFile(path, content);
  } catch (error) {
    translateNativePathError(error, path);
  }
}

/** Creates a file only when absent; an existing file must match byte-for-byte. */
export function createUtf8RegularFileIfMissingOrExact(path: string, content: string): boolean {
  try {
    return secureNativeFiles.createFileIfMissingOrExact(path, content);
  } catch (error) {
    translateNativePathError(error, path);
  }
}

/** Deletes only a file that still contains the expected owned bytes. */
export function removeUtf8RegularFileIfExact(path: string, content: string): void {
  try {
    secureNativeFiles.removeFileIfExact(path, content);
  } catch (error) {
    translateNativePathError(error, path);
  }
}

/** Deletes exact owned bytes and treats an already-absent file as completed. */
export function removeUtf8RegularFileIfMissingOrExact(path: string, content: string): void {
  try {
    secureNativeFiles.removeFileIfExact(path, content);
  } catch (error) {
    if (error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
    translateNativePathError(error, path);
  }
}

/** Applies the fixed protected DACL only after native code proves current-user ownership. */
export function sealWindowsOwnerOnlyPath(path: string, directory: boolean): void {
  try {
    secureNativeFiles.sealWindowsOwnerOnlyPath(path, directory);
  } catch (error) {
    translateNativePathError(error, path);
  }
}

/** Verifies the exact protected DACL without weakening or repairing an existing path. */
export function assertWindowsOwnerOnlyPath(path: string, directory: boolean): void {
  try {
    secureNativeFiles.assertWindowsOwnerOnlyPath(path, directory);
  } catch (error) {
    translateNativePathError(error, path);
  }
}
