import { describe, expect, it } from 'vitest';

import type { PortableExportCodec, PortableOwnerId } from './portable-owner-records.js';
import { collectPortableExportOriginFacts } from './portable-owner-registry.js';

const ownerIds: readonly PortableOwnerId[] = ['user-control', 'data-lifecycle', 'source-evidence', 'cognition'];

function codec(ownerId: PortableOwnerId, ownerOrdinal: number): PortableExportCodec {
  return {
    ownerId,
    ownerOrdinal,
    segmentVersion: 1,
    criticality: 'CANONICAL_CRITICAL',
    writeCompatibility: 1,
    collectOriginFacts: function* () {},
    estimate: () => { throw new Error('not used by registry validation'); },
    records: () => [],
  };
}

function validRegistry(): PortableExportCodec[] {
  return ownerIds.map((ownerId, ordinal) => codec(ownerId, ordinal));
}

describe('portable owner registry', () => {
  it('accepts only the four build-time canonical owners in their frozen order', () => {
    expect([...collectPortableExportOriginFacts(validRegistry())]).toEqual([]);
  });

  it('rejects every malformed, duplicate, missing, or compatibility-drifted owner entry before collecting facts', () => {
    const valid = validRegistry();
    const cases: readonly PortableExportCodec[][] = [
      valid.slice(0, 3),
      [...valid, codec('cognition', 3)],
      valid.map((entry, index) => index === 1 ? { ...entry, ownerId: 'user-control' } as PortableExportCodec : entry),
      valid.map((entry, index) => index === 2 ? { ...entry, ownerOrdinal: 3 } as PortableExportCodec : entry),
      valid.map((entry, index) => index === 0 ? { ...entry, segmentVersion: 2 } as unknown as PortableExportCodec : entry),
      valid.map((entry, index) => index === 3 ? { ...entry, criticality: 'BEST_EFFORT' } as unknown as PortableExportCodec : entry),
      valid.map((entry, index) => index === 1 ? { ...entry, writeCompatibility: 2 } as unknown as PortableExportCodec : entry),
    ];

    for (const candidate of cases) {
      expect(() => [...collectPortableExportOriginFacts(candidate)]).toThrow('PORTABLE_OWNER_REGISTRY_INVALID');
    }
  });
});
