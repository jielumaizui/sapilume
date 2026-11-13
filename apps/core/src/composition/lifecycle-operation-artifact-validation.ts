import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, readFileSync } from 'node:fs';
import { openRegularFileNoFollowSync } from '../platform/open-regular-file-no-follow.js';
import { join } from 'node:path';
import { readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import { parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import { lifecycleOperationArtifactInvalid as invalid } from './lifecycle-operation-artifact-contract.js';

export interface ManifestEntry {
  readonly path: string;
  readonly contentSchema: string;
  readonly bytes: number;
  readonly sha256: string;
}

export function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  return actual.length === expected.length && [...expected].sort().every((key, index) => actual[index] === key);
}

export function validateEntryRef(value: unknown, entries: readonly ManifestEntry[], expectedSchema: string): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid('artifact entry ref is not an object');
  const ref = value as Record<string, unknown>;
  if (
    !exactKeys(ref, ['path', 'contentSchema', 'bytes', 'sha256']) ||
    ref['contentSchema'] !== expectedSchema ||
    typeof ref['path'] !== 'string' ||
    !Number.isSafeInteger(ref['bytes']) ||
    typeof ref['sha256'] !== 'string'
  ) {
    throw invalid('artifact entry ref contract is invalid');
  }
  const matching = entries.filter(
    (entry) => entry.path === ref['path'] && entry.contentSchema === ref['contentSchema'] && entry.bytes === ref['bytes'] && entry.sha256 === ref['sha256'],
  );
  if (matching.length !== 1) throw invalid('artifact entry ref does not resolve exactly once');
}

export function validateActionPlanContent(content: string, bytes: number, entries: readonly ManifestEntry[]): Set<string> {
  const parsed = parseCanonicalJsonScj1(content, invalid, { maximumBytes: bytes });
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalid('action plan is not an object');
  const value = parsed as Record<string, unknown>;
  if (
    !exactKeys(value, ['schema', 'actions']) ||
    value['schema'] !== 'LIFECYCLE_ACTION_PLAN_V1' ||
    !Array.isArray(value['actions']) ||
    value['actions'].length > 256
  )
    throw invalid('action plan envelope is invalid');
  const claimed = new Set<string>();
  value['actions'].forEach((raw, ordinal) => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw invalid('action plan item is not an object');
    const action = raw as Record<string, unknown>;
    if (
      !exactKeys(action, ['ordinal', 'ownerKind', 'actionKind', 'objectRef']) ||
      action['ordinal'] !== ordinal ||
      ![
        'SERVICE',
        'IDENTITY',
        'CREDENTIAL',
        'EXTERNAL_EFFECT',
        'EXTERNAL_ASSET',
        'DATA',
        'EXECUTABLE',
        'MANAGED_OUTPUT',
        'INSTALL_CONTAINER',
        'INSTALL_LOG',
      ].includes(String(action['ownerKind'])) ||
      !['CREATE', 'REPLACE', 'DELETE', 'REGISTER', 'UNREGISTER'].includes(String(action['actionKind'])) ||
      (['INSTALL_CONTAINER', 'INSTALL_LOG'].includes(String(action['ownerKind'])) &&
        (action['actionKind'] !== 'CREATE' || !entries.some(({ contentSchema }) => contentSchema === 'INSTALL_FACTS_V1'))) ||
      typeof action['objectRef'] !== 'string' ||
      Buffer.byteLength(action['objectRef']) < 1 ||
      Buffer.byteLength(action['objectRef']) > 8192
    ) {
      throw invalid('action plan item contract is invalid');
    }
    const stateNames =
      action['actionKind'] === 'CREATE' || action['actionKind'] === 'REGISTER'
        ? ['after']
        : action['actionKind'] === 'REPLACE'
          ? ['before', 'after']
          : ['before'];
    for (const stateName of stateNames) {
      const path = `action-states/${String(ordinal).padStart(3, '0')}/${stateName}.bin`;
      const expectedSchema = action['ownerKind'] === 'CREDENTIAL' ? 'LIFECYCLE_CREDENTIAL_ACCOUNT_OBSERVATION_V1' : 'LIFECYCLE_ACTION_STATE_BYTES_V1';
      if (entries.filter((entry) => entry.path === path && entry.contentSchema === expectedSchema).length !== 1) {
        throw invalid('action state mapping is incomplete or ambiguous');
      }
      claimed.add(path);
    }
  });
  return claimed;
}

export function validateCredentialObservation(content: string, bytes: number): void {
  const parsed = parseCanonicalJsonScj1(content, invalid, { maximumBytes: bytes });
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalid('credential observation is not an object');
  const value = parsed as Record<string, unknown>;
  if (
    !exactKeys(value, ['schema', 'service', 'account', 'presence']) ||
    value['schema'] !== 'LIFECYCLE_CREDENTIAL_ACCOUNT_OBSERVATION_V1' ||
    typeof value['service'] !== 'string' ||
    typeof value['account'] !== 'string' ||
    !['ABSENT', 'PRESENT'].includes(String(value['presence']))
  ) {
    throw invalid('credential observation contract is invalid');
  }
}

export function validateActionPlansFromDisk(root: string, entries: readonly ManifestEntry[]): void {
  const claimed = new Set<string>();
  for (const entry of entries.filter(({ contentSchema }) => contentSchema === 'LIFECYCLE_ACTION_PLAN_V1')) {
    const content = readUtf8RegularFileNoFollow(join(root, entry.path), entry.bytes);
    if (content.identity.size !== entry.bytes || createHash('sha256').update(Buffer.from(content.content, 'utf8')).digest('hex') !== entry.sha256) {
      throw invalid('action plan bytes differ from the manifest');
    }
    for (const path of validateActionPlanContent(content.content, entry.bytes, entries)) claimed.add(path);
  }
  for (const entry of entries.filter(({ contentSchema }) => contentSchema === 'LIFECYCLE_CREDENTIAL_ACCOUNT_OBSERVATION_V1')) {
    const content = readUtf8RegularFileNoFollow(join(root, entry.path), entry.bytes);
    validateCredentialObservation(content.content, entry.bytes);
  }
  for (const entry of entries.filter(({ path }) => path.startsWith('action-states/'))) {
    if (!claimed.has(entry.path)) throw invalid('artifact contains an unclaimed action state');
  }
}

export function readEntryBytes(path: string, expected: ManifestEntry): Buffer {
  const before = lstatSync(path, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size !== BigInt(expected.bytes)) {
    throw invalid('action state is not the expected regular file');
  }
  const descriptor = openRegularFileNoFollowSync(path);
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    if (opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size) {
      throw invalid('action state identity changed while opening');
    }
    const content = readFileSync(descriptor);
    if (createHash('sha256').update(content).digest('hex') !== expected.sha256) {
      throw invalid('action state bytes differ from the manifest');
    }
    return content;
  } finally {
    closeSync(descriptor);
  }
}
