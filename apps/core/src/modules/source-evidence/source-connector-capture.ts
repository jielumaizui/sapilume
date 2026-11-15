import { AgentConnectorNativeEventSchema, agentConnectorNativeEventMatchesTurn } from '@sapilume/contracts/agent-connector-contract';
import {
  type CaptureConversationCommand,
  CaptureConversationCommandSchema,
  type ConnectorEventIdentity,
  type ConversationCaptureIdentity,
  type ConversationCaptureScope,
  type DeletionBarrierPort,
  type EvidenceSpanView,
  type SourceCommitResult,
  type SourceConnectorAcceptance,
  type SourceConnectorAcceptanceInput,
  type SourceConnectorFailureSummary,
  type SourceConnectorInboxClaim,
  type SourceConnectorInboxRecord,
  type SourceConnectorTurnRecord,
  type SourceRecord,
} from './source-evidence-contract.js';
import type { ConnectorLiveTurnFacts, ConversationSourceIdentity, SourceEvidenceRepository } from './source-evidence-persistence-contract.js';
import {
  SourceEvidenceCaptureBackpressure,
  SourceEvidenceEventConflict,
  SourceEvidenceSequenceInvalid,
  SourceEvidenceStateCorrupt,
  SourceEvidenceTurnDeleted,
  sourceDigest,
  sourceTextLineCount,
} from './source-evidence-values.js';
import {
  type HookConversationTargetResolution,
  type SourceHookConversationCut,
  SourceHookConversationCutSchema,
} from './source-hook-conversation-cut-contract.js';

/** Stateless SourceEvidence leaf for Connector acceptance, durable inbox work, and conversation commits. */
export class SourceConnectorCapture {
  constructor(
    private readonly repository: SourceEvidenceRepository,
    private readonly deletionBarriers: DeletionBarrierPort,
    private readonly readSpans: (ids: readonly string[]) => readonly EvidenceSpanView[],
  ) {}

  private originalTurn(identity: ConnectorEventIdentity) {
    const turn = this.repository.findConnectorTurnByIdentity(identity)?.turn ?? null;
    if (turn?.sourceRevisionId === null || turn?.sourceRevisionId === undefined) return null;
    if (
      this.deletionBarriers.deletionBarrierFor('source', turn.captureSourceId) !== null ||
      !this.repository.isSourceRevisionAvailable(turn.captureSourceId, turn.sourceRevisionId)
    )
      return null;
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

  /** The commit hook reads this accepted fact only after detecting an actual intent. */
  acceptedHookConversationCut(identity: ConnectorEventIdentity & { readonly connectorTurnId: string }): SourceHookConversationCut | null {
    const cut = this.repository.readConnectorHookCut(identity.connectorTurnId);
    if (cut === undefined) throw new SourceEvidenceStateCorrupt();
    if (
      cut !== null &&
      (identity.eventKind !== 'USER_PROMPT_SUBMITTED' ||
        cut.commandTurnId !== identity.connectorTurnId ||
        cut.agentRegistrationId !== identity.agentRegistrationId ||
        cut.connectorInstallationId !== identity.connectorInstallationId ||
        cut.nativeSessionId !== identity.nativeSessionId ||
        cut.commandNativeTurnId !== identity.nativeTurnId)
    )
      throw new SourceEvidenceStateCorrupt();
    return cut;
  }

  resolveHookConversationCut(input: SourceHookConversationCut): HookConversationTargetResolution {
    const cut = SourceHookConversationCutSchema.parse(input);
    const command = this.repository.findConnectorTurn(cut.commandTurnId);
    if (command === null) return { state: 'UNAVAILABLE' };
    const saved = this.acceptedHookConversationCut(command);
    if (
      saved == null ||
      JSON.stringify(saved) !== JSON.stringify(cut) ||
      command.acceptanceSeq !== cut.commandAcceptanceSeq ||
      command.eventKind !== 'USER_PROMPT_SUBMITTED' ||
      command.origin !== 'LIVE' ||
      command.captureSourceId !== cut.captureSourceId ||
      command.nativeTurnId !== cut.commandNativeTurnId ||
      command.agentRegistrationId !== cut.agentRegistrationId ||
      command.connectorInstallationId !== cut.connectorInstallationId ||
      command.nativeSessionId !== cut.nativeSessionId
    )
      throw new SourceEvidenceStateCorrupt();
    const source = this.repository.findSourceById(cut.captureSourceId);
    if (cut.target === null || source === null || !this.available(source)) return { state: 'UNAVAILABLE' };
    this.assertSourceIdentity({ ...cut, userId: source.userId }, source);
    const target = this.repository.connectorLiveTurn(cut.target.connectorTurnId);
    if (target === null) return { state: 'UNAVAILABLE' };
    if (
      target.eventKind !== 'ASSISTANT_STOP_OBSERVED' ||
      target.captureSourceId !== cut.captureSourceId ||
      target.agentRegistrationId !== cut.agentRegistrationId ||
      target.connectorInstallationId !== cut.connectorInstallationId ||
      target.nativeSessionId !== cut.nativeSessionId ||
      target.nativeTurnId !== cut.target.nativeTurnId ||
      target.liveObservationSeq !== cut.target.liveObservationSeq ||
      target.liveObservationHasGap !== false
    )
      throw new SourceEvidenceStateCorrupt();
    const spans = this.nativeTurnEvidence(target);
    if (spans.length > 0 && spans.every((span) => span.eligibleForCognition && span.role === 'AGENT_GENERATED')) return { state: 'READY', spans };
    if (target.sourceRevisionId !== null) return { state: 'UNAVAILABLE' };
    const inbox = this.repository.findConnectorInboxByIdentity(target);
    return { state: inbox !== null && ['accepted', 'running', 'retry_wait'].includes(inbox.status) ? 'PENDING' : 'UNAVAILABLE' };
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
    const nativeEvent = input.nativeEvent == null ? null : AgentConnectorNativeEventSchema.parse(input.nativeEvent);
    if (!agentConnectorNativeEventMatchesTurn(nativeEvent, input)) throw new SourceEvidenceEventConflict();
    const nativeCursor = input.nativeCursor ?? null;
    const continuityGap = input.continuityGap ?? null;
    const payload = Buffer.from(input.payload, 'utf8');
    if (`sha256:${sourceDigest(payload)}` !== input.payloadSha256) throw new SourceEvidenceEventConflict();
    if (
      typeof input.userId !== 'string' ||
      input.userId.length === 0 ||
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
      const captured = this.repository.findConnectorTurnByIdentity(input);
      if (captured !== null) {
        this.assertSourceIdentity(input, captured.captureSourceIdentity);
        const existing = captured.turn;
        const observedLive = input.origin === 'LIVE' && existing.origin === 'HISTORY_BACKFILL';
        const sameOrigin = input.origin === existing.origin;
        if (
          existing.payloadSha256 !== input.payloadSha256 ||
          JSON.stringify(existing.nativeEvent ?? null) !== JSON.stringify(nativeEvent) ||
          (sameOrigin &&
            (existing.nativeCursor !== nativeCursor ||
              existing.continuityGap?.code !== continuityGap?.code ||
              existing.continuityGap?.afterCursor !== continuityGap?.afterCursor))
        )
          throw new SourceEvidenceEventConflict();
        if (observedLive && existing.liveObservedAtMs === null)
          this.repository.noteConnectorLiveObservation(existing.connectorTurnId, input.capturedAtMs, continuityGap !== null);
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
      const family = this.repository.findConnectorTurnFamily(input);
      if (input.origin === 'LIVE' && input.eventKind === 'ASSISTANT_STOP_OBSERVED' && !family.some((turn) => turn.eventKind === 'USER_PROMPT_SUBMITTED'))
        throw new SourceEvidenceSequenceInvalid('live assistant requires its accepted USER turn');
      const source = family.length === 0 ? this.repository.ensureConversationSource(input) : this.repository.findSourceById(family[0]!.captureSourceId);
      this.assertSourceIdentity(input, source);
      if (family.some((turn) => turn.captureSourceId !== source.sourceId)) throw new SourceEvidenceStateCorrupt();
      if (!this.available(source)) throw new SourceEvidenceTurnDeleted();
      const accepted = this.repository.insertConnectorAcceptance(input, source.sourceId);
      if (input.origin === 'LIVE' && input.eventKind === 'USER_PROMPT_SUBMITTED') this.freezeHookCut(accepted);
      return {
        outcome: 'ACCEPTED',
        inboxId: accepted.inboxId,
        connectorTurnId: accepted.connectorTurnId,
        stopCycle: accepted.stopCycle,
      };
    });
  }

  private freezeHookCut(command: SourceConnectorInboxRecord): void {
    const candidate = adjacentHookConversationTarget(command, this.repository.connectorLiveWindow(command.captureSourceId, command.acceptanceSeq));
    const target =
      candidate !== null && !this.repository.hasUnknownConnectorLiveOrderSince(command.captureSourceId, candidate.userSeq) ? candidate.target : null;
    this.repository.freezeConnectorHookCut(
      SourceHookConversationCutSchema.parse({
        agentRegistrationId: command.agentRegistrationId,
        connectorInstallationId: command.connectorInstallationId,
        nativeSessionId: command.nativeSessionId,
        captureSourceId: command.captureSourceId,
        commandTurnId: command.connectorTurnId,
        commandNativeTurnId: command.nativeTurnId,
        commandAcceptanceSeq: command.acceptanceSeq,
        target,
      }),
    );
  }

  inbox(inboxId: string): SourceConnectorInboxRecord | null {
    return this.repository.getConnectorInbox(inboxId);
  }

  findEvent(identity: ConnectorEventIdentity): SourceConnectorTurnRecord | null {
    return this.repository.findConnectorTurnByIdentity(identity)?.turn ?? null;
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

  conversationScope(input: ConversationCaptureIdentity & { readonly nativeTurnId: string | null }): ConversationCaptureScope {
    const family = input.nativeTurnId === null ? [] : this.repository.findConnectorTurnFamily({ ...input, nativeTurnId: input.nativeTurnId });
    if (family.length > 0) {
      const source = this.boundSource(input, family[0]!.captureSourceId);
      if (family.some((turn) => turn.captureSourceId !== source.sourceId)) throw new SourceEvidenceStateCorrupt();
      return { sourceId: source.sourceId, conversationCaptureGeneration: source.conversationCaptureGeneration, available: this.available(source) };
    }
    const head = this.repository.findConversationHead(input);
    let available = true;
    if (head?.activeSourceId != null) {
      const source = this.boundSource(input, head.activeSourceId);
      if (source.lifecycleState !== 'ACTIVE' || source.conversationCaptureGeneration !== head.generation) throw new SourceEvidenceStateCorrupt();
      available = this.available(source);
    }
    return { sourceId: head?.activeSourceId ?? null, conversationCaptureGeneration: head?.generation ?? 0, available };
  }

  private available(source: SourceRecord): boolean {
    return source.lifecycleState === 'ACTIVE' && this.deletionBarriers.deletionBarrierFor('source', source.sourceId) === null;
  }

  private boundSource(input: ConversationCaptureIdentity, sourceId: string): SourceRecord {
    const source = this.repository.findSourceById(sourceId);
    this.assertSourceIdentity(input, source);
    return source;
  }

  private assertSourceIdentity(input: ConversationCaptureIdentity, source: ConversationSourceIdentity | null): asserts source is ConversationSourceIdentity {
    if (
      source === null ||
      typeof source.sourceId !== 'string' ||
      source.sourceId.length === 0 ||
      [source.originAgentId, source.connectorInstallationId, source.nativeSessionId].some((id) => typeof id !== 'string' || id.length === 0) ||
      source.userId !== input.userId ||
      source.sourceKind !== 'AGENT_CONVERSATION' ||
      source.originAgentId !== input.agentRegistrationId ||
      source.connectorInstallationId !== input.connectorInstallationId ||
      source.nativeSessionId !== input.nativeSessionId
    )
      throw new SourceEvidenceStateCorrupt();
  }

  capture(rawCommand: CaptureConversationCommand): SourceCommitResult {
    const input = CaptureConversationCommandSchema.parse(rawCommand);
    const payload = Buffer.from(input.payload, 'utf8');
    const payloadDigest = sourceDigest(payload);
    if (`sha256:${payloadDigest}` !== input.payloadSha256) throw new SourceEvidenceEventConflict();
    return this.repository.transact(() => {
      const turn = this.repository.findConnectorTurn(input.connectorTurnId);
      if (turn === null) throw new SourceEvidenceSequenceInvalid('unknown connector turn');
      if (
        turn.agentRegistrationId !== input.agentRegistrationId ||
        turn.connectorInstallationId !== input.connectorInstallationId ||
        turn.nativeSessionId !== input.nativeSessionId ||
        turn.nativeTurnId !== input.nativeTurnId ||
        turn.eventKind !== input.eventKind ||
        turn.payloadSha256 !== input.payloadSha256
      )
        throw new SourceEvidenceEventConflict();
      const source = this.boundSource(input, turn.captureSourceId);
      if (!this.available(source)) throw new SourceEvidenceTurnDeleted();
      if (turn.sourceRevisionId !== null) return this.replay(turn.sourceRevisionId, input.payloadSha256);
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
          quoteSha256: payloadDigest,
          lineStart: 1,
          lineEnd: sourceTextLineCount(input.payload),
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

/** One pure adjacency rule, shared by acceptance and validation of its immutable stored cut. */
export function adjacentHookConversationTarget(
  command: Pick<
    SourceConnectorInboxRecord,
    'agentRegistrationId' | 'connectorInstallationId' | 'nativeSessionId' | 'nativeTurnId' | 'captureSourceId' | 'acceptanceSeq' | 'continuityGap'
  >,
  window: readonly ConnectorLiveTurnFacts[],
): { target: NonNullable<SourceHookConversationCut['target']>; userSeq: number } | null {
  if (window.length < 2) return null;
  const user = window.at(-1);
  const assistant = window.find((turn) => turn.eventKind === 'ASSISTANT_STOP_OBSERVED' && turn.nativeEvent?.parentSessionId == null);
  if (
    user === undefined ||
    assistant === undefined ||
    window
      .slice(0, -1)
      .some(
        (turn) =>
          turn.eventKind !== 'ASSISTANT_STOP_OBSERVED' ||
          turn.nativeTurnId !== user.nativeTurnId ||
          turn.liveObservationHasGap !== false ||
          turn.agentRegistrationId !== user.agentRegistrationId ||
          turn.connectorInstallationId !== user.connectorInstallationId ||
          turn.nativeSessionId !== user.nativeSessionId ||
          turn.captureSourceId !== user.captureSourceId,
      )
  )
    return null;
  const pair =
    assistant !== undefined &&
    user !== undefined &&
    command.continuityGap === null &&
    assistant.eventKind === 'ASSISTANT_STOP_OBSERVED' &&
    user.eventKind === 'USER_PROMPT_SUBMITTED' &&
    assistant.nativeTurnId === user.nativeTurnId &&
    assistant.nativeTurnId !== command.nativeTurnId &&
    assistant.liveObservationHasGap === false &&
    user.liveObservationHasGap === false &&
    assistant.liveObservationSeq !== null &&
    user.liveObservationSeq !== null &&
    user.liveObservationSeq < assistant.liveObservationSeq &&
    [assistant, user].every(
      (turn) =>
        turn.agentRegistrationId === command.agentRegistrationId &&
        turn.connectorInstallationId === command.connectorInstallationId &&
        turn.nativeSessionId === command.nativeSessionId,
    ) &&
    assistant.liveObservationSeq < command.acceptanceSeq &&
    assistant.captureSourceId === command.captureSourceId &&
    user.captureSourceId === command.captureSourceId;

  return pair
    ? {
        target: { connectorTurnId: assistant.connectorTurnId, nativeTurnId: assistant.nativeTurnId, liveObservationSeq: assistant.liveObservationSeq! },
        userSeq: user.liveObservationSeq!,
      }
    : null;
}
