import { sourceTargetKey } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import type { SourceIngestion } from '../../application/source-ingestion.js';
import { ConnectorInboxStateCorrupt } from '../../adapters/sqlite/connector-inbox-repository.js';
import type { SqliteDatabase } from '../../adapters/sqlite/database.js';
import type { GatewayDataLifecyclePort } from './gateway-ports.js';
import type { ConnectorInboxStore } from './local-agent-gateway-contract.js';
import type { LocalAgentGatewayDependencies } from './local-agent-gateway-dependencies.js';

export class ConnectorInboxDrainer {
  constructor(
    private readonly dependencies: {
      readonly inbox: ConnectorInboxStore;
      readonly claimLeaseMs: number;
      readonly dataLifecycle: GatewayDataLifecyclePort;
      readonly sourceIngestion: SourceIngestion;
      readonly database: SqliteDatabase;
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
  drainInboxEvent(
    inboxId: string,
  ):
    | 'committed'
    | 'discarded'
    | 'not-found'
    | 'already-terminal'
    | 'failed-corrupt'
    | 'deferred-order' {
    const row = this.dependencies.inbox.get(inboxId);
    if (row === null) {
      return 'not-found';
    }
    if (row.status !== 'accepted' && row.status !== 'retry_wait') {
      return 'already-terminal';
    }
    if (
      row.turnId !== null &&
      this.dependencies.inbox.hasEarlierPending(row.turnId, row.acceptanceSeq)
    ) {
      // The public drain seam obeys the same canonical turn ordering as the
      // durable runner; callers cannot create an assistant-only aggregate by
      // manually overtaking the user fragment.
      return 'deferred-order';
    }
    const claim = this.dependencies.inbox.claimSpecific(
      inboxId,
      this.dependencies.claimLeaseMs,
    );
    if (claim === null) {
      return 'already-terminal';
    }
    try {
      return this.drainClaimedRow(inboxId, claim.claimToken);
    } catch (error) {
      this.dependencies.inbox.releaseClaim(inboxId, claim.claimToken, row.status);
      throw error;
    }
  }

  /**
   * The CAPTURE owner-work path: the caller already holds the durable claim
   * and reports drain errors through its own failClaim, so a throw leaves
   * the claim exactly as it was.
   */
  drainClaimedInboxEvent(input: {
    inboxId: string;
    claimToken: string;
  }): 'committed' | 'discarded' | 'failed-corrupt' {
    return this.drainClaimedRow(input.inboxId, input.claimToken);
  }

  private drainClaimedRow(
    inboxId: string,
    claimToken: string,
  ): 'committed' | 'discarded' | 'failed-corrupt' {
    const row = this.dependencies.inbox.get(inboxId);
    if (row === null || row.status !== 'running' || row.claimToken !== claimToken) {
      throw new ConnectorInboxStateCorrupt();
    }
    return this.dependencies.database.transaction(() => {
      if (row.payload === null || row.turnId === null) {
        // An unfinished row without payload is corrupt; fail terminally.
        this.dependencies.inbox.failClaimTerminal(
          inboxId,
          claimToken,
          'CONNECTOR_INBOX_STATE_CORRUPT',
        );
        return 'failed-corrupt' as const;
      }
      const barrier = this.dependencies.dataLifecycle.deletionBarrierFor(
        'source',
        sourceTargetKey({
          turnId: row.turnId,
          agentRegistrationId: row.agentRegistrationId,
          connectorInstallationId: row.connectorInstallationId,
          nativeSessionId: row.nativeSessionId,
          nativeTurnId: row.nativeTurnId,
          projectId: row.projectId,
        }),
      );
      if (barrier !== null && barrier.generation > row.deletionGenerationObserved) {
        this.dependencies.inbox.completeClaimDiscarded(
          inboxId,
          claimToken,
          'DELETED_GENERATION',
        );
        return 'discarded' as const;
      }
      const result = this.dependencies.sourceIngestion.captureAcceptedConversationEvent({
        turnId: row.turnId,
        agentRegistrationId: row.agentRegistrationId,
        connectorInstallationId: row.connectorInstallationId,
        nativeSessionId: row.nativeSessionId,
        projectId: row.projectId,
        eventIdentityKey: row.identityKey,
        acceptanceSeq: row.acceptanceSeq,
        agentSessionGeneration: row.agentSessionGeneration,
        nativeTurnId: row.nativeTurnId,
        eventKind: row.eventKind,
        payload: row.payload,
        payloadSha256: row.payloadSha256,
        stopCycle: row.stopCycle,
        stopHookActive: row.stopHookActive,
        permissionGeneration: row.permissionGeneration,
        deletionGenerationObserved: row.deletionGenerationObserved,
        occurredAtMs: row.occurredAtMs,
        capturedAtMs: row.capturedAtMs,
        receivedAtMs: row.receivedAtMs,
      });
      if (result.outcome === 'COMMITTED') {
        // F1-06: the automatic-coverage wake and the Hook explicit-intent
        // submit share this capture transaction (the owner-work handoff).
        this.dependencies.conversationCommitHook?.({
          eventKind: row.eventKind,
          agentRegistrationId: row.agentRegistrationId,
          connectorInstallationId: row.connectorInstallationId,
          nativeSessionId: row.nativeSessionId,
          projectId: row.projectId,
          eventIdentityKey: row.identityKey,
          promptText: row.eventKind === 'USER_PROMPT_SUBMITTED' ? row.payload : null,
        });
      }
      this.dependencies.inbox.completeClaimCommitted(
        inboxId,
        claimToken,
        result.sourceRevisionId,
        result.sourceGeneration,
      );
      return 'committed' as const;
    });
  }
}
