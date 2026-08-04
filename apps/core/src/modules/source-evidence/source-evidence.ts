import { sourceTargetKey } from '../data-lifecycle/data-lifecycle-contract.js';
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

/** SourceEvidence persistence seam; implementations may only mutate se_* state. */
export interface SourceEvidenceRepository {
  findSource(agentRegistrationId: string, nativeSessionId: string): SourceRecord | null;
  insertSource(
    agentRegistrationId: string,
    nativeSessionId: string,
    sourceGeneration: number,
  ): SourceRecord;
  findContentObjectByHash(sha256: string): { contentId: string } | null;
  insertContentObject(sha256: string, payload: string): string;
  nextRevisionSeq(sourceId: string): number;
  insertRevision(input: {
    sourceId: string;
    revisionSeq: number;
    eventKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED';
    role: 'user' | 'assistant';
    nativeTurnId: string;
    stopCycle: number | null;
    stopHookActive: boolean | null;
    contentId: string;
  }): SourceRevisionRecord;
  readPayload(contentId: string): string | null;
  /** Hard-deletes sources and their revisions/content up to a source generation. */
  deleteSourcesUpToGeneration(
    agentRegistrationId: string,
    nativeSessionId: string,
    maxSourceGeneration: number,
  ): void;
}

export interface CommitEventResult {
  readonly sourceRevisionId: string;
  readonly sourceGeneration: number;
}

export interface CommitEventInput {
  readonly agentRegistrationId: string;
  readonly nativeSessionId: string;
  readonly nativeTurnId: string;
  readonly eventKind: 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED';
  readonly payload: string;
  readonly payloadSha256: string;
  readonly stopCycle: number | null;
  readonly stopHookActive: boolean | null;
}


/**
 * SourceEvidence (F0-07): the authoritative commit of accepted connector
 * events. One turn is one conversation source; the user prompt is one
 * immutable role fragment and each Stop observation forms a new
 * SourceRevision. After a deletion, a genuinely new event enters a fresh
 * source generation — never the tombstoned one.
 */
export class SourceEvidence {
  constructor(
    private readonly repository: SourceEvidenceRepository,
    private readonly deletionBarriers: DeletionBarrierPort,
  ) {}

  commitEvent(input: CommitEventInput): CommitEventResult {
    const targetKey = sourceTargetKey(input.agentRegistrationId, input.nativeSessionId);
    const barrier = this.deletionBarriers.deletionBarrierFor('source', targetKey);
    let source = this.repository.findSource(input.agentRegistrationId, input.nativeSessionId);
    if (source !== null && barrier !== null && barrier.sourceGeneration >= source.sourceGeneration) {
      // The row survived a tombstone it should not have; never attach new
      // content to a deleted generation.
      source = null;
    }
    if (source === null) {
      const nextGeneration =
        Math.max(0, barrier?.sourceGeneration ?? 0) + 1;
      source = this.repository.insertSource(
        input.agentRegistrationId,
        input.nativeSessionId,
        nextGeneration,
      );
    }

    const existingContent = this.repository.findContentObjectByHash(input.payloadSha256);
    const contentId =
      existingContent?.contentId ??
      this.repository.insertContentObject(input.payloadSha256, input.payload);

    const revisionSeq = this.repository.nextRevisionSeq(source.sourceId);
    const revision = this.repository.insertRevision({
      sourceId: source.sourceId,
      revisionSeq,
      eventKind: input.eventKind,
      role: input.eventKind === 'USER_PROMPT_SUBMITTED' ? 'user' : 'assistant',
      nativeTurnId: input.nativeTurnId,
      stopCycle: input.stopCycle,
      stopHookActive: input.stopHookActive,
      contentId,
    });
    return {
      sourceRevisionId: revision.sourceRevisionId,
      sourceGeneration: source.sourceGeneration,
    };
  }

  /** Narrow read for DataLifecycle tombstone pinning. */
  currentSourceGeneration(agentRegistrationId: string, nativeSessionId: string): number | null {
    return this.repository.findSource(agentRegistrationId, nativeSessionId)?.sourceGeneration ?? null;
  }

  /** LifecycleParticipant: hard-delete everything up to the tombstoned generation. */
  propagateSourceDeletion(
    agentRegistrationId: string,
    nativeSessionId: string,
    maxSourceGeneration: number,
  ): void {
    this.repository.deleteSourcesUpToGeneration(
      agentRegistrationId,
      nativeSessionId,
      maxSourceGeneration,
    );
  }
}
