import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { CognitionPortableExportReadPort } from '../modules/cognition/portable-export-contract.js';
import type { DataLifecyclePortableExportReadPort } from '../modules/data-lifecycle/portable-export-contract.js';
import type { SourceEvidencePortableExportReadPort } from '../modules/source-evidence/portable-export-contract.js';
import type { UserControlPortableExportReadPort } from '../modules/user-control/portable-export-contract.js';
import { freezePortableExportOrigins } from './portable-export-origins.js';
import { collectPortableOriginFacts } from './portable-owner-registry.js';
import { createPortableOwnerCodecs, portableRoundTripRecordBytes } from './portable-owner-records.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';

const userControl: UserControlPortableExportReadPort = {
  user: () => ({ userId: 'user-1', locale: 'en', onboardingStep: 'done', createdAtMs: 1, updatedAtMs: 2 }),
  modelProfileCandidates: function* () {
    yield {
      profileId: 'profile-1',
      modelRole: 'LLM',
      adapterKind: 'OPENAI_COMPATIBLE',
      endpointUrl: 'https://models.example/v1',
      modelId: 'model-1',
      destinationJsonUtf8: '{}',
      limitsJsonUtf8: '{}',
      createdAtMs: 3,
      updatedAtMs: 4,
    };
  },
  agentRegistrationFacts: function* () {},
};

const dataLifecycle: DataLifecyclePortableExportReadPort = {
  restoreEpoch: () => ({ restoreEpoch: 7 }),
  deletionGenerations: function* () {
    yield { targetType: 'source', targetKey: 'source-1', generation: 2, updatedAtMs: 3 };
  },
  deletionTombstones: function* () {
    yield {
      tombstoneId: 'tombstone-1',
      targetType: 'source',
      targetKey: 'source-1',
      generation: 2,
      sourceGeneration: 1,
      sourceId: 'source-1',
      createdAtMs: 4,
    };
  },
};

const sourceEvidence: SourceEvidencePortableExportReadPort = {
  originFacts: function* () {
    yield {
      sourceId: 'source-1',
      userId: 'user-1',
      sourceKind: 'FILE',
      sourceGeneration: 1,
      stableOriginKey: Buffer.from('source-origin'),
      originAgentRegistrationId: null,
      connectorInstallationId: null,
      nativeSessionId: null,
      revisionCount: 1,
      acceptedLiveTurnCount: 0,
      acceptedHistoryTurnCount: 0,
      acceptedIdentityMismatchCount: 0,
      liveRevisionCount: 1,
      historyBackfillRevisionCount: 0,
      evidenceCount: 1,
      matchingOriginAgentEvidenceCount: 0,
      nonNullEvidenceAgentCount: 0,
      matchingHistoryStreamCount: 0,
      matchingHistorySurface: null,
      matchingHistoryReaderVersion: null,
    };
  },
  sources: function* () {
    yield {
      sourceId: 'source-1',
      userId: 'user-1',
      sourceKind: 'FILE',
      sourceGeneration: 1,
      lifecycleState: 'ACTIVE',
      createdAtMs: 5,
    };
  },
  revisions: function* () {
    yield {
      sourceRevisionId: 'revision-1',
      sourceId: 'source-1',
      parentSourceRevisionId: null,
      revisionSeq: 1,
      revisionKind: 'FILE_IMPORTED',
      completeness: 'COMPLETE',
      origin: 'LIVE',
      contentId: 'content-1',
      deletionGenerationObserved: 2,
      occurredAtMs: null,
      capturedAtMs: 6,
      committedAtMs: 7,
    };
  },
  representations: function* () {
    yield {
      representationId: 'representation-1',
      sourceRevisionId: 'revision-1',
      parserId: 'text',
      parserVersion: 1,
      inputByteLength: 7,
      inputSha256: 'a'.repeat(64),
      outputContentId: 'content-1',
      outputSha256: 'a'.repeat(64),
      warningsJsonUtf8: '[]',
      createdAtMs: 8,
    };
  },
  evidence: function* () {
    yield {
      evidenceId: 'evidence-1',
      sourceRevisionId: 'revision-1',
      sourceId: 'source-1',
      role: 'DOCUMENT',
      fragmentOrdinal: 0,
      createdAtMs: 9,
    };
  },
  evidenceSpans: function* () {
    yield {
      evidenceSpanId: 'span-1',
      evidenceId: 'evidence-1',
      startUtf8Byte: 0,
      endUtf8Byte: 7,
      quoteSha256: 'b'.repeat(64),
      lineStart: 1,
      lineEnd: 1,
      createdAtMs: 10,
    };
  },
  contentMetadata: function* () {
    yield {
      contentId: 'content-1',
      sha256: 'a'.repeat(64),
      byteLength: 7,
      createdAtMs: 11,
      removedAtMs: null,
      hasPayload: true,
    };
  },
  contentPayloadChunks: function* () {
    yield Buffer.from('content');
  },
  folders: function* () {},
  organizations: function* () {
    yield { sourceId: 'source-1', displayName: '文档 📄', folderId: null, organizationRevision: 1, updatedAtMs: 12 };
  },
};

const cognition: CognitionPortableExportReadPort = {
  originFacts: function* () {
    yield {
      originKind: 'RELATION',
      primaryId: 'relation-1',
      provenance: 'NATIVE',
      operationId: 'operation-2',
      admissionDecisionId: 'admission-1',
    };
    yield {
      originKind: 'REVISION',
      primaryId: 'cognition-revision-1',
      provenance: 'NATIVE',
      operationId: 'operation-1',
      admissionDecisionId: null,
    };
  },
  cognitions: function* () {
    yield {
      cognitionId: 'cognition-1',
      currentRevisionId: 'cognition-revision-1',
      lifecycleState: 'ACTIVE',
      createdAtMs: 13,
      currentStatementUtf8Bytes: 5,
    };
  },
  revisions: function* () {
    yield {
      revisionId: 'cognition-revision-1',
      cognitionId: 'cognition-1',
      revisionNo: 1,
      statement: 'claim',
      cognitionType: 'WorldClaim',
      applicabilityJsonUtf8: '{"activities":[],"audiences":[],"environments":[],"objects":[],"summary":"all","toolsTechnologies":[]}',
      allowedInfluenceJsonUtf8: '["RETRIEVAL"]',
      temporalValidity: 'STANDING',
      effectiveFromMs: null,
      expiresAtMs: null,
      uncertainty: 0.5,
      assertionStatus: 'AUTO_DERIVED',
      lifecycleState: 'ACTIVE',
      createdAtMs: 14,
    };
  },
  revisionParents: function* () {},
  revisionEvidence: function* () {},
  relations: function* () {
    yield {
      relationId: 'relation-1',
      fromRevisionId: 'cognition-revision-1',
      toRevisionId: 'cognition-revision-1',
      relationType: 'SUPPORTS',
      explanation: null,
      lifecycleState: 'ACTIVE',
      createdAtMs: 15,
    };
  },
  topics: function* () {},
  topicMemberships: function* () {},
  collections: function* () {
    yield {
      collectionId: 'collection-1',
      displayName: 'Collection',
      authorizedByUserId: 'user-1',
      createdAtMs: 16,
      updatedAtMs: 17,
    };
  },
  collectionItems: function* () {},
  collectionEdges: function* () {},
  judgmentStandardProposals: function* () {},
};

describe('portable owner records', () => {
  it('counts the fixed envelope toward the canonical nesting bound', () => {
    let value: unknown = 0;
    for (let depth = 0; depth < 254; depth += 1) value = [value];
    const record = { body: { value }, ordinal: 0, ownerId: 'source-evidence' as const, recordId: 'a'.repeat(43), recordType: 'SOURCE' };
    expect(() => portableRoundTripRecordBytes(record)).not.toThrow();
    expect(() => portableRoundTripRecordBytes({ ...record, body: { value: [value] } })).toThrow('PORTABLE_OWNER_RECORD_INVALID');
  });

  it('has one deterministic four-owner registry and materializes exact owner envelopes', async () => {
    const sources = { userControl, dataLifecycle, sourceEvidence, cognition };
    const codecs = createPortableOwnerCodecs();
    const origins = freezePortableExportOrigins({
      originAliasKey: Buffer.alloc(32, 1),
      facts: collectPortableOriginFacts(codecs, sources),
    });
    expect(codecs.map((codec) => [codec.ownerId, codec.ownerOrdinal, codec.segmentVersion])).toEqual([
      ['user-control', 0, 1],
      ['data-lifecycle', 1, 1],
      ['source-evidence', 2, 1],
      ['cognition', 3, 1],
    ]);
    const sourceCodec = codecs[2]!;
    const records = [...sourceCodec.records(sources, origins)];
    expect(records.map((record) => record.recordType)).toEqual([
      'CONTENT_META',
      'EVIDENCE',
      'EVIDENCE_SPAN',
      'ORGANIZATION',
      'PORTABLE_ORIGIN',
      'PORTABLE_ORIGIN',
      'PORTABLE_ORIGIN',
      'REPRESENTATION',
      'SOURCE',
      'SOURCE_REVISION',
    ]);
    expect(records.every((record, ordinal) => record.ordinal === ordinal && record.recordId.length === 43)).toBe(true);
    expect(records.find((record) => record.recordType === 'SOURCE')!.body).toMatchObject({
      originAlias: origins.sourceAlias('source-1'),
    });
    expect(records.find((record) => record.recordType === 'SOURCE_REVISION')!.contentRefs).toEqual(['content-1']);
    expect(sourceCodec.estimate(sources, origins)).toMatchObject({ recordCount: 10, contentRefCount: 2 });
    for (const codec of codecs) {
      const hash = createHash('sha256');
      let logicalBytes = 0;
      let contentRefCount = 0;
      const ownerRecords = [...codec.records(sources, origins)];
      for (const record of ownerRecords) {
        const idParts: Buffer[] = [Buffer.from('sapilume-owner-record-id/v1\0', 'ascii')];
        for (const part of [Buffer.from(record.ownerId), Buffer.from(record.recordType), record.primaryKeyScj1]) {
          const size = Buffer.alloc(4);
          size.writeUInt32BE(part.length);
          idParts.push(size, part);
        }
        expect(record.recordId).toBe(createHash('sha256').update(Buffer.concat(idParts)).digest('base64url'));
        expect(record.bytes.toString('utf8')).toBe(
          canonicalJsonScj1({
            body: record.body,
            ordinal: record.ordinal,
            ownerId: record.ownerId,
            recordId: record.recordId,
            recordType: record.recordType,
            schema: 'OWNER_RECORD_V1',
            segmentVersion: 1,
          }),
        );
        const length = Buffer.allocUnsafe(4);
        length.writeUInt32BE(record.bytes.length);
        hash.update(length);
        hash.update(record.bytes);
        logicalBytes += record.bytes.length;
        contentRefCount += record.contentRefs.length;
      }
      expect(codec.estimate(sources, origins)).toMatchObject({
        recordCount: ownerRecords.length,
        contentRefCount,
        logicalBytes,
        recordsDigest: hash.digest('hex'),
      });
      const first = codec.records(sources, origins)[Symbol.iterator]();
      const second = codec.records(sources, origins)[Symbol.iterator]();
      for (const expected of ownerRecords) {
        expect(first.next().value).toEqual(expected);
        expect(second.next().value).toEqual(expected);
      }
      expect(first.next().done).toBe(true);
      expect(second.next().done).toBe(true);
    }
    const cognitionRecords = [...codecs[3]!.records(sources, origins)];
    expect(cognitionRecords.map((record) => record.recordType)).toEqual(['COGNITION', 'COLLECTION', 'RELATION', 'REVISION']);
    const cognitionRecord = cognitionRecords.find((record) => record.recordType === 'REVISION')!;
    expect(cognitionRecord.body).toMatchObject({ uncertaintyF64Be: 'P-AAAAAAAAA' });
    expect(cognitionRecord.body).not.toHaveProperty('uncertainty');
    expect(Buffer.from(cognitionRecord.bytes).toString('utf8')).not.toContain('operation-1');
  });
});
