import { createHash } from 'node:crypto';
import { sourceTargetKey } from '../data-lifecycle/data-lifecycle-contract.js';
import type { ConversationIdentity } from '../connector-turn/connector-turn-contract.js';
import type { LegacySourceDeletion } from '../data-lifecycle/data-lifecycle.js';
import {
  CaptureConversationCommandSchema,
  EvidenceReadRequestSchema,
  type CaptureConversationCommand,
  type DeletionBarrierPort,
  type EvidenceBundle,
  type EvidenceReadRequest,
  type EvidenceRecord,
  type EvidenceSpanJoin,
  type EvidenceSpanRecord,
  type EvidenceSpanView,
  type SourceCommitResult,
  type SourceRecord,
  type SourceRevisionRecord,
} from './source-evidence-contract.js';

export class SourceEvidenceStateCorrupt extends Error {
  readonly code = 'SOURCE_EVIDENCE_STATE_CORRUPT';

  constructor() {
    super('The authoritative SourceEvidence state is missing or invalid');
    this.name = 'SourceEvidenceStateCorrupt';
  }
}

export class SourceEvidenceTurnDeleted extends Error {
  readonly code = 'SOURCE_EVIDENCE_TURN_DELETED';

  constructor() {
    super('The canonical ConnectorTurn has a deletion tombstone');
    this.name = 'SourceEvidenceTurnDeleted';
  }
}

export class SourceEvidenceSequenceInvalid extends Error {
  readonly code = 'SOURCE_EVIDENCE_SEQUENCE_INVALID';

  constructor(detail: string) {
    super(`SourceEvidence event sequence is invalid: ${detail}`);
    this.name = 'SourceEvidenceSequenceInvalid';
  }
}

export class SourceEvidenceEventConflict extends Error {
  readonly code = 'SOURCE_EVENT_CONFLICT';

  constructor() {
    super('The SourceEvidence event identity is already owned by different facts');
    this.name = 'SourceEvidenceEventConflict';
  }
}

export class SourceEvidenceReadInvalid extends Error {
  readonly code = 'SOURCE_EVIDENCE_READ_INVALID';

  constructor(detail: string) {
    super(`The SourceEvidence read request is invalid: ${detail}`);
    this.name = 'SourceEvidenceReadInvalid';
  }
}

/** SourceEvidence persistence seam; implementations may only mutate se_* state. */
export interface SourceEvidenceRepository {
  transact<T>(operation: () => T): T;
  findConversationSource(sourceKey: string): SourceRecord | null;
  findSourceById(sourceId: string): SourceRecord | null;
  insertConversationSource(input: {
    sourceKey: string;
    turnId: string | null;
    agentRegistrationId: string;
    connectorInstallationId: string;
    nativeSessionId: string;
    nativeTurnId: string | null;
    projectId: string | null;
    projectStatus: 'RESOLVED' | 'LEGACY_PROJECT_UNRESOLVED';
    sourceGeneration: number;
  }): SourceRecord;
  hasUserFragment(sourceId: string): boolean;
  findRevisionByIdentity(eventIdentityKey: string): SourceRevisionRecord | null;
  findRevisionById(sourceRevisionId: string): SourceRevisionRecord | null;
  findStopRevisionByCycle(sourceId: string, stopCycle: number): SourceRevisionRecord | null;
  findLatestRevision(sourceId: string): SourceRevisionRecord | null;
  findRevisionsInSeqRange(
    sourceId: string,
    minRevisionSeq: number,
    maxRevisionSeq: number,
  ): SourceRevisionRecord[];
  findRevisionsAfter(
    sourceId: string,
    afterRevisionSeq: number,
    limit: number,
  ): SourceRevisionRecord[];
  findContentObjectByHash(sha256: string): { contentId: string } | null;
  insertContentObject(sha256: string, payload: string): string;
  readContentObject(contentId: string): { sha256: string; payload: string } | null;
  insertRevision(input: {
    sourceId: string;
    parentSourceRevisionId: string | null;
    revisionSeq: number;
    projectId: string | null;
    revisionKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED';
    turnId: string | null;
    eventIdentityKey: string;
    acceptanceSeq: number;
    nativeTurnId: string;
    stopCycle: number | null;
    stopHookActive: boolean | null;
    contentId: string;
    agentSessionGeneration: number | null;
    permissionGeneration: number | null;
    deletionGenerationObserved: number | null;
    occurredAtMs: number | null;
    capturedAtMs: number | null;
    receivedAtMs: number;
  }): SourceRevisionRecord;
  insertEvidence(input: {
    sourceRevisionId: string;
    role: 'USER' | 'AGENT_GENERATED';
    fragmentOrdinal: number;
    projectId: string | null;
    agentRegistrationId: string | null;
  }): EvidenceRecord;
  findEvidenceByRevision(sourceRevisionId: string): EvidenceRecord | null;
  insertEvidenceSpan(input: {
    evidenceId: string;
    startUtf8Byte: number;
    endUtf8Byte: number;
    quoteSha256: string;
    lineStart: number | null;
    lineEnd: number | null;
  }): EvidenceSpanRecord;
  findSpansByEvidence(evidenceId: string): EvidenceSpanRecord[];
  findSpanJoinsByIds(evidenceSpanIds: readonly string[]): EvidenceSpanJoin[];
  findSpanJoinsByRevisionIds(sourceRevisionIds: readonly string[]): EvidenceSpanJoin[];
  /** Hard-deletes sources of one lineage key and their revisions/content up to a generation. */
  deleteSourcesByKeyUpToGeneration(sourceKey: string, maxSourceGeneration: number): void;
  /** Restore-only deletion of turn-less rows migrated from the pre-ConnectorTurn schema. */
  deleteLegacySourcesUpToGeneration(
    agentRegistrationId: string,
    nativeSessionId: string,
    maxSourceGeneration: number,
  ): void;
}

export type CommittedEventReplay =
  | { readonly outcome: 'absent' }
  | { readonly outcome: 'conflict' }
  | { readonly outcome: 'match'; readonly stopCycle: number | null };

/**
 * SourceEvidence: the authoritative store of Project-safe Sources,
 * SourceRevisions, Evidence and exact UTF-8 EvidenceSpans. One canonical
 * ConnectorTurn is one AGENT_CONVERSATION Source; the public write entry is
 * captureConversation, and reads go through the three EvidenceReadRequest
 * modes. After a deletion, a genuinely new turn enters its own Source
 * identity — never the tombstoned turn generation.
 */
export class SourceEvidence {
  readonly participantName = 'source-evidence';

  constructor(
    private readonly repository: SourceEvidenceRepository,
    private readonly deletionBarriers: DeletionBarrierPort,
  ) {}

  /**
   * Captures one accepted conversation event as SourceRevision + Evidence +
   * canonical full-body span. The Project is the capture-time fact carried
   * by the command; replay of the same event identity returns the same
   * Evidence identity.
   */
  captureConversation(rawCommand: CaptureConversationCommand): SourceCommitResult {
    const parsed = CaptureConversationCommandSchema.safeParse(rawCommand);
    if (!parsed.success) {
      throw new SourceEvidenceSequenceInvalid(
        parsed.error.issues.map((issue) => issue.message).join('; '),
      );
    }
    const input = parsed.data;
    const computedPayloadSha256 = `sha256:${createHash('sha256')
      .update(input.payload, 'utf8')
      .digest('hex')}`;
    if (computedPayloadSha256 !== input.payloadSha256) {
      throw new SourceEvidenceStateCorrupt();
    }

    const sourceKey = sourceTargetKey(input);
    return this.repository.transact(() => {
      const barrier = this.deletionBarriers.deletionBarrierFor('source', sourceKey);
      if (barrier !== null) {
        // Turn identity is canonical. A new conversation must have a new turn;
        // no source generation may resurrect this exact tombstoned target.
        throw new SourceEvidenceTurnDeleted();
      }

      let source = this.repository.findConversationSource(sourceKey);
      const existing = this.repository.findRevisionByIdentity(input.eventIdentityKey);
      if (existing !== null) {
        if (
          source === null ||
          existing.sourceId !== source.sourceId ||
          existing.turnId !== input.turnId ||
          existing.acceptanceSeq !== input.acceptanceSeq ||
          existing.revisionKind !== input.eventKind ||
          existing.nativeTurnId !== input.nativeTurnId ||
          existing.stopCycle !== input.stopCycle ||
          existing.stopHookActive !== input.stopHookActive ||
          this.verifiedContent(existing.contentId).payload !== input.payload
        ) {
          throw new SourceEvidenceEventConflict();
        }
        const evidence = this.repository.findEvidenceByRevision(existing.sourceRevisionId);
        const spans =
          evidence === null ? [] : this.repository.findSpansByEvidence(evidence.evidenceId);
        const span = spans[0];
        if (evidence === null || span === undefined || spans.length !== 1) {
          throw new SourceEvidenceStateCorrupt();
        }
        return {
          outcome: 'REPLAYED',
          sourceRevisionId: existing.sourceRevisionId,
          evidenceId: evidence.evidenceId,
          evidenceSpanId: span.evidenceSpanId,
          sourceGeneration: source.sourceGeneration,
        };
      }
      if (input.eventKind === 'USER_PROMPT_SUBMITTED') {
        if (source !== null && this.repository.hasUserFragment(source.sourceId)) {
          throw new SourceEvidenceSequenceInvalid('a turn can have only one user fragment');
        }
        source ??= this.repository.insertConversationSource({
          sourceKey,
          turnId: input.turnId,
          agentRegistrationId: input.agentRegistrationId,
          connectorInstallationId: input.connectorInstallationId,
          nativeSessionId: input.nativeSessionId,
          nativeTurnId: input.nativeTurnId,
          projectId: input.projectId,
          projectStatus: 'RESOLVED',
          sourceGeneration: 1,
        });
      } else if (source === null || !this.repository.hasUserFragment(source.sourceId)) {
        throw new SourceEvidenceSequenceInvalid(
          'an assistant Stop requires a committed user fragment',
        );
      } else if (
        this.repository.findStopRevisionByCycle(source.sourceId, input.stopCycle as number) !== null
      ) {
        throw new SourceEvidenceEventConflict();
      }

      const existingContent = this.repository.findContentObjectByHash(computedPayloadSha256);
      let contentId: string;
      if (existingContent !== null) {
        if (this.verifiedContent(existingContent.contentId).payload !== input.payload) {
          throw new SourceEvidenceStateCorrupt();
        }
        contentId = existingContent.contentId;
      } else {
        contentId = this.repository.insertContentObject(computedPayloadSha256, input.payload);
      }

      const parent = this.repository.findLatestRevision(source.sourceId);
      const revision = this.repository.insertRevision({
        sourceId: source.sourceId,
        parentSourceRevisionId: parent?.sourceRevisionId ?? null,
        // Received sequence is the source order. Commit/retry timing can never
        // reorder the conversation.
        revisionSeq: input.acceptanceSeq,
        projectId: input.projectId,
        revisionKind: input.eventKind,
        turnId: input.turnId,
        eventIdentityKey: input.eventIdentityKey,
        acceptanceSeq: input.acceptanceSeq,
        nativeTurnId: input.nativeTurnId,
        stopCycle: input.stopCycle,
        stopHookActive: input.stopHookActive,
        contentId,
        agentSessionGeneration: input.agentSessionGeneration,
        permissionGeneration: input.permissionGeneration,
        deletionGenerationObserved: input.deletionGenerationObserved,
        occurredAtMs: input.occurredAtMs,
        capturedAtMs: input.capturedAtMs,
        receivedAtMs: input.receivedAtMs,
      });
      const evidence = this.repository.insertEvidence({
        sourceRevisionId: revision.sourceRevisionId,
        role: input.eventKind === 'USER_PROMPT_SUBMITTED' ? 'USER' : 'AGENT_GENERATED',
        fragmentOrdinal: 1,
        projectId: input.projectId,
        agentRegistrationId: input.agentRegistrationId,
      });
      const span = this.repository.insertEvidenceSpan({
        evidenceId: evidence.evidenceId,
        startUtf8Byte: 0,
        endUtf8Byte: Buffer.byteLength(input.payload, 'utf8'),
        quoteSha256: computedPayloadSha256,
        lineStart: 1,
        lineEnd: input.payload.split('\n').length,
      });
      return {
        outcome: 'COMMITTED',
        sourceRevisionId: revision.sourceRevisionId,
        evidenceId: evidence.evidenceId,
        evidenceSpanId: span.evidenceSpanId,
        sourceGeneration: source.sourceGeneration,
      };
    });
  }

  /**
   * Reads evidence through one of the three real modes. Every returned span
   * is re-verified byte-for-byte against its stored quote hash; evidence
   * from another Project is never returned, and unresolved legacy evidence
   * is readable for repair but flagged ineligible for Cognition/Context.
   */
  read(rawRequest: EvidenceReadRequest): EvidenceBundle {
    const parsed = EvidenceReadRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      throw new SourceEvidenceReadInvalid(
        parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '),
      );
    }
    const request = parsed.data;
    switch (request.mode) {
      case 'EXACT_SPANS': {
        const joins = this.repository.findSpanJoinsByIds(request.evidenceSpanIds);
        const views = new Map(
          joins
            .filter(
              (join) =>
                join.revisionProjectId === null || join.revisionProjectId === request.projectId,
            )
            .map((join) => [join.evidenceSpanId, this.verifiedSpanView(join)]),
        );
        return {
          spans: request.evidenceSpanIds.flatMap((spanId) => {
            const view = views.get(spanId);
            return view === undefined ? [] : [view];
          }),
        };
      }
      case 'AROUND_REVISION': {
        const target = this.repository.findRevisionById(request.sourceRevisionId);
        if (
          target === null ||
          (target.projectId !== null && target.projectId !== request.projectId)
        ) {
          return { spans: [] };
        }
        const revisions = this.repository.findRevisionsInSeqRange(
          target.sourceId,
          Math.max(1, target.revisionSeq - request.window),
          target.revisionSeq + request.window,
        );
        return this.bundleForRevisions(revisions);
      }
      case 'AFTER_COVERAGE': {
        const source = this.repository.findSourceById(request.sourceId);
        if (source === null || source.projectId !== request.projectId) {
          return { spans: [] };
        }
        const revisions = this.repository.findRevisionsAfter(
          request.sourceId,
          request.afterRevisionSeq,
          request.limit,
        );
        return this.bundleForRevisions(revisions);
      }
    }
  }

  /** Narrow read for DataLifecycle tombstone pinning. */
  currentSourceGeneration(identity: ConversationIdentity): number | null {
    return (
      this.repository.findConversationSource(sourceTargetKey(identity))?.sourceGeneration ?? null
    );
  }

  findCommittedEvent(eventIdentityKey: string): SourceRevisionRecord | null {
    return this.repository.findRevisionByIdentity(eventIdentityKey);
  }

  /** Long-lived replay ownership after the short-lived Inbox receipt expires. */
  committedEventReplay(
    eventIdentityKey: string,
    eventKind: CaptureConversationCommand['eventKind'],
    stopHookActive: boolean | null,
    payload: string,
  ): CommittedEventReplay {
    const revision = this.repository.findRevisionByIdentity(eventIdentityKey);
    if (revision === null) {
      return { outcome: 'absent' };
    }
    if (revision.revisionKind !== eventKind || revision.stopHookActive !== stopHookActive) {
      return { outcome: 'conflict' };
    }
    const committed = this.verifiedContent(revision.contentId);
    const replaySha256 = `sha256:${createHash('sha256').update(payload, 'utf8').digest('hex')}`;
    return committed.sha256 === replaySha256
      ? { outcome: 'match', stopCycle: revision.stopCycle }
      : { outcome: 'conflict' };
  }

  /** LifecycleParticipant: hard-delete everything up to the tombstoned generation. */
  propagateSourceDeletion(input: ConversationIdentity & { sourceGeneration: number }): void {
    this.repository.deleteSourcesByKeyUpToGeneration(
      sourceTargetKey(input),
      input.sourceGeneration,
    );
  }

  propagateLegacySourceDeletion(input: LegacySourceDeletion): void {
    this.repository.deleteLegacySourcesUpToGeneration(
      input.agentRegistrationId,
      input.nativeSessionId,
      input.sourceGeneration,
    );
  }

  private bundleForRevisions(revisions: readonly SourceRevisionRecord[]): EvidenceBundle {
    const joins = this.repository.findSpanJoinsByRevisionIds(
      revisions.map((revision) => revision.sourceRevisionId),
    );
    return { spans: joins.map((join) => this.verifiedSpanView(join)) };
  }

  /**
   * Re-materializes the exact bytes a span addresses and proves them against
   * the stored quote hash. A span whose byte boundaries split a code point
   * or whose quote disagrees is corruption, never content.
   */
  private verifiedSpanView(join: EvidenceSpanJoin): EvidenceSpanView {
    const content = this.verifiedContent(join.contentId);
    const bytes = Buffer.from(content.payload, 'utf8');
    if (
      join.startUtf8Byte < 0 ||
      join.endUtf8Byte < join.startUtf8Byte ||
      join.endUtf8Byte > bytes.length
    ) {
      throw new SourceEvidenceStateCorrupt();
    }
    const isContinuationByte = (byte: number | undefined): boolean =>
      byte !== undefined && (byte & 0xc0) === 0x80;
    if (
      (join.startUtf8Byte < bytes.length && isContinuationByte(bytes[join.startUtf8Byte])) ||
      (join.endUtf8Byte < bytes.length && isContinuationByte(bytes[join.endUtf8Byte]))
    ) {
      throw new SourceEvidenceStateCorrupt();
    }
    const quote = bytes.subarray(join.startUtf8Byte, join.endUtf8Byte);
    const quoteSha256 = `sha256:${createHash('sha256').update(quote).digest('hex')}`;
    if (quoteSha256 !== join.quoteSha256) {
      throw new SourceEvidenceStateCorrupt();
    }
    const eligible = join.revisionProjectId !== null;
    return {
      evidenceSpanId: join.evidenceSpanId,
      evidenceId: join.evidenceId,
      sourceRevisionId: join.sourceRevisionId,
      sourceId: join.sourceId,
      revisionSeq: join.revisionSeq,
      fragmentOrdinal: join.fragmentOrdinal,
      role: join.role,
      projectId: join.revisionProjectId,
      startUtf8Byte: join.startUtf8Byte,
      endUtf8Byte: join.endUtf8Byte,
      quoteSha256: join.quoteSha256,
      lineStart: join.lineStart,
      lineEnd: join.lineEnd,
      quote: quote.toString('utf8'),
      eligibleForCognition: eligible,
      eligibleForContext: eligible,
    };
  }

  private verifiedContent(contentId: string): { sha256: string; payload: string } {
    const content = this.repository.readContentObject(contentId);
    if (content === null) {
      throw new SourceEvidenceStateCorrupt();
    }
    const computedSha256 = `sha256:${createHash('sha256')
      .update(content.payload, 'utf8')
      .digest('hex')}`;
    if (computedSha256 !== content.sha256) {
      throw new SourceEvidenceStateCorrupt();
    }
    return content;
  }
}
