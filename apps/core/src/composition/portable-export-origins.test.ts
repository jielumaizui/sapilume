import { describe, expect, it } from 'vitest';
import type { CognitionPortableExportReadPort } from '../modules/cognition/portable-export-contract.js';
import type { DataLifecyclePortableExportReadPort } from '../modules/data-lifecycle/portable-export-contract.js';
import type { SourceEvidencePortableExportReadPort } from '../modules/source-evidence/portable-export-contract.js';
import type { UserControlPortableExportReadPort } from '../modules/user-control/portable-export-contract.js';
import { windowsPortableArchiveCryptoPolicy } from './portable-archive-crypto-policy.js';
import { freezePortableExportOrigins, type PortableExportOriginFact, PortableExportOriginError } from './portable-export-origins.js';
import { collectPortableOriginFacts } from './portable-owner-registry.js';
import { createPortableOwnerCodecs } from './portable-owner-records.js';

const userControl: UserControlPortableExportReadPort = {
  user: () => ({ userId: 'user-1', locale: 'en', onboardingStep: 'done', createdAtMs: 1, updatedAtMs: 1 }),
  modelProfileCandidates: function* () {},
  agentRegistrationFacts: function* () {
    yield { agentRegistrationId: 'agent-1', agentType: 'codex' };
  },
};

const dataLifecycle: DataLifecyclePortableExportReadPort = {
  restoreEpoch: () => ({ restoreEpoch: 0 }),
  deletionGenerations: function* () {
    yield { targetType: 'source', targetKey: 'source-1', generation: 2, updatedAtMs: 3 };
  },
  deletionTombstones: function* () {
    yield {
      tombstoneId: 'tombstone-1',
      targetType: 'source',
      targetKey: 'source-1',
      generation: 2,
      sourceGeneration: 4,
      sourceId: 'source-1',
      createdAtMs: 5,
    };
  },
};

function sourceEvidence(
  overrides: Partial<ReturnType<SourceEvidencePortableExportReadPort['originFacts']> extends Iterable<infer T> ? T : never> = {},
): SourceEvidencePortableExportReadPort {
  return {
    originFacts: function* () {
      yield {
        sourceId: 'source-1',
        userId: 'user-1',
        sourceKind: 'AGENT_CONVERSATION',
        sourceGeneration: 4,
        stableOriginKey: Buffer.from('native-stable-origin'),
        originAgentRegistrationId: 'agent-1',
        connectorInstallationId: 'installation-1',
        nativeSessionId: 'session-1',
        revisionCount: 1,
        acceptedLiveTurnCount: 1,
        acceptedHistoryTurnCount: 0,
        acceptedIdentityMismatchCount: 0,
        liveRevisionCount: 1,
        historyBackfillRevisionCount: 0,
        evidenceCount: 1,
        matchingOriginAgentEvidenceCount: 1,
        nonNullEvidenceAgentCount: 1,
        matchingHistoryStreamCount: 0,
        matchingHistorySurface: null,
        matchingHistoryReaderVersion: null,
        ...overrides,
      };
    },
    sources: function* () {},
    revisions: function* () {},
    representations: function* () {},
    evidence: function* () {},
    evidenceSpans: function* () {},
    contentMetadata: function* () {},
    contentPayloadChunks: () => null,
    folders: function* () {},
    organizations: function* () {},
  };
}

const cognition: CognitionPortableExportReadPort = {
  originFacts: function* () {
    yield {
      originKind: 'REVISION',
      primaryId: 'revision-1',
      provenance: 'NATIVE',
      operationId: 'operation-1',
      admissionDecisionId: null,
    };
  },
  cognitions: function* () {},
  revisions: function* () {},
  revisionParents: function* () {},
  revisionEvidence: function* () {},
  relations: function* () {},
  topics: function* () {},
  topicMemberships: function* () {},
  collections: function* () {},
  collectionItems: function* () {},
  collectionEdges: function* () {},
  judgmentStandardProposals: function* () {},
};

describe('portable export origin coordinator', () => {
  it('counts multibyte provenance against the exact frozen byte budget', () => {
    const suffix = '界'.repeat(1_000);
    const key = `00000${suffix}`;
    // JSON keys are already in SCJ1 order; all values are valid Unicode scalars.
    const factBytes =
      Buffer.byteLength(
        JSON.stringify({
          fact: { agentRegistrationId: key, agentType: 'codex' },
          key,
          ownerId: 'user-control',
          schema: 'PORTABLE_ORIGIN_FACT_V1',
        }),
        'utf8',
      ) + 4;
    const maximumFacts = Math.floor((64 * 1024 * 1024) / factBytes);
    function* facts(count: number): Iterable<PortableExportOriginFact> {
      for (let index = 0; index < count; index += 1) {
        const id = `${String(index).padStart(5, '0')}${suffix}`;
        yield { ownerId: 'user-control', kind: 'AGENT_REGISTRATION', key: id, agentRegistrationId: id, agentType: 'codex' };
      }
    }
    expect(maximumFacts).toBeLessThan(65_536);
    expect([...freezePortableExportOrigins({ originAliasKey: Buffer.alloc(32), facts: facts(maximumFacts) }).descriptors()]).toEqual([]);
    expect(() => freezePortableExportOrigins({ originAliasKey: Buffer.alloc(32), facts: facts(maximumFacts + 1) })).toThrowError(
      expect.objectContaining({ code: 'ORIGIN_FACT_LIMIT' }),
    );
  });

  it('keeps a Web source in the portable source inventory without exporting its search operation identity', () => {
    const origins = freezePortableExportOrigins({
      originAliasKey: Buffer.alloc(32, 0x5a),
      facts: collectPortableOriginFacts(createPortableOwnerCodecs(), {
        userControl,
        dataLifecycle,
        sourceEvidence: sourceEvidence({
          sourceKind: 'WEB',
          stableOriginKey: Buffer.from('private-search-operation-and-result-identity'),
          originAgentRegistrationId: null,
          connectorInstallationId: null,
          nativeSessionId: null,
          matchingOriginAgentEvidenceCount: 0,
          nonNullEvidenceAgentCount: 0,
        }),
        cognition,
      }),
    });
    expect([...origins.descriptors()]).toContainEqual(expect.objectContaining({ originClass: 'WEB', sourceKind: 'WEB', fidelity: 'CANONICAL' }));
    expect(JSON.stringify([...origins.descriptors()])).not.toContain('private-search-operation-and-result-identity');
  });

  it('freezes unlinkable aliases and public descriptors before record emission', () => {
    const origins = freezePortableExportOrigins({
      originAliasKey: Buffer.alloc(32, 0x5a),
      facts: collectPortableOriginFacts(createPortableOwnerCodecs(), {
        userControl,
        dataLifecycle,
        sourceEvidence: sourceEvidence(),
        cognition,
      }),
    });
    const sourceAlias = origins.sourceAlias('source-1');
    expect(sourceAlias).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(sourceAlias).not.toContain('source-1');
    expect(origins.cognitionAlias('REVISION', 'revision-1')).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect([...origins.descriptors()]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          originAlias: sourceAlias,
          originClass: 'AGENT',
          sourceKind: 'AGENT_CONVERSATION',
          agentType: 'codex',
          fidelity: 'LIVE_CAPTURE',
        }),
        expect.objectContaining({ originClass: 'COGNITION_DERIVATION', sourceKind: null, fidelity: 'CANONICAL' }),
      ]),
    );
    expect(JSON.stringify([...origins.descriptors()])).not.toContain('native-stable-origin');
    expect(JSON.stringify([...origins.descriptors()])).not.toContain('installation-1');
  });

  it('keeps exact aliases when Windows protects the borrowed alias key as a KeyObject', () => {
    const key = Buffer.alloc(32, 0x5a);
    const facts = () =>
      collectPortableOriginFacts(createPortableOwnerCodecs(), {
        userControl,
        dataLifecycle,
        sourceEvidence: sourceEvidence(),
        cognition,
      });
    const baseline = freezePortableExportOrigins({ originAliasKey: key, facts: facts() });
    const windows = freezePortableExportOrigins({
      originAliasKey: key,
      facts: facts(),
      cryptoPolicy: windowsPortableArchiveCryptoPolicy,
    });

    expect(windows.sourceAlias('source-1')).toBe(baseline.sourceAlias('source-1'));
    expect(windows.cognitionAlias('REVISION', 'revision-1')).toBe(baseline.cognitionAlias('REVISION', 'revision-1'));
    expect([...windows.descriptors()]).toEqual([...baseline.descriptors()]);
    expect(key).toEqual(Buffer.alloc(32, 0x5a));
  });

  it('rejects raw provenance mismatches before a writer can emit public bytes', () => {
    expect(() =>
      freezePortableExportOrigins({
        originAliasKey: Buffer.alloc(32),
        facts: collectPortableOriginFacts(createPortableOwnerCodecs(), {
          userControl,
          dataLifecycle,
          sourceEvidence: sourceEvidence({ connectorInstallationId: null }),
          cognition,
        }),
      }),
    ).toThrow(PortableExportOriginError);
  });

  it('rejects a USER deletion generation that does not name the one archived user', () => {
    const foreignDeletion: DataLifecyclePortableExportReadPort = {
      ...dataLifecycle,
      deletionGenerations: function* () {
        yield { targetType: 'USER', targetKey: 'user-2', generation: 1, updatedAtMs: 1 };
      },
    };
    expect(() =>
      freezePortableExportOrigins({
        originAliasKey: Buffer.alloc(32),
        facts: collectPortableOriginFacts(createPortableOwnerCodecs(), {
          userControl,
          dataLifecycle: foreignDeletion,
          sourceEvidence: sourceEvidence(),
          cognition,
        }),
      }),
    ).toThrowError(expect.objectContaining({ code: 'NONPORTABLE_DELETION_TARGET' }));
  });
});
