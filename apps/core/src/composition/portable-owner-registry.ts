import type { PortableExportOriginFact } from './portable-export-origins.js';
import type { PortableOwnerCodec, PortableOwnerExportSources, PortableOwnerRestoreRecord, PortableOwnerRestoreWritePort } from './portable-owner-records.js';

const OWNER_IDS = ['user-control', 'data-lifecycle', 'source-evidence', 'cognition'] as const;

/**
 * Build-time round-trip registry guard. The same four entries own export and
 * restore dispatch; no runtime discovery or compatibility fallback exists.
 */
function validateRegistry(codecs: readonly PortableOwnerCodec[]): void {
  if (codecs.length !== OWNER_IDS.length) throw new Error('PORTABLE_OWNER_REGISTRY_INVALID');
  for (const [ordinal, codec] of codecs.entries()) {
    if (
      codec.ownerId !== OWNER_IDS[ordinal] ||
      codec.ownerOrdinal !== ordinal ||
      codec.segmentVersion !== 1 ||
      codec.criticality !== 'CANONICAL_CRITICAL' ||
      codec.writeCompatibility !== 1 ||
      codec.readCompatibility.length !== 1 ||
      codec.readCompatibility[0] !== 1
    )
      throw new Error('PORTABLE_OWNER_REGISTRY_INVALID');
  }
}

export function collectPortableOriginFacts(codecs: readonly PortableOwnerCodec[], sources: PortableOwnerExportSources): Iterable<PortableExportOriginFact> {
  validateRegistry(codecs);
  return (function* (): Iterable<PortableExportOriginFact> {
    for (const codec of codecs) yield* codec.collectOriginFacts(sources);
  })();
}

export async function restorePortableOwnerRecord(
  codecs: readonly PortableOwnerCodec[],
  targets: readonly PortableOwnerRestoreWritePort[],
  record: PortableOwnerRestoreRecord,
): Promise<void> {
  validateRegistry(codecs);
  if (targets.length !== OWNER_IDS.length || targets.some((target, ordinal) => target.ownerId !== OWNER_IDS[ordinal])) {
    throw new Error('PORTABLE_OWNER_REGISTRY_INVALID');
  }
  const codec = codecs[record.ownerOrdinal];
  if (codec === undefined || codec.ownerId !== record.ownerId) throw new Error('PORTABLE_OWNER_REGISTRY_INVALID');
  await codec.restore(targets[record.ownerOrdinal]!, record);
}
