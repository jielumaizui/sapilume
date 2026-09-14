import { randomUUID } from 'node:crypto';
import type { RunFeedbackSourceRecord } from './source-evidence-contract.js';
import type { SourceEvidenceRepository } from './source-evidence-persistence-contract.js';
import { sourceDigest, SourceEvidenceStateCorrupt, stableOriginKey, unicodeScalarLength } from './source-evidence-values.js';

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
  }): { readonly record: RunFeedbackSourceRecord; readonly created: boolean } {
    const payload = Buffer.from(input.text, 'utf8');
    const textSha256 = this.textSha256(input.text);
    const existing = this.find(input.userId, input.commandId);
    if (existing !== null) {
      if (existing.sourceId !== input.sourceId || existing.textSha256 !== textSha256) throw new RunFeedbackConflict();
      return { record: existing, created: false };
    }
    const nowMs = Date.now();
    const source = this.repository.insertSource({
      sourceId: input.sourceId,
      userId: input.userId,
      sourceKind: 'USER_COMMAND',
      stableOriginKey: stableOriginKey('USER_COMMAND', ['RUN_FEEDBACK', input.commandId]),
      originAgentId: null,
      connectorInstallationId: null,
      nativeSessionId: null,
      organization: { displayName: 'Run feedback', observedPathHint: null },
    });
    const contentId = this.repository.insertContentObject(textSha256, payload);
    const revision = this.repository.insertRevision({
      sourceId: source.sourceId,
      parentSourceRevisionId: null,
      revisionSeq: 1,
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
