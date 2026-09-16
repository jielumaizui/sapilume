import { randomUUID } from 'node:crypto';
import type { RunFeedbackSourceRecord } from './source-evidence-contract.js';
import type { SourceEvidenceRepository } from './source-evidence-persistence-contract.js';
import { sourceDigest, SourceEvidenceStateCorrupt, stableOriginKey, unicodeScalarLength } from './source-evidence-values.js';
import { encodeTaskOutcomeFeedback, type TaskOutcomeFeedbackV1 } from './task-outcome-feedback.js';

export class RunFeedbackInvalid extends Error {
  readonly code = 'RUN_FEEDBACK_INVALID';
  constructor(detail: string) {
    super(detail);
    this.name = 'RunFeedbackInvalid';
  }
}

export class RunFeedbackConflict extends Error {
  readonly code = 'RUN_FEEDBACK_CONFLICT';
  constructor() {
    super('The command id is already bound to different feedback');
    this.name = 'RunFeedbackConflict';
  }
}

/** SourceEvidence-owned feedback capture, revision, content, and exact span. */
export class SourceRunFeedback {
  constructor(private readonly repository: SourceEvidenceRepository) {}

  allocateSourceId(): string {
    return randomUUID();
  }

  textSha256(text: string): string {
    const scalarLength = unicodeScalarLength(text);
    if (scalarLength === null || scalarLength < 1 || scalarLength > 4_000) {
      throw new RunFeedbackInvalid('Feedback must contain 1-4000 Unicode scalar values');
    }
    return sourceDigest(Buffer.from(text, 'utf8'));
  }

  typedText(feedback: TaskOutcomeFeedbackV1): string {
    try {
      return encodeTaskOutcomeFeedback(feedback);
    } catch {
      throw new RunFeedbackInvalid('Task outcome feedback must be valid and at most 8 KiB');
    }
  }

  findCommand(
    userId: string,
    commandId: string,
  ): {
    readonly record: RunFeedbackSourceRecord;
    readonly fingerprint: string | null;
    readonly feedbackId: string | null;
    readonly typedKind: 'PLAIN' | 'TASK_OUTCOME_V1';
  } | null {
    const receipt = this.repository.findUserCommandReceipt(commandId);
    if (receipt === null) return null;
    const source = this.repository.findSourceById(receipt.sourceId);
    if (source === null || source.userId !== userId) throw new SourceEvidenceStateCorrupt();
    const revision = this.repository.findRevisionById(receipt.sourceRevisionId);
    const evidence = revision === null ? null : this.repository.findEvidenceByRevision(revision.sourceRevisionId);
    const span =
      evidence === null
        ? null
        : this.repository.findSpansByEvidence(evidence.evidenceId).find((candidate) => candidate.evidenceSpanId === receipt.evidenceSpanId);
    const content = revision?.contentId === null || revision?.contentId === undefined ? null : this.repository.readContentObjectIdentity(revision.contentId);
    if (revision?.sourceId !== source.sourceId || evidence === null || span === null || span === undefined || content === null) {
      throw new SourceEvidenceStateCorrupt();
    }
    return {
      fingerprint: receipt.commandFingerprint,
      feedbackId: receipt.feedbackId,
      typedKind: receipt.typedKind,
      record: {
        sourceId: source.sourceId,
        sourceRevisionId: revision.sourceRevisionId,
        evidenceId: evidence.evidenceId,
        evidenceSpanId: span.evidenceSpanId,
        textSha256: content.sha256,
        lifecycleState: source.lifecycleState,
      },
    };
  }

  findFeedback(userId: string, feedbackId: string): { readonly record: RunFeedbackSourceRecord; readonly revisionSeq: number } | null {
    const source = this.repository.findSourceByStableOrigin({
      userId,
      sourceKind: 'USER_COMMAND',
      stableOriginKey: stableOriginKey('USER_COMMAND', ['TASK_OUTCOME_FEEDBACK', feedbackId]),
    });
    if (source === null) return null;
    const revision = this.repository.findLatestRevision(source.sourceId);
    const evidence = revision === null ? null : this.repository.findEvidenceByRevision(revision.sourceRevisionId);
    const span = evidence === null ? null : this.repository.findSpansByEvidence(evidence.evidenceId)[0];
    const content = revision?.contentId === null || revision?.contentId === undefined ? null : this.repository.readContentObjectIdentity(revision.contentId);
    if (revision === null || evidence === null || span === undefined || span === null || content === null) throw new SourceEvidenceStateCorrupt();
    return {
      revisionSeq: revision.revisionSeq,
      record: {
        sourceId: source.sourceId,
        sourceRevisionId: revision.sourceRevisionId,
        evidenceId: evidence.evidenceId,
        evidenceSpanId: span.evidenceSpanId,
        textSha256: content.sha256,
        lifecycleState: source.lifecycleState,
      },
    };
  }

  find(userId: string, commandId: string): RunFeedbackSourceRecord | null {
    const source = this.repository.findSourceByStableOrigin({
      userId,
      sourceKind: 'USER_COMMAND',
      stableOriginKey: stableOriginKey('USER_COMMAND', ['RUN_FEEDBACK', commandId]),
    });
    if (source === null) return null;
    const revision = this.repository.findLatestRevision(source.sourceId);
    const evidence = revision === null ? null : this.repository.findEvidenceByRevision(revision.sourceRevisionId);
    const span = evidence === null ? null : (this.repository.findSpansByEvidence(evidence.evidenceId)[0] ?? null);
    const content = revision?.contentId === null || revision?.contentId === undefined ? null : this.repository.readContentObjectIdentity(revision.contentId);
    if (revision === null || evidence === null || span === null || content === null) throw new SourceEvidenceStateCorrupt();
    return {
      sourceId: source.sourceId,
      sourceRevisionId: revision.sourceRevisionId,
      evidenceId: evidence.evidenceId,
      evidenceSpanId: span.evidenceSpanId,
      textSha256: content.sha256,
      lifecycleState: source.lifecycleState,
    };
  }

  record(input: {
    readonly sourceId: string;
    readonly userId: string;
    readonly commandId: string;
    readonly text: string;
    readonly permissionGeneration: number;
    readonly feedbackId?: string;
    readonly expectedFeedbackRevision?: number;
    readonly fingerprint?: string;
  }): { readonly record: RunFeedbackSourceRecord; readonly created: boolean } {
    const payload = Buffer.from(input.text, 'utf8');
    const typed = input.feedbackId !== undefined;
    let textSha256: string;
    if (typed) {
      let feedback: TaskOutcomeFeedbackV1;
      try {
        feedback = JSON.parse(input.text) as TaskOutcomeFeedbackV1;
      } catch {
        throw new RunFeedbackInvalid('Task outcome feedback must be valid and at most 8 KiB');
      }
      const canonical = this.typedText(feedback);
      if (canonical !== input.text || feedback.feedbackId !== input.feedbackId) {
        throw new RunFeedbackInvalid('Task outcome feedback does not match its command identity');
      }
      textSha256 = sourceDigest(Buffer.from(canonical, 'utf8'));
    } else {
      textSha256 = this.textSha256(input.text);
    }
    const previous = typed ? this.findFeedback(input.userId, input.feedbackId!) : null;
    if (typed && (previous?.revisionSeq ?? 0) !== input.expectedFeedbackRevision) throw new RunFeedbackConflict();
    const existing = typed ? (previous?.record ?? null) : this.find(input.userId, input.commandId);
    if (!typed && existing !== null) {
      if (existing.sourceId !== input.sourceId || existing.textSha256 !== textSha256) throw new RunFeedbackConflict();
      return { record: existing, created: false };
    }
    if (existing !== null && existing.lifecycleState !== 'ACTIVE') throw new RunFeedbackConflict();
    const nowMs = Date.now();
    const source =
      existing === null
        ? this.repository.insertSource({
            sourceId: input.sourceId,
            userId: input.userId,
            sourceKind: 'USER_COMMAND',
            stableOriginKey: stableOriginKey('USER_COMMAND', typed ? ['TASK_OUTCOME_FEEDBACK', input.feedbackId!] : ['RUN_FEEDBACK', input.commandId]),
            originAgentId: null,
            connectorInstallationId: null,
            nativeSessionId: null,
            organization: { displayName: 'Run feedback', observedPathHint: null },
          })
        : this.repository.findSourceById(existing.sourceId);
    if (source === null) throw new SourceEvidenceStateCorrupt();
    const contentId = this.repository.insertContentObject(textSha256, payload);
    const revision = this.repository.insertRevision({
      sourceId: source.sourceId,
      parentSourceRevisionId: existing?.sourceRevisionId ?? null,
      revisionSeq: (previous?.revisionSeq ?? 0) + 1,
      revisionKind: 'USER_COMMAND_RECORDED',
      completeness: 'COMPLETE',
      origin: 'LIVE',
      contentId,
      cwdHint: null,
      nativeTurnId: null,
      permissionGeneration: input.permissionGeneration,
      deletionGenerationObserved: 0,
      occurredAtMs: nowMs,
      capturedAtMs: nowMs,
      committedAtMs: nowMs,
    });
    const evidence = this.repository.insertEvidence({
      sourceRevisionId: revision.sourceRevisionId,
      role: 'USER',
      fragmentOrdinal: 0,
      agentRegistrationId: null,
      createdAtMs: nowMs,
    });
    const span = this.repository.insertEvidenceSpans([
      {
        evidenceId: evidence.evidenceId,
        startUtf8Byte: 0,
        endUtf8Byte: payload.byteLength,
        quoteSha256: textSha256,
        lineStart: 1,
        lineEnd: input.text.split('\n').length,
        createdAtMs: nowMs,
      },
    ])[0];
    if (span === undefined) throw new SourceEvidenceStateCorrupt();
    this.repository.insertUserCommandReceipt({
      commandId: input.commandId,
      feedbackId: input.feedbackId ?? null,
      typedKind: typed ? 'TASK_OUTCOME_V1' : 'PLAIN',
      sourceId: source.sourceId,
      sourceRevisionId: revision.sourceRevisionId,
      evidenceSpanId: span.evidenceSpanId,
      commandFingerprint: input.fingerprint ?? textSha256,
      createdAtMs: nowMs,
    });
    return {
      created: true,
      record: {
        sourceId: source.sourceId,
        sourceRevisionId: revision.sourceRevisionId,
        evidenceId: evidence.evidenceId,
        evidenceSpanId: span.evidenceSpanId,
        textSha256,
        lifecycleState: source.lifecycleState,
      },
    };
  }
}
