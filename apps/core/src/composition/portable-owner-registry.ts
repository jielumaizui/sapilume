import type { PortableExportOriginFact } from './portable-export-origins.js';
import type { PortableExportCodec } from './portable-owner-records.js';

const OWNER_IDS = ['user-control', 'data-lifecycle', 'source-evidence', 'cognition'] as const;

/**
 * Build-time registry guard and the first phase of portable export. The
 * registry has exactly four C entries; no runtime discovery or fallback path
 * exists.
 */
export function collectPortableExportOriginFacts(
  codecs: readonly PortableExportCodec[],
): Iterable<PortableExportOriginFact> {
  if (codecs.length !== OWNER_IDS.length) throw new Error('PORTABLE_OWNER_REGISTRY_INVALID');
  return (function* (): Iterable<PortableExportOriginFact> {
    for (const [ordinal, codec] of codecs.entries()) {
      if (
        codec.ownerId !== OWNER_IDS[ordinal] || codec.ownerOrdinal !== ordinal || codec.segmentVersion !== 1
        || codec.criticality !== 'CANONICAL_CRITICAL' || codec.writeCompatibility !== 1
      ) throw new Error('PORTABLE_OWNER_REGISTRY_INVALID');
      yield* codec.collectOriginFacts();
    }
  })();
}
