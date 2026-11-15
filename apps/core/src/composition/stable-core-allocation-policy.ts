import { createHash } from 'node:crypto';
import type { ArtifactFileV1 } from './artifact-tree.js';

export const CORE_ALLOCATION_POLICY_PATH = 'core/allocation-policy.v1';
export const CORE_ALLOCATION_POLICY_BYTES = 'SAPILUME_MACOS_NANO_SPACE_V1\n';
const policyDigest = createHash('sha256').update(CORE_ALLOCATION_POLICY_BYTES).digest('hex');
const reexecutionKey = 'SAPILUME_ALLOCATION_REEXEC';
const keys = ['MallocSpaceEfficient', 'MallocNanoZone'] as const;
export type CoreAllocationPolicy = 'INHERITED' | 'MACOS_NANO_SPACE_V1';
const invalid = (): Error => new Error('STABLE_CORE_ALLOCATION_POLICY_INVALID');

/** Policy belongs to the attested executable inventory, never to mutable service state. */
export function coreAllocationPolicy(files: readonly ArtifactFileV1[], platform: string): CoreAllocationPolicy {
  const file = files.find(({ path }) => path === CORE_ALLOCATION_POLICY_PATH);
  if (file === undefined) return 'INHERITED';
  if (
    platform !== 'darwin' ||
    file.sha256 !== policyDigest ||
    file.bytes !== Buffer.byteLength(CORE_ALLOCATION_POLICY_BYTES) ||
    file.modeClass !== 'REGULAR_0644'
  ) {
    throw invalid();
  }
  return 'MACOS_NANO_SPACE_V1';
}

/**
 * An exec handoff is ephemeral and same-PID. Preserve only the two overridden
 * values so a different selected generation can restore the exact preimage.
 * The caller releases its baton before exec and has not written a Core intent.
 */
export function allocationReexecutionEnvironment(policy: CoreAllocationPolicy, env: NodeJS.ProcessEnv, pid: number): NodeJS.ProcessEnv | undefined {
  const encoded = env[reexecutionKey];
  let previous: Array<string | null> | undefined;
  if (encoded !== undefined) {
    if (encoded.length > 16_384) throw invalid();
    let value: unknown;
    try {
      value = JSON.parse(encoded);
    } catch {
      throw invalid();
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw invalid();
    const row = value as Record<string, unknown>;
    if (
      Object.keys(row).sort().join(',') !== 'pid,previous' ||
      row['pid'] !== pid ||
      !Array.isArray(row['previous']) ||
      row['previous'].length !== 2 ||
      !row['previous'].every((item: unknown) => item === null || (typeof item === 'string' && item.length <= 4096 && !item.includes('\0')))
    )
      throw invalid();
    previous = row['previous'] as Array<string | null>;
  }
  if (policy === 'INHERITED') {
    if (previous === undefined) return undefined;
    const restored = { ...env };
    delete restored[reexecutionKey];
    for (const [index, key] of keys.entries()) {
      const value = previous[index];
      if (value == null) delete restored[key];
      else restored[key] = value;
    }
    return restored;
  }
  if (keys.every((key) => env[key] === '1')) return undefined;
  // A completed exec must have applied both values. Never enter an exec loop.
  if (previous !== undefined) throw invalid();
  const values = keys.map((key) => env[key] ?? null);
  if (values.some((value) => value !== null && (value.length > 4096 || value.includes('\0')))) throw invalid();
  return { ...env, MallocSpaceEfficient: '1', MallocNanoZone: '1', [reexecutionKey]: JSON.stringify({ pid, previous: values }) };
}

/** Do not propagate the launcher's handoff to Core children. */
export function finishAllocationReexecution(env: NodeJS.ProcessEnv): void {
  delete env[reexecutionKey];
}
