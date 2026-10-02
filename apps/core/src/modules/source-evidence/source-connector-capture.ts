import {
  type CaptureConversationCommand,
  CaptureConversationCommandSchema,
  type ConnectorEventIdentity,
  type EvidenceSpanView,
  type SourceCommitResult,
  type SourceConnectorAcceptance,
  type SourceConnectorAcceptanceInput,
  type SourceConnectorFailureSummary,
  type SourceConnectorInboxClaim,
  type SourceConnectorInboxRecord,
  type SourceConnectorTurnRecord,
} from './source-evidence-contract.js';
import type { SourceEvidenceRepository } from './source-evidence-persistence-contract.js';
import {
  SourceEvidenceCaptureBackpressure,
  SourceEvidenceEventConflict,
  SourceEvidenceSequenceInvalid,
  SourceEvidenceStateCorrupt,
  SourceEvidenceTurnDeleted,
  sourceDigest,
  stableOriginKey,
} from './source-evidence-values.js';

/** Stateless SourceEvidence leaf for Connector acceptance, durable inbox work, and conversation commits. */
export class SourceConnectorCapture {
  constructor(
    private readonly repository: SourceEvidenceRepository,
    private readonly readSpans: (ids: readonly string[]) => readonly EvidenceSpanView[],
  ) {}

  private originalTurn(identity: ConnectorEventIdentity) {
    const turn = this.repository.findConnectorTurnByIdentity(identity);
    if (turn?.sourceRevisionId === null || turn?.sourceRevisionId === undefined) return null;
    const revision = this.repository.findRevisionById(turn.sourceRevisionId);
    if (
      revision?.completeness !== 'COMPLETE' ||
      revision.origin === 'PORTABLE_RESTORE' ||
      (revision.origin === 'HISTORY_BACKFILL' && turn.liveObservedAtMs === null && !this.repository.isOriginalHistoryTurn(turn))
    )
      return null;
    return { ...turn, sourceRevisionId: revision.sourceRevisionId };
  }

  originalNativeTurnRevision(identity: ConnectorEventIdentity): string | null {
    return this.originalTurn(identity)?.sourceRevisionId ?? null;
  }

  /** Only the committed original turn may establish a native USER goal. */
  nativeTurnEvidence(identity: ConnectorEventIdentity, evidenceSpanId?: string): readonly EvidenceSpanView[] {
    const turn = this.originalTurn(identity);
    if (turn === null) return [];
    const joins =
      evidenceSpanId === undefined
        ? this.repository
            .findSpanJoinsByRevisionIds([turn.sourceRevisionId])
            .filter((span) => span.startUtf8Byte === 0 && `sha256:${span.quoteSha256}` === turn.payloadSha256)
        : this.repository.findSpanJoinsByIds([evidenceSpanId]).filter((span) => span.sourceRevisionId === turn.sourceRevisionId);
    if (joins.length === 0) return [];
    return this.readSpans(joins.map((span) => span.evidenceSpanId));
  }

  acceptedToolObservation(
    identity: Pick<ConnectorEventIdentity, 'agentRegistrationId' | 'connectorInstallationId' | 'nativeSessionId'>,
    ref: { sourceId: string; sourceRevisionId: string; evidenceSpanId: string },
  ): boolean {
    const source = this.repository.findSourceById(ref.sourceId);
    const revision = this.repository.findRevisionById(ref.sourceRevisionId);
    const span = this.repository.findSpanJoinsByIds([ref.evidenceSpanId])[0];
    return (
      source?.sourceKind === 'VERIFIED_OBSERVATION' &&
      source.lifecycleState === 'ACTIVE' &&
      source.originAgentId === identity.agentRegistrationId &&
      source.connectorInstallationId === identity.connectorInstallationId &&
      source.nativeSessionId === identity.nativeSessionId &&
      revision?.sourceId === ref.sourceId &&
      revision.origin === 'LIVE' &&
      revision.revisionKind === 'VERIFIED_OBSERVATION_RECORDED' &&
      revision.completeness === 'COMPLETE' &&
      span?.sourceRevisionId === ref.sourceRevisionId &&
      span.sourceId === ref.sourceId &&
      span.role === 'OBSERVATION' &&
      this.repository.isSourceRevisionAvailable(ref.sourceId, ref.sourceRevisionId)
    );
  }

  accept(
    input: SourceConnectorAcceptanceInput,
    limits: { readonly maxPendingEvents: number; readonly maxPendingPayloadBytes: number },
  ): SourceConnectorAcceptance {
    const nativeCursor = input.nativeCursor ?? null;
    const continuityGap = input.continuityGap ?? null;
    const payload = Buffer.from(input.payload, 'utf8');
    if (`sha256:${sourceDigest(payload)}` !== input.payloadSha256) throw new SourceEvidenceEventConflict();
    if (
      !Number.isSafeInteger(input.agentSessionGeneration) ||
      input.agentSessionGeneration < 1 ||
      !Number.isSafeInteger(input.permissionGeneration) ||
      input.permissionGeneration < 0 ||
      !Number.isSafeInteger(input.deletionGenerationObserved) ||
      input.deletionGenerationObserved < 0 ||
      !Number.isSafeInteger(input.capturedAtMs) ||
      input.capturedAtMs < 0 ||
      (input.eventKind === 'USER_PROMPT_SUBMITTED'
        ? input.stopCycle !== null || input.stopHookActive !== null
        : input.stopCycle === null || input.stopCycle < 1 || input.stopHookActive === null) ||
      (nativeCursor !== null && continuityGap !== null) ||
      (nativeCursor !== null && (nativeCursor.length === 0 || nativeCursor.length > 4_096)) ||
      (continuityGap !== null &&
        (continuityGap.code.length === 0 ||
          continuityGap.code.length > 4_096 ||
          (continuityGap.afterCursor !== null && (continuityGap.afterCursor.length === 0 || continuityGap.afterCursor.length > 4_096))))
    )
      throw new SourceEvidenceStateCorrupt();
    return this.repository.transact(() => {
      const existing = this.repository.findConnectorTurnByIdentity(input);
      if (existing !== null) {
        const observedLive = input.origin === 'LIVE' && existing.origin === 'HISTORY_BACKFILL';
        const sameOrigin = input.origin === existing.origin;
        if (
          existing.payloadSha256 !== input.payloadSha256 ||
          (sameOrigin &&
            (existing.nativeCursor !== nativeCursor ||
              existing.continuityGap?.code !== continuityGap?.code ||
              existing.continuityGap?.afterCursor !== continuityGap?.afterCursor))
        )
          throw new SourceEvidenceEventConflict();
        if (observedLive) this.repository.noteConnectorLiveObservation(existing.connectorTurnId, input.capturedAtMs);
        return {
          outcome: 'NO_CHANGE_IDEMPOTENT',
          inboxId: existing.inboxId,
          connectorTurnId: existing.connectorTurnId,
          stopCycle: existing.stopCycle,
        };
      }
      const volume = this.repository.connectorInboxPendingVolume();
      if (volume.rows >= limits.maxPendingEvents || volume.payloadBytes + payload.byteLength > limits.maxPendingPayloadBytes)
        throw new SourceEvidenceCaptureBackpressure();
      const accepted = this.repository.insertConnectorAcceptance(input);
      return {
        outcome: 'ACCEPTED',
        inboxId: accepted.inboxId,
        connectorTurnId: accepted.connectorTurnId,
        stopCycle: accepted.stopCycle,
      };
    });
  }

  inbox(inboxId: string): SourceConnectorInboxRecord | null {
    return this.repository.getConnectorInbox(inboxId);
  }

  findEvent(identity: ConnectorEventIdentity): SourceConnectorTurnRecord | null {
    return this.repository.findConnectorTurnByIdentity(identity);
  }

  hasEarlierEvent(inboxId: string): boolean {
    return this.repository.hasEarlierConnectorInboxEvent(inboxId);
  }

  claimDue(nowMs: number, limit: number, leaseMs: number): SourceConnectorInboxClaim[] {
    return this.repository.transact(() => this.repository.claimDueConnectorInbox(nowMs, limit, leaseMs));
  }

  claim(inboxId: string, leaseMs: number): SourceConnectorInboxClaim | null {
    return this.repository.transact(() => this.repository.claimConnectorInbox(inboxId, leaseMs));
  }

  renew(inboxId: string, claimToken: string, leaseUntilMs: number): boolean {
    return this.repository.renewConnectorInboxClaim(inboxId, claimToken, leaseUntilMs);
  }

  release(inboxId: string, claimToken: string, restoreStatus: 'accepted' | 'retry_wait'): void {
    this.repository.releaseConnectorInboxClaim(inboxId, claimToken, restoreStatus);
  }

  complete(inboxId: string, claimToken: string, sourceRevisionId: string): void {
    this.repository.completeConnectorInboxClaim(inboxId, claimToken, sourceRevisionId);
  }

  discard(inboxId: string, claimToken: string, errorCode: string): void {
    this.repository.discardConnectorInboxClaim(inboxId, claimToken, errorCode);
  }

  retry(inboxId: string, claimToken: string, dueAtMs: number, errorCode: string): void {
    this.repository.retryConnectorInboxClaim(inboxId, claimToken, dueAtMs, errorCode);
  }

  fail(inboxId: string, claimToken: string, errorCode: string): void {
    this.repository.failConnectorInboxClaim(inboxId, claimToken, errorCode);
  }

  recoverExpired(nowMs: number): number {
    return this.repository.recoverExpiredConnectorInboxClaims(nowMs);
  }

  purgeTerminal(beforeMs: number, limit: number): number {
    return this.repository.purgeTerminalConnectorInbox(beforeMs, limit);
  }

  failureSummary(): SourceConnectorFailureSummary | null {
    return this.repository.connectorInboxFailureSummary();
  }

  findConversationSourceId(input: { userId: string; agentRegistrationId: string; connectorInstallationId: string; nativeSessionId: string }): string | null {
    return (
      this.repository.findSourceByStableOrigin({
        userId: input.userId,
        sourceKind: 'AGENT_CONVERSATION',
        stableOriginKey: stableOriginKey('AGENT_CONVERSATION', [input.agentRegistrationId, input.connectorInstallationId, input.nativeSessionId]),
      })?.sourceId ?? null
    );
  }

  capture(rawCommand: CaptureConversationCommand): SourceCommitResult {
    const input = CaptureConversationCommandSchema.parse(rawCommand);
    const payload = Buffer.from(input.payload, 'utf8');
    if (`sha256:${sourceDigest(payload)}` !== input.payloadSha256) throw new SourceEvidenceEventConflict();
    return this.repository.transact(() => {
      const turn = this.repository.findConnectorTurn(input.connectorTurnId);
      if (turn === null) throw new SourceEvidenceSequenceInvalid('unknown connector turn');
      if (turn.sourceRevisionId !== null) return this.replay(turn.sourceRevisionId, input.payloadSha256);
      const origin = stableOriginKey('AGENT_CONVERSATION', [input.agentRegistrationId, input.connectorInstallationId, input.nativeSessionId]);
      const source =
        this.repository.findSourceByStableOrigin({
          userId: input.userId,
          sourceKind: 'AGENT_CONVERSATION',
          stableOriginKey: origin,
        }) ??
        this.repository.insertSource({
          userId: input.userId,
          sourceKind: 'AGENT_CONVERSATION',
          stableOriginKey: origin,
          originAgentId: input.agentRegistrationId,
          connectorInstallationId: input.connectorInstallationId,
          nativeSessionId: input.nativeSessionId,
          organization: {
            displayName: null,
            observedPathHint: null,
          },
        });
      if (source.lifecycleState !== 'ACTIVE') throw new SourceEvidenceTurnDeleted();
      const latest = this.repository.findLatestRevision(source.sourceId);
      const contentId = this.repository.insertContentObject(input.payloadSha256, payload);
      const committedAtMs = Date.now();
      const revision = this.repository.insertRevision({
        sourceId: source.sourceId,
        parentSourceRevisionId: latest?.sourceRevisionId ?? null,
        revisionSeq: (latest?.revisionSeq ?? 0) + 1,
        revisionKind: input.eventKind,
        completeness: 'COMPLETE',
        origin: turn.origin,
        contentId,
        cwdHint: input.cwdHint,
        nativeTurnId: input.nativeTurnId,
        permissionGeneration: input.permissionGeneration,
        deletionGenerationObserved: input.deletionGenerationObserved,
        occurredAtMs: input.occurredAtMs,
        capturedAtMs: input.capturedAtMs,
        committedAtMs,
      });
      const evidence = this.repository.insertEvidence({
        sourceRevisionId: revision.sourceRevisionId,
        role: input.eventKind === 'USER_PROMPT_SUBMITTED' ? 'USER' : 'AGENT_GENERATED',
        fragmentOrdinal: 0,
        agentRegistrationId: input.agentRegistrationId,
        createdAtMs: committedAtMs,
      });
      this.repository.exactQuoteIndex.recordWork({
        evidenceId: evidence.evidenceId,
        sourceRevisionId: revision.sourceRevisionId,
        createdAtMs: committedAtMs,
      });
      const span = this.repository.insertEvidenceSpans([
        {
          evidenceId: evidence.evidenceId,
          startUtf8Byte: 0,
          endUtf8Byte: payload.byteLength,
          quoteSha256: sourceDigest(payload),
          lineStart: 1,
          lineEnd: input.payload.split('\n').length,
          createdAtMs: committedAtMs,
        },
      ])[0]!;
      if (!this.repository.bindConnectorTurnRevision(input.connectorTurnId, revision.sourceRevisionId, committedAtMs)) {
        throw new SourceEvidenceEventConflict();
      }
      return {
        outcome: 'COMMITTED',
        sourceId: source.sourceId,
        sourceRevisionId: revision.sourceRevisionId,
        evidenceId: evidence.evidenceId,
        evidenceSpanId: span.evidenceSpanId,
        sourceGeneration: source.sourceGeneration,
      };
    });
  }

  private replay(sourceRevisionId: string, payloadSha256: string): SourceCommitResult {
    const revision = this.repository.findRevisionById(sourceRevisionId);
    const evidence = revision === null ? null : this.repository.findEvidenceByRevision(sourceRevisionId);
    const span = evidence === null ? null : (this.repository.findSpansByEvidence(evidence.evidenceId)[0] ?? null);
    const source = revision === null ? null : this.repository.findSourceById(revision.sourceId);
    const content = revision?.contentId === null || revision?.contentId === undefined ? null : this.repository.readContentObject(revision.contentId);
    if (revision === null || evidence === null || span === null || source === null || content === null || `sha256:${content.sha256}` !== payloadSha256)
      throw new SourceEvidenceEventConflict();
    return {
      outcome: 'REPLAYED',
      sourceId: source.sourceId,
      sourceRevisionId,
      evidenceId: evidence.evidenceId,
      evidenceSpanId: span.evidenceSpanId,
      sourceGeneration: source.sourceGeneration,
    };
  }
}
