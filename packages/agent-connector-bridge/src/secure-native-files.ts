import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

interface SecureNativeFiles {
  assertDirectory(path: string): void;
  ensureDirectory(path: string): void;
  readFile(path: string, maxBytes: number): {
    readonly content: string;
    readonly dev: bigint;
    readonly ino: bigint;
    readonly size: number;
    readonly mtimeMs: number;
  };
  appendBoundedFile(path: string, content: string, maxBytes: number, retainedBytes: number): void;
  replaceFile(path: string, content: string): void;
  createFileIfMissingOrExact(path: string, content: string): boolean;
  removeFileIfExact(path: string, content: string): void;
}

const require = createRequire(import.meta.url);
const bindingPath = fileURLToPath(new URL('../build/Release/secure_files.node', import.meta.url));

export const secureNativeFiles = require(bindingPath) as SecureNativeFiles;
