import { lstatSync, readFileSync } from 'node:fs';
import {
  LIFECYCLE_EXTERNAL_EFFECT_KINDS,
  type LifecycleExternalEffect,
  type LifecycleExternalEffectContext,
  type LifecycleExternalEffectRegistry,
} from './lifecycle-external-effects.js';

const invalid = (detail: string): Error => new Error(`LEGACY_EXTERNAL_EFFECT_SNAPSHOT_INVALID: ${detail}`);

/** Converts the strict legacy journal into exact canonical-owner observations before any profile mutation. */
export async function snapshotLegacyExternalEffects(input: {
  readonly inventoryPath: string;
  readonly registry: LifecycleExternalEffectRegistry;
  readonly context: LifecycleExternalEffectContext;
  readonly serviceEntry: { readonly kind: 'core-launch-agent' | 'core-windows-task'; readonly objectRef: string };
  readonly requireCurrentState?: boolean | undefined;
}): Promise<readonly LifecycleExternalEffect[]> {
  const metadata = lstatSync(input.inventoryPath, { bigint: true });
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1n || metadata.size > 1024n * 1024n) {
    throw invalid('legacy inventory is not one bounded regular file');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(input.inventoryPath, 'utf8'));
  } catch {
    throw invalid('legacy inventory is not valid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalid('legacy inventory is not an object');
  const file = parsed as Record<string, unknown>;
  if (
    JSON.stringify(Object.keys(file).sort()) !== JSON.stringify(['entries', 'updatedAtMs', 'version']) ||
    file['version'] !== 1 ||
    !Number.isSafeInteger(file['updatedAtMs']) ||
    !Array.isArray(file['entries'])
  ) {
    throw invalid('legacy inventory has unknown, missing, or invalid fields');
  }
  const entries = file['entries'].map((candidate) => {
    if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) throw invalid('legacy entry is not an object');
    const entry = candidate as Record<string, unknown>;
    if (
      JSON.stringify(Object.keys(entry).sort()) !== JSON.stringify(['action', 'kind', 'objectRef', 'revertAction']) ||
      typeof entry['kind'] !== 'string' ||
      (!LIFECYCLE_EXTERNAL_EFFECT_KINDS.includes(entry['kind'] as never) && !['core-launch-agent', 'core-windows-task'].includes(entry['kind'])) ||
      typeof entry['objectRef'] !== 'string' ||
      entry['objectRef'].length < 1 ||
      typeof entry['action'] !== 'string' ||
      entry['action'].length < 1 ||
      typeof entry['revertAction'] !== 'string' ||
      entry['revertAction'].length < 1
    )
      throw invalid('legacy entry is malformed');
    return { kind: entry['kind'], objectRef: entry['objectRef'] };
  });
  if (new Set(entries.map(({ kind }) => kind)).size !== entries.length) throw invalid('legacy inventory contains a duplicate kind');
  const serviceEntries = entries.filter(({ kind }) => kind === 'core-launch-agent' || kind === 'core-windows-task');
  if (serviceEntries.length !== 1 || serviceEntries[0]!.kind !== input.serviceEntry.kind || serviceEntries[0]!.objectRef !== input.serviceEntry.objectRef)
    throw invalid('legacy service journal entry differs');
  const effects = entries.filter(({ kind }) => kind !== 'core-launch-agent' && kind !== 'core-windows-task');
  const planned = await input.registry.planSubset(
    effects.map(({ kind }) => kind as LifecycleExternalEffect['kind']),
    input.context,
  );
  const byKind = new Map(effects.map((entry) => [entry.kind, entry.objectRef]));
  if (planned.length !== effects.length || planned.some((effect) => byKind.get(effect.kind) !== effect.objectRef)) {
    throw invalid('legacy journal denominator differs from canonical native owners');
  }
  if (input.requireCurrentState !== false && !(await input.registry.querySubset(planned, input.context))) {
    throw invalid('one or more journaled legacy effects do not match native state');
  }
  return planned;
}
