import { createHash } from 'node:crypto';
import { sourceTargetKey } from '../data-lifecycle/data-lifecycle-contract.js';
import type { ConversationIdentity } from '../connector-turn/connector-turn-contract.js';
import type { LegacySourceDeletion } from '../data-lifecycle/data-lifecycle.js';
import type {
  DeletionBarrierPort,
  SourceRecord,
  SourceRevisionRecord,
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

/** SourceEvidence persistence seam; implementations may only mutate se_* state. */
export interface SourceEvidenceRepository {
  transact<T>(operation: () => T): T;
  findSource(identity: ConversationIdentity): SourceRecord | null;
  insertSource(identity: ConversationIdentity, sourceGeneration: number): SourceRecord;
  hasUserFragment(sourceId: string): boolean;
  findRevisionByIdentity(eventIdentityKey: string): SourceRevisionRecord | null;
  findStopRevisionByCycle(sourceId: string, stopCycle: number): SourceRevisionRecord | null;
  findContentObjectByHash(sha256: string): { contentId: string } | null;
  insertContentObject(sha256: string, payload: string): string;
  insertRevision(input: {
    sourceId: string;
    turnId: string;
    eventIdentityKey: string;
    acceptanceSeq: number;
    revisionSeq: number;
    eventKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED';
    role: 'user' | 'assistant';
    nativeTurnId: string;
    stopCycle: number | null;
    stopHookActive: boolean | null;
    contentId: string;
    agentSessionGeneration: number;
    permissionGeneration: number;
    deletionGenerationObserved: number;
    occurredAtMs: number | null;
    capturedAtMs: number;
    receivedAtMs: number;
  }): SourceRevisionRecord;
  readContentObject(contentId: string): { sha256: string; payload: string } | null;
  /** Hard-deletes sources and their revisions/content up to a source generation. */
  deleteSourcesUpToGeneration(
    identity: ConversationIdentity,
    maxSourceGeneration: number,
  ): void;
  /** Restore-only deletion of rows migrated from the pre-ConnectorTurn schema. */
  deleteLegacySourcesUpToGeneration(
    agentRegistrationId: string,
    nativeSessionId: string,
    maxSourceGeneration: number,
  ): void;
}

export interface CommitEventResult {
  readonly sourceRevisionId: string;
  readonly sourceGeneration: number;
}

export type CommittedEventReplay =
  | { readonly outcome: 'absent' }
  | { readonly outcome: 'conflict' }
  | { readonly outcome: 'match'; readonly stopCycle: number | null };

export interface CommitEventInput extends ConversationIdentity {
  readonly turnId: string;
  readonly eventIdentityKey: string;
  readonly acceptanceSeq: number;
  readonly agentSessionGeneration: number;
  readonly nativeTurnId: string;
  readonly eventKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED';
  readonly payload: string;
  readonly payloadSha256: string;
  readonly stopCycle: number | null;
  readonly stopHookActive: boolean | null;
  readonly permissionGeneration: number;
  readonly deletionGenerationObserved: number;
  readonly occurredAtMs: number | null;
  readonly capturedAtMs: number;
  readonly receivedAtMs: number;
}


/**
 * SourceEvidence (F0-07): the authoritative commit of accepted connector
 * events. One canonical ConnectorTurn is one conversation Source; the user
 * prompt is one immutable role fragment and each Stop observation forms a new
 * SourceRevision. After a deletion, a genuinely new turn enters its own Source
 * identity — never the tombstoned turn generation.
 */
export class SourceEvidence {
  readonly participantName = 'source-evidence';

  constructor(
    private readonly repository: SourceEvidenceRepository,
    private readonly deletionBarriers: DeletionBarrierPort,
  ) {}

  commitEvent(input: CommitEventInput): CommitEventResult {
    if (
      (input.eventKind === 'USER_PROMPT_SUBMITTED' &&
        (input.stopCycle !== null || input.stopHookActive !== null)) ||
      (input.eventKind === 'ASSISTANT_STOP_OBSERVED' &&
        (input.stopCycle === null || input.stopCycle < 1 || input.stopHookActive === null))
    ) {
      throw new SourceEvidenceSequenceInvalid('event kind and Stop fields disagree');
    }
    const computedPayloadSha256 = `sha256:${createHash('sha256')
      .update(input.payload, 'utf8')
      .digest('hex')}`;
    if (computedPayloadSha256 !== input.payloadSha256) {
      throw new SourceEvidenceStateCorrupt();
    }

    const identity: ConversationIdentity = input;
    return this.repository.transact(() => {
      const barrier = this.deletionBarriers.deletionBarrierFor(
        'source',
        sourceTargetKey(identity),
      );
      if (barrier !== null) {
        // Turn identity is canonical. A new conversation must have a new turn;
        // no source generation may resurrect this exact tombstoned target.
        throw new SourceEvidenceTurnDeleted();
      }

      let source = this.repository.findSource(identity);
      const existing = this.repository.findRevisionByIdentity(input.eventIdentityKey);
      if (existing !== null) {
        if (
          source === null ||
          existing.sourceId !== source.sourceId ||
          existing.turnId !== input.turnId ||
          existing.acceptanceSeq !== input.acceptanceSeq ||
          existing.eventKind !== input.eventKind ||
          existing.nativeTurnId !== input.nativeTurnId ||
          existing.stopCycle !== input.stopCycle ||
          existing.stopHookActive !== input.stopHookActive ||
          this.verifiedContent(existing.contentId).payload !== input.payload
        ) {
          throw new SourceEvidenceEventConflict();
        }
        return {
          sourceRevisionId: existing.sourceRevisionId,
          sourceGeneration: source.sourceGeneration,
        };
      }
      if (input.eventKind === 'USER_PROMPT_SUBMITTED') {
        if (source !== null && this.repository.hasUserFragment(source.sourceId)) {
          throw new SourceEvidenceSequenceInvalid('a turn can have only one user fragment');
        }
        source ??= this.repository.insertSource(identity, 1);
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

      const revision = this.repository.insertRevision({
        sourceId: source.sourceId,
        turnId: input.turnId,
        eventIdentityKey: input.eventIdentityKey,
        acceptanceSeq: input.acceptanceSeq,
        // Received sequence is the source order. Commit/retry timing can never
        // reorder the conversation.
        revisionSeq: input.acceptanceSeq,
        eventKind: input.eventKind,
        role: input.eventKind === 'USER_PROMPT_SUBMITTED' ? 'user' : 'assistant',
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
      return {
        sourceRevisionId: revision.sourceRevisionId,
        sourceGeneration: source.sourceGeneration,
      };
    });
  }

  /** Narrow read for DataLifecycle tombstone pinning. */
  currentSourceGeneration(identity: ConversationIdentity): number | null {
    return this.repository.findSource(identity)?.sourceGeneration ?? null;
  }

  findCommittedEvent(eventIdentityKey: string): SourceRevisionRecord | null {
    return this.repository.findRevisionByIdentity(eventIdentityKey);
  }

  /** Long-lived replay ownership after the short-lived Inbox receipt expires. */
  committedEventReplay(
    eventIdentityKey: string,
    eventKind: CommitEventInput['eventKind'],
    stopHookActive: boolean | null,
    payload: string,
  ): CommittedEventReplay {
    const revision = this.repository.findRevisionByIdentity(eventIdentityKey);
    if (revision === null) {
      return { outcome: 'absent' };
    }
    if (revision.eventKind !== eventKind || revision.stopHookActive !== stopHookActive) {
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
    this.repository.deleteSourcesUpToGeneration(input, input.sourceGeneration);
  }

  propagateLegacySourceDeletion(input: LegacySourceDeletion): void {
    this.repository.deleteLegacySourcesUpToGeneration(
      input.agentRegistrationId,
      input.nativeSessionId,
      input.sourceGeneration,
    );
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
