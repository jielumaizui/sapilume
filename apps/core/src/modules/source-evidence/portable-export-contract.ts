import type { ProblemSourceRef } from '../cognition/problem-thread.js';
import type { Completeness, ConversationOrigin, EvidenceRole, RevisionKind, SourceKind, SourceLifecycleState } from './source-evidence-contract.js';

/** Raw provenance is coordinator-only input and never becomes an owner record. */
export interface PortableSourceOriginFact {
  readonly sourceId: string;
  readonly userId: string;
  readonly sourceKind: SourceKind;
  readonly sourceGeneration: number;
  readonly stableOriginKey: Buffer;
  readonly originAgentRegistrationId: string | null;
  readonly connectorInstallationId: string | null;
  readonly nativeSessionId: string | null;
  readonly revisionCount: number;
  readonly acceptedLiveTurnCount: number;
  readonly acceptedHistoryTurnCount: number;
  readonly acceptedIdentityMismatchCount: number;
  readonly liveRevisionCount: number;
  readonly historyBackfillRevisionCount: number;
  readonly evidenceCount: number;
  readonly matchingOriginAgentEvidenceCount: number;
  readonly nonNullEvidenceAgentCount: number;
  readonly matchingHistoryStreamCount: number;
  readonly matchingHistorySurface: string | null;
  readonly matchingHistoryReaderVersion: number | null;
  readonly portableOrigin?: {
    readonly previousOriginAlias: string;
    readonly originClass: 'AGENT' | 'FILE' | 'VERIFIED_OBSERVATION' | 'USER_COMMAND' | 'WEB' | 'CAPABILITY_OUTPUT';
    readonly sourceKind: SourceKind;
    readonly agentType: string | null;
    readonly surface: string | null;
    readonly readerVersion: number | null;
    readonly captureOrigin: 'LIVE' | 'HISTORY_BACKFILL' | 'MIXED' | null;
    readonly fidelity: 'LIVE_CAPTURE' | 'UNMAPPED_CURRENT_SCHEMA' | 'CANONICAL' | 'ACCEPTED_METADATA_ONLY';
  } | null;
}

export interface PortableSourceRecord {
  readonly sourceId: string;
  readonly userId: string;
  readonly sourceKind: SourceKind;
  readonly sourceGeneration: number;
  readonly lifecycleState: SourceLifecycleState;
  readonly createdAtMs: number;
  readonly webProvenance?: Omit<PortableWebSourceProvenanceRecord, 'sourceId'>;
  readonly capabilityProvenance?: PortableCapabilityProvenance;
}

export interface PortableCapabilityProvenance {
  readonly methodVersion: string;
  readonly methodDigest: string;
  readonly inputRefs: readonly ProblemSourceRef[];
}

export interface PortableWebSourceProvenanceRecord {
  readonly sourceId: string;
  readonly canonicalUrl: string;
  readonly retrievedAtMs: number;
  readonly publishedAtMs: number | null;
  readonly author: string | null;
  readonly publisher: string | null;
  readonly contentSha256: string;
  readonly expiresAtMs: number;
  readonly provenanceGroupKey: string;
}

export interface PortableSourceRevisionRecord {
  readonly sourceRevisionId: string;
  readonly sourceId: string;
  readonly parentSourceRevisionId: string | null;
  readonly revisionSeq: number;
  readonly revisionKind: RevisionKind;
  readonly completeness: Completeness;
  readonly origin: ConversationOrigin;
  readonly contentId: string | null;
  readonly deletionGenerationObserved: number;
  readonly occurredAtMs: number | null;
  readonly capturedAtMs: number | null;
  readonly committedAtMs: number;
}

export interface PortableSourceRepresentationRecord {
  readonly representationId: string;
  readonly sourceRevisionId: string;
  readonly parserId: string;
  readonly parserVersion: number;
  readonly inputByteLength: number;
  readonly inputSha256: string;
  readonly outputContentId: string;
  readonly outputSha256: string;
  readonly warningsJsonUtf8: string;
  readonly createdAtMs: number;
}

export interface PortableEvidenceRecord {
  readonly evidenceId: string;
  readonly sourceRevisionId: string;
  /** Internal join key only; archive body still omits it. */
  readonly sourceId: string;
  readonly role: EvidenceRole;
  readonly fragmentOrdinal: number;
  readonly createdAtMs: number;
}

export interface PortableEvidenceSpanRecord {
  readonly evidenceSpanId: string;
  readonly evidenceId: string;
  readonly startUtf8Byte: number;
  readonly endUtf8Byte: number;
  readonly quoteSha256: string;
  readonly lineStart: number | null;
  readonly lineEnd: number | null;
  readonly createdAtMs: number;
}

export interface PortableContentMetaRecord {
  readonly contentId: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly createdAtMs: number;
  readonly removedAtMs: number | null;
  readonly hasPayload: boolean;
}

export interface PortableSourceFolderRecord {
  readonly folderId: string;
  readonly parentFolderId: string | null;
  readonly displayName: string;
  readonly folderRevision: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface PortableSourceOrganizationRecord {
  readonly sourceId: string;
  readonly displayName: string | null;
  readonly folderId: string | null;
  readonly organizationRevision: number;
  readonly updatedAtMs: number;
}

/**
 * Snapshot-only SourceEvidence seam. The adapter deliberately isolates raw
 * provenance from the record methods so it cannot be serialized by accident.
 */
export interface SourceEvidencePortableExportReadPort {
  originFacts(): Iterable<PortableSourceOriginFact>;
  sources(): Iterable<PortableSourceRecord>;
  revisions(): Iterable<PortableSourceRevisionRecord>;
  representations(): Iterable<PortableSourceRepresentationRecord>;
  evidence(): Iterable<PortableEvidenceRecord>;
  evidenceSpans(): Iterable<PortableEvidenceSpanRecord>;
  contentMetadata(order: 'record' | 'key'): Iterable<PortableContentMetaRecord>;
  /** Owner-local, fixed-size snapshot reads; never materializes an entire content object. */
  contentPayloadChunks(contentId: string, expectedByteLength: number): Iterable<Buffer> | null;
  folders(): Iterable<PortableSourceFolderRecord>;
  organizations(): Iterable<PortableSourceOrganizationRecord>;
}
