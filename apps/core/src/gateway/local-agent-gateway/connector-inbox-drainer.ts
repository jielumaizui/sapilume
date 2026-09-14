import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { SourceEvidenceStateCorrupt } from '../../modules/source-evidence/source-evidence-values.js';
import type { GatewayDataLifecyclePort } from './gateway-ports.js';
import type { LocalAgentGatewayDependencies } from './local-agent-gateway-dependencies.js';
import type { AgentRuntime } from '../../modules/agent-runtime/agent-runtime.js';

export class ConnectorInboxDrainer {
  constructor(
    private readonly dependencies: {
      readonly sourceEvidence: SourceEvidence;
      readonly userId: () => string;
      readonly claimLeaseMs: number;
      readonly dataLifecycle: GatewayDataLifecyclePort;
      readonly agentRuntime: Pick<AgentRuntime, 'linkSourceFact'>;
      readonly conversationCommitHook: LocalAgentGatewayDependencies['conversationCommitHook'];
    },
  ) {}

  /**
   * Drains one accepted inbox row through the source-ingestion application
   * path into SourceEvidence. The row is claimed first; on a drain error the
   * claim is released so the caller's error leaves the row claimable again.
   * The deletion barrier is re-checked inside the same transaction: content
   * accepted before a deletion can drain, content from a deleted generation
   * never comes back.
   */
  drainInboxEvent(inboxId: string): 'committed' | 'discarded' | 'not-found' | 'already-terminal' | 'failed-corrupt' | 'deferred-order' {
    const row = this.dependencies.sourceEvidence.connectorCapture.inbox(inboxId);
    if (row === null) {
      return 'not-found';
    }
    if (row.status !== 'accepted' && row.status !== 'retry_wait') {
      return 'already-terminal';
    }
    if (this.dependencies.sourceEvidence.connectorCapture.hasEarlierEvent(inboxId)) {
      // The public drain seam obeys the same canonical turn ordering as the
      // durable runner; callers cannot create an assistant-only aggregate by
      // manually overtaking the user fragment.
      return 'deferred-order';
    }
    const claim = this.dependencies.sourceEvidence.connectorCapture.claim(inboxId, this.dependencies.claimLeaseMs);
    if (claim === null) {
      return 'already-terminal';
    }
    try {
      return this.drainClaimedRow(inboxId, claim.claimToken);
    } catch (error) {
      this.dependencies.sourceEvidence.connectorCapture.release(inboxId, claim.claimToken, row.status);
      throw error;
    }
  }

  /**
   * The CAPTURE owner-work path: the caller already holds the durable claim
   * and reports drain errors through its own failClaim, so a throw leaves
   * the claim exactly as it was.
   */
  drainClaimedInboxEvent(input: { inboxId: string; claimToken: string }): 'committed' | 'discarded' | 'failed-corrupt' {
    return this.drainClaimedRow(input.inboxId, input.claimToken);
  }

  private drainClaimedRow(inboxId: string, claimToken: string): 'committed' | 'discarded' | 'failed-corrupt' {
    const row = this.dependencies.sourceEvidence.connectorCapture.inbox(inboxId);
    if (row === null || row.status !== 'running' || row.claimToken !== claimToken) {
      throw new SourceEvidenceStateCorrupt();
    }
    return this.dependencies.sourceEvidence.transact(() => {
      if (row.payload === null) {
        // An unfinished row without payload is corrupt; fail terminally.
        this.dependencies.sourceEvidence.connectorCapture.fail(inboxId, claimToken, 'CONNECTOR_INBOX_STATE_CORRUPT');
        return 'failed-corrupt' as const;
      }
      const sourceId = this.dependencies.sourceEvidence.connectorCapture.findConversationSourceId({
        userId: this.dependencies.userId(),
        agentRegistrationId: row.agentRegistrationId,
        connectorInstallationId: row.connectorInstallationId,
        nativeSessionId: row.nativeSessionId,
      });
      const barrier = sourceId === null ? null : this.dependencies.dataLifecycle.deletionBarrierFor('source', sourceId);
      if (barrier !== null && barrier.generation > row.deletionGenerationObserved) {
        this.dependencies.sourceEvidence.connectorCapture.discard(inboxId, claimToken, 'DELETED_GENERATION');
        return 'discarded' as const;
      }
      const result = this.dependencies.sourceEvidence.connectorCapture.capture({
        connectorTurnId: row.connectorTurnId,
        userId: this.dependencies.userId(),
        agentRegistrationId: row.agentRegistrationId,
        connectorInstallationId: row.connectorInstallationId,
        nativeSessionId: row.nativeSessionId,
        nativeTurnId: row.nativeTurnId,
        eventKind: row.eventKind,
        payload: row.payload,
        payloadSha256: row.payloadSha256,
        cwdHint: row.cwdHint,
        permissionGeneration: row.permissionGeneration,
        deletionGenerationObserved: row.deletionGenerationObserved,
        occurredAtMs: row.occurredAtMs,
        capturedAtMs: row.capturedAtMs,
        receivedAtMs: row.receivedAtMs,
      });
      this.dependencies.agentRuntime.linkSourceFact({
        kind: row.eventKind === 'USER_PROMPT_SUBMITTED' ? 'SOURCE_TURN' : 'SOURCE_RESULT',
        agentRegistrationId: row.agentRegistrationId,
        connectorInstallationId: row.connectorInstallationId,
        nativeSessionId: row.nativeSessionId,
        nativeTurnId: row.nativeTurnId,
        sourceId: result.sourceId,
        sourceRevisionId: result.sourceRevisionId,
        evidenceSpanId: result.evidenceSpanId,
      });
      if (result.outcome === 'COMMITTED' && row.origin === 'LIVE') {
        // Automatic-coverage wake and Hook explicit-intent submit share this
        // capture transaction (the owner-work handoff).
        // HISTORY_BACKFILL commits never re-fire live hooks: a historical
        // prompt must not re-enter intent detection years later.
        this.dependencies.conversationCommitHook?.({
          eventKind: row.eventKind,
          agentRegistrationId: row.agentRegistrationId,
          connectorInstallationId: row.connectorInstallationId,
          nativeSessionId: row.nativeSessionId,
          eventIdentityKey: row.connectorTurnId,
          promptText: row.eventKind === 'USER_PROMPT_SUBMITTED' ? row.payload : null,
        });
      }
      this.dependencies.sourceEvidence.connectorCapture.complete(inboxId, claimToken, result.sourceRevisionId);
      return 'committed' as const;
    });
  }
}
