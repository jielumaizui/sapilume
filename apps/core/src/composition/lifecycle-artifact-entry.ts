import { createHash } from 'node:crypto';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import type { LifecycleOperationArtifactEntry } from './lifecycle-operation-artifact.js';

export const sha256Bytes = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

export function scj1Bytes(value: unknown, invalid: (detail: string) => Error): Buffer {
  return Buffer.from(canonicalJsonScj1(value, invalid), 'utf8');
}

export function lifecycleArtifactEntry(
  path: string,
  contentSchema: string,
  content: Uint8Array,
): LifecycleOperationArtifactEntry {
  return Object.freeze({ path, contentSchema, content });
}

export function lifecycleArtifactEntryRef(value: LifecycleOperationArtifactEntry) {
  return Object.freeze({
    path: value.path,
    contentSchema: value.contentSchema,
    bytes: value.content.length,
    sha256: sha256Bytes(value.content),
  });
}
