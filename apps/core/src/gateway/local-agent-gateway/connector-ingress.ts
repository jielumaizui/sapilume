import { createHash } from 'node:crypto';
import {
  CONNECTOR_CONTRACT_VERSION,
  type ConnectorAcceptance,
  type ConnectorEventEnvelope,
  type ExchangePreflightRequest,
  type ExchangePreflightResponse,
} from '@sapilume/contracts/connector-contract';
import { sourceTargetKey } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import { ConnectorTurnStale, type ConnectorTurns } from '../../modules/connector-turn/connector-turn.js';
import type {
  ConnectorTurnRecord,
  ConversationIdentity,
} from '../../modules/connector-turn/connector-turn-contract.js';
import type { SqliteDatabase } from '../../adapters/sqlite/database.js';
import type { UserControl } from '../../modules/user-control/user-control.js';
import type { AgentSessionStore, GatewayDataLifecyclePort } from './gateway-ports.js';
import {
  LocalAgentGatewayNotSynced,
  PREFLIGHT_USER_ACTIONS,
  type ConnectorInboxStore,
} from './local-agent-gateway-contract.js';
import type { AgentBindingSessionService } from './agent-binding-session-service.js';

function conversationIdentityForTurn(turn: ConnectorTurnRecord): ConversationIdentity {
  return {
    turnId: turn.turnId,
    agentRegistrationId: turn.agentRegistrationId,
    connectorInstallationId: turn.connectorInstallationId,
    nativeSessionId: turn.nativeSessionId,
    nativeTurnId: turn.nativeTurnId,
    projectId: turn.projectId,
  };
}

function sha256Hex(secret: string): string {
  return `sha256:${createHash('sha256').update(secret, 'utf8').digest('hex')}`;
}

function userFragmentIdentityKey(envelope: ConnectorEventEnvelope): string {
  return [
    'codex',
    envelope.codexInstallationId,
    envelope.nativeSessionId,
    envelope.nativeTurnId,
    'USER_PROMPT_SUBMITTED',
  ].join('\u0000');
}

function stopObservationIdentityKey(envelope: ConnectorEventEnvelope): string {
  return [
    'codex',
    envelope.codexInstallationId,
    envelope.nativeSessionId,
    envelope.nativeTurnId,
    'ASSISTANT_STOP_OBSERVED',
    envelope.bridgeRequestId,
  ].join('\u0000');
}

export class ConnectorIngress {
  constructor(
    private readonly dependencies: {
      readonly userControl: UserControl;
      readonly sessions: AgentSessionStore;
      readonly turns: ConnectorTurns;
      readonly dataLifecycle: GatewayDataLifecyclePort;
      readonly inbox: ConnectorInboxStore;
      readonly sourceEvidence: SourceEvidence;
      readonly limits: { readonly inboxMaxPendingEvents: number; readonly inboxMaxPendingPayloadBytes: number };
      readonly database: SqliteDatabase;
      readonly binding: Pick<AgentBindingSessionService, 'authenticateBinding' | 'ensureOpenSession'>;
      readonly purgeClosedTurnRuntimeState: () => void;
    },
  ) {}

  /**
   * The default-deny boundary (F0-06). Content-free by construction: the
   * bridge asks with identity and project hints only. Nothing here persists
   * the turn identity, content, digests or reversible summaries; denial
   * leaves no trace of the turn.
   */
  async handleExchangePreflight(
    request: ExchangePreflightRequest,
    presentedSecret: string | undefined,
  ): Promise<ExchangePreflightResponse> {
    const connection = this.dependencies.userControl.getPrimaryAgentConnection(request.agentType);
    if (connection === null) {
      throw new LocalAgentGatewayNotSynced();
    }
    this.dependencies.binding.authenticateBinding(
      connection.agentRegistrationId,
      request.codexInstallationId,
      presentedSecret,
    );

    const base = {
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      projectResolution: null,
      projectId: null,
      captureEligible: false,
      contextEligible: false,
      captureGeneration: null,
      contextGeneration: null,
      userAction: null,
    } as const;

    if (connection.preference === 'disabled') {
      return { ...base, outcome: 'AGENT_DISABLED' };
    }

    const isContentEvent =
      request.eventKind === 'USER_PROMPT_SUBMITTED' ||
      request.eventKind === 'ASSISTANT_STOP_OBSERVED';
    if (isContentEvent && request.nativeTurnId === null) {
      return { ...base, outcome: 'CODEX_NATIVE_TURN_ID_MISSING' };
    }

    const openSession = this.dependencies.sessions.findOpen(connection.agentRegistrationId);
    const existingTurn =
      request.nativeTurnId === null ||
      openSession === null ||
      openSession.connectorInstallationId !== request.codexInstallationId
        ? null
        : this.dependencies.turns.findOpen(
            {
              agentRegistrationId: connection.agentRegistrationId,
              connectorInstallationId: request.codexInstallationId,
              nativeSessionId: request.nativeSessionId,
              nativeTurnId: request.nativeTurnId,
            },
            openSession.generation,
          );
    const resolution =
      existingTurn === null
        ? this.dependencies.userControl.resolveAgentProject({
            agentRegistrationId: connection.agentRegistrationId,
            connectorInstallationId: request.codexInstallationId,
            nativeSessionId: request.nativeSessionId,
            cwd: request.projectHint?.cwd,
          })
        : {
            outcome: existingTurn.projectResolution,
            projectId: existingTurn.projectId,
          };
    if (resolution.outcome === 'AMBIGUOUS') {
      return {
        ...base,
        outcome: 'PROJECT_AMBIGUOUS',
        projectResolution: 'AMBIGUOUS',
        userAction: PREFLIGHT_USER_ACTIONS.PROJECT_AMBIGUOUS,
      };
    }
    if (resolution.outcome === 'UNBOUND') {
      return {
        ...base,
        outcome: 'PROJECT_UNBOUND',
        projectResolution: 'UNBOUND',
        userAction: PREFLIGHT_USER_ACTIONS.PROJECT_UNBOUND,
      };
    }

    const eligibilityScope = {
      userId: this.dependencies.userControl.getState().userId,
      agentRegistrationId: connection.agentRegistrationId,
      projectId: resolution.projectId,
      sourceId: null,
      operationId: null,
      processingLocation: null,
      providerId: null,
      profileGeneration: null,
    } as const;
    const capture = this.dependencies.dataLifecycle.checkEligibility({
      useKind: 'NEW_CONVERSATION_CAPTURE',
      scope: eligibilityScope,
    });
    const context = this.dependencies.dataLifecycle.checkEligibility({
      useKind: 'CONTEXT_DELIVERY',
      scope: eligibilityScope,
    });
    let captureGranted = capture.eligible;
    const contextGranted = context.eligible;

    // A Stop observation stays eligible while its turn is in flight, even if
    // capture was revoked after the user fragment was accepted — but never
    // for a fragment the deletion barrier already tombstoned.
    if (request.eventKind === 'ASSISTANT_STOP_OBSERVED') {
      if (existingTurn === null || existingTurn.capturePermissionGeneration === null) {
        return {
          ...base,
          outcome: 'STALE_AGENT_SESSION',
          projectResolution: resolution.outcome,
          projectId: 'projectId' in resolution ? resolution.projectId : null,
        };
      }
      const barrier = this.dependencies.dataLifecycle.deletionBarrierFor(
        'source',
        sourceTargetKey(conversationIdentityForTurn(existingTurn)),
      );
      const tombstoned =
        barrier !== null &&
        existingTurn.deletionGenerationObserved < barrier.generation;
      captureGranted = !tombstoned;
    }

    return {
      ...base,
      outcome: captureGranted || contextGranted ? 'ELIGIBLE' : 'DATA_USE_DENIED',
      projectResolution: resolution.outcome,
      projectId: resolution.projectId,
      captureEligible: captureGranted,
      contextEligible: contextGranted,
      captureGeneration: captureGranted ? capture.generation : null,
      contextGeneration: contextGranted ? context.generation : null,
    };
  }

  /**
   * Durable acceptance of one content event (F0-07). Everything is re-checked
   * here: binding, preference, project resolution, current data eligibility,
   * deletion barrier, idempotency and backpressure. The payload only enters
   * the inbox after all of them pass; that accepted row is the durable work.
   */
  async handleExchangeEvent(
    envelope: ConnectorEventEnvelope,
    presentedSecret: string | undefined,
  ): Promise<ConnectorAcceptance> {
    const connection = this.dependencies.userControl.getPrimaryAgentConnection('codex');
    if (connection === null) {
      throw new LocalAgentGatewayNotSynced();
    }
    this.dependencies.binding.authenticateBinding(
      connection.agentRegistrationId,
      envelope.codexInstallationId,
      presentedSecret,
    );

    const denied = (
      outcome: ConnectorAcceptance['outcome'],
      extra: Partial<Pick<ConnectorAcceptance, 'inboxId' | 'stopCycle'>> = {},
    ): ConnectorAcceptance => ({
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      outcome,
      inboxId: null,
      stopCycle: null,
      ...extra,
    });

    if (connection.preference === 'disabled') {
      return denied('AGENT_DISABLED');
    }

    let session = this.dependencies.sessions.findOpen(connection.agentRegistrationId);
    const turnIdentity = {
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: envelope.codexInstallationId,
      nativeSessionId: envelope.nativeSessionId,
      nativeTurnId: envelope.nativeTurnId,
    };
    const knownTurn = this.dependencies.turns.find(turnIdentity);
    let turn =
      session === null || session.connectorInstallationId !== envelope.codexInstallationId
        ? null
        : this.dependencies.turns.findOpen(turnIdentity, session.generation);
    if (knownTurn?.state === 'DELETED') {
      return denied('DISCARDED_DELETED_GENERATION');
    }
    // A retained Source revision is an idempotency receipt, not a deletion
    // bypass. Gate before `committedEventReplay()` reads its content digest so
    // a partial delete never turns late replay into a content-equality oracle.
    if (knownTurn !== null) {
      const barrier = this.dependencies.dataLifecycle.deletionBarrierFor(
        'source',
        sourceTargetKey(conversationIdentityForTurn(knownTurn)),
      );
      if (barrier !== null && knownTurn.deletionGenerationObserved < barrier.generation) {
        return denied('DISCARDED_DELETED_GENERATION');
      }
    }
    const fragmentKey = userFragmentIdentityKey(envelope);
    if (envelope.eventKind === 'USER_PROMPT_SUBMITTED') {
      const existing = this.dependencies.inbox.findByIdentityKey(fragmentKey);
      if (existing !== null) {
        return existing.eventKind === envelope.eventKind &&
          existing.stopHookActive === envelope.stopHookActive &&
          existing.payloadSha256 === sha256Hex(envelope.payload)
          ? denied('NO_CHANGE_IDEMPOTENT', { inboxId: existing.inboxId })
          : denied('SOURCE_EVENT_CONFLICT');
      }
      // Inbox is a bounded acceptance buffer, not the long-lived idempotency
      // owner. Once its compact receipt expires, the canonical SourceRevision
      // still answers the same user-fragment identity without re-admission.
      const sourceReplay = this.dependencies.sourceEvidence.committedEventReplay(
        fragmentKey,
        envelope.eventKind,
        envelope.stopHookActive,
        envelope.payload,
      );
      if (sourceReplay.outcome !== 'absent') {
        return sourceReplay.outcome === 'match'
          ? denied('NO_CHANGE_IDEMPOTENT')
          : denied('SOURCE_EVENT_CONFLICT');
      }
    } else {
      const replay = this.dependencies.inbox.findStopByBridgeRequest(
        connection.agentRegistrationId,
        envelope.codexInstallationId,
        envelope.nativeSessionId,
        envelope.nativeTurnId,
        envelope.bridgeRequestId,
      );
      if (replay !== null) {
        if (
          replay.stopHookActive !== envelope.stopHookActive ||
          replay.payloadSha256 !== sha256Hex(envelope.payload)
        ) {
          return denied('SOURCE_EVENT_CONFLICT');
        }
        return denied('NO_CHANGE_IDEMPOTENT', {
          inboxId: replay.inboxId,
          stopCycle: replay.stopCycle,
        });
      }
      const sourceReplay = this.dependencies.sourceEvidence.committedEventReplay(
        stopObservationIdentityKey(envelope),
        envelope.eventKind,
        envelope.stopHookActive,
        envelope.payload,
      );
      if (sourceReplay.outcome !== 'absent') {
        return sourceReplay.outcome === 'match'
          ? denied('NO_CHANGE_IDEMPOTENT', { stopCycle: sourceReplay.stopCycle })
          : denied('SOURCE_EVENT_CONFLICT');
      }
    }
    if (envelope.eventKind === 'ASSISTANT_STOP_OBSERVED' && turn === null) {
      return denied('STALE_AGENT_SESSION');
    }
    const resolution =
      turn === null
        ? this.dependencies.userControl.resolveAgentProject({
            agentRegistrationId: connection.agentRegistrationId,
            connectorInstallationId: envelope.codexInstallationId,
            nativeSessionId: envelope.nativeSessionId,
            cwd: envelope.projectHint?.cwd,
          })
        : {
            outcome: turn.projectResolution,
            projectId: turn.projectId,
          };
    if (resolution.outcome === 'AMBIGUOUS') {
      return denied('PROJECT_AMBIGUOUS');
    }
    if (resolution.outcome === 'UNBOUND') {
      return denied('PROJECT_UNBOUND');
    }

    const capture = this.dependencies.dataLifecycle.checkEligibility({
      useKind: 'NEW_CONVERSATION_CAPTURE',
      scope: {
        userId: this.dependencies.userControl.getState().userId,
        agentRegistrationId: connection.agentRegistrationId,
        projectId: resolution.projectId,
        sourceId: null,
        operationId: null,
        processingLocation: null,
        providerId: null,
        profileGeneration: null,
      },
    });
    const captureGranted = capture.eligible;
    const barrier =
      turn === null
        ? null
        : this.dependencies.dataLifecycle.deletionBarrierFor(
            'source',
            sourceTargetKey(conversationIdentityForTurn(turn)),
          );
    if (envelope.eventKind === 'USER_PROMPT_SUBMITTED') {
      if (!captureGranted) {
        return denied('DATA_USE_DENIED');
      }
    } else {
      // A retained Inbox receipt answers only an exact replay above. The
      // ConnectorTurn remains the authority for every new Stop observation's
      // prospective revocation and deletion eligibility.
      if (turn === null || turn.capturePermissionGeneration === null) {
        return denied('STALE_AGENT_SESSION');
      }
      if (barrier !== null && turn.deletionGenerationObserved < barrier.generation) {
        return denied('DISCARDED_DELETED_GENERATION');
      }
    }

    const volume = this.dependencies.inbox.pendingVolume();
    if (
      volume.rows >= this.dependencies.limits.inboxMaxPendingEvents ||
      volume.payloadBytes + Buffer.byteLength(envelope.payload, 'utf8') >
        this.dependencies.limits.inboxMaxPendingPayloadBytes
    ) {
      return denied('CAPTURE_BACKPRESSURE');
    }

    // New content is hashed only after the authoritative Project,
    // permission, deletion and capacity checks pass. Receipt replay is the
    // sole earlier digest use because it compares against an already accepted
    // event rather than admitting a new behavior.
    const payloadSha256 = sha256Hex(envelope.payload);

    if (session === null || session.connectorInstallationId !== envelope.codexInstallationId) {
      session = this.dependencies.binding.ensureOpenSession(
        connection.agentRegistrationId,
        envelope.codexInstallationId,
        envelope.nativeSessionId,
      );
    }
    if (turn === null || envelope.eventKind === 'USER_PROMPT_SUBMITTED') {
      try {
        turn = this.dependencies.turns.begin({
          agentRegistrationId: connection.agentRegistrationId,
          connectorInstallationId: envelope.codexInstallationId,
          nativeSessionId: envelope.nativeSessionId,
          nativeTurnId: envelope.nativeTurnId,
          agentSessionGeneration: session.generation,
          projectId: resolution.projectId,
          projectResolution: resolution.outcome,
          capturePermissionGeneration: capture.generation,
          contextPermissionGeneration: null,
          deletionGenerationObserved: turn?.deletionGenerationObserved ?? 0,
        });
        this.dependencies.purgeClosedTurnRuntimeState();
      } catch (error) {
        if (error instanceof ConnectorTurnStale) {
          return denied('STALE_AGENT_SESSION');
        }
        throw error;
      }
    }
    const acceptance = this.dependencies.database.transaction(() => {
      // ConnectorTurn owns the acceptance-time sequence. Reserving and
      // inserting the Inbox row are one commit, so a failed insert cannot
      // consume a cycle and expired Inbox receipts cannot permit reuse.
      const stopCycle =
        envelope.eventKind === 'ASSISTANT_STOP_OBSERVED'
          ? this.dependencies.turns.reserveNextStopCycle(turn.turnId)
          : null;
      const accepted = this.dependencies.inbox.insertAccepted({
        identityKey:
          envelope.eventKind === 'USER_PROMPT_SUBMITTED'
            ? fragmentKey
            : stopObservationIdentityKey(envelope),
        turnId: turn.turnId,
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId: envelope.codexInstallationId,
        agentSessionGeneration: session.generation,
        projectId: turn.projectId,
        projectResolution: turn.projectResolution,
        eventKind: envelope.eventKind,
        nativeSessionId: envelope.nativeSessionId,
        nativeTurnId: envelope.nativeTurnId,
        stopCycle,
        stopHookActive: envelope.stopHookActive,
        bridgeRequestId: envelope.bridgeRequestId,
        payloadSha256,
        payload: envelope.payload,
        permissionGeneration:
          envelope.eventKind === 'USER_PROMPT_SUBMITTED'
            ? capture.generation
            : (turn.capturePermissionGeneration ?? 0),
        deletionGenerationObserved: turn.deletionGenerationObserved,
        occurredAtMs: envelope.occurredAtMs,
        capturedAtMs: envelope.capturedAtMs,
      });
      return { accepted, stopCycle };
    });

    return {
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      outcome: 'ACCEPTED',
      inboxId: acceptance.accepted.inboxId,
      stopCycle: acceptance.stopCycle,
    };
  }
}
