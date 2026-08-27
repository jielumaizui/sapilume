import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export function createPlatformReliabilityCheckContext(root, fail) {
  const read = (path) => readFileSync(join(root, path), 'utf8');
  return Object.freeze({
    root,
    fail,
    read,
    exists: (path) => existsSync(join(root, path)),
    listDirectory: (path) => readdirSync(join(root, path), { encoding: 'utf8' }),
    requireText(source, text, detail) {
      if (!source.includes(text)) fail(detail);
    },
    requireCount(source, text, expected, detail) {
      if (source.split(text).length - 1 !== expected) fail(detail);
    },
  });
}
