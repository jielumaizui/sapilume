import { CONNECTOR_CONTRACT_VERSION, type ContextDeliveryRequest, type ContextDeliveryResponse, type ContextReplayRequest } from '@sapilume/contracts/connector-contract';
import { sourceTargetKey } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import {
  AgentRuntimeCommitRejected,
  type AgentRuntime,
} from '../../modules/agent-runtime/agent-runtime.js';
import {
  ConnectorTurnStale,
  type ConnectorTurns,
} from '../../modules/connector-turn/connector-turn.js';
import type { ConnectorTurnRecord, ConversationIdentity } from '../../modules/connector-turn/connector-turn-contract.js';
import type { UserControl } from '../../modules/user-control/user-control.js';
import type { AgentSessionRecord } from '../../adapters/sqlite/agent-session-repository.js';
import type { AgentSessionStore, GatewayDataLifecyclePort } from './local-agent-gateway.js';

type ContinuationOutcome =
  | 'AGENT_DISABLED'
  | 'DISCARDED_DELETED_GENERATION'
  | 'STALE_AGENT_SESSION';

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

function toWireDeliveryOutcome(
  outcome: 'DELIVERED' | 'TRUNCATED' | 'DELIVERED_EMPTY' | 'DENIED' | 'TIMEOUT' | 'LIMIT_EXCEEDED',
): ContextDeliveryResponse['outcome'] {
  return outcome;
}

/**
 * The Context exchange behavior of the local gateway. It owns no state and
 * creates no queue: Binding/session mechanics stay with LocalAgentGateway,
 * while this collaborator composes the authoritative UserControl,
 * DataLifecycle, ConnectorTurn and AgentRuntime owners for one turn.
 */
export class ContextExchangeCoordinator {
  constructor(
    private readonly dependencies: {
      readonly userControl: UserControl;
      readonly dataLifecycle: GatewayDataLifecyclePort;
      readonly sessions: AgentSessionStore;
      readonly turns: ConnectorTurns;
      readonly agentRuntime: AgentRuntime;
      readonly authenticateBinding: (
        agentRegistrationId: string,
        codexInstallationId: string,
        presentedSecret: string | undefined,
      ) => void;
      readonly ensureOpenSession: (
        agentRegistrationId: string,
        connectorInstallationId: string,
        nativeSessionId: string,
      ) => AgentSessionRecord;
      readonly purgeClosedTurnRuntimeState: () => void;
      readonly notSynced: () => Error;
    },
  ) {}

  async deliver(
    request: ContextDeliveryRequest,
    presentedSecret: string | undefined,
  ): Promise<ContextDeliveryResponse> {
    const connection = this.dependencies.userControl
      .listAgentConnections()
      .find((entry) => entry.agentType === 'codex');
    if (connection === undefined) throw this.dependencies.notSynced();
    this.dependencies.authenticateBinding(
      connection.agentRegistrationId,
      request.codexInstallationId,
      presentedSecret,
    );

    const base = emptyResponse();
    if (connection.preference === 'disabled') return { ...base, outcome: 'AGENT_DISABLED' };

    const turnIdentity = {
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: request.codexInstallationId,
      nativeSessionId: request.nativeSessionId,
      nativeTurnId: request.nativeTurnId,
    };
    const knownTurn = this.dependencies.turns.find(turnIdentity);
    if (knownTurn?.state === 'DELETED') return { ...base, outcome: 'DISCARDED_DELETED_GENERATION' };
    if (knownTurn?.state === 'ENDED') return { ...base, outcome: 'STALE_AGENT_SESSION' };

    const existing =
      knownTurn === null
        ? null
        : await this.dependencies.agentRuntime.findRunForTurn(knownTurn.turnId);
    if (existing !== null && knownTurn !== null) {
      const continuationOutcome = this.continuationOutcome(knownTurn);
      if (continuationOutcome !== null) return { ...base, outcome: continuationOutcome };
      return {
        ...base,
        outcome: toWireDeliveryOutcome(existing.delivery.outcome),
        contextText: existing.content,
        contextPackIdentity: existing.delivery.contextPackIdentity,
        runId: existing.record.runId,
        explanationSummary: this.dependencies.agentRuntime.explanationSummary(existing.record, existing.delivery),
      };
    }

    const resolution =
      knownTurn === null
        ? this.dependencies.userControl.resolveAgentProject({
            agentRegistrationId: connection.agentRegistrationId,
            connectorInstallationId: request.codexInstallationId,
            nativeSessionId: request.nativeSessionId,
            cwd: request.projectHint?.cwd,
          })
        : { outcome: knownTurn.projectResolution, projectId: knownTurn.projectId };
    if (resolution.outcome === 'AMBIGUOUS') return { ...base, outcome: 'PROJECT_AMBIGUOUS' };
    if (resolution.outcome === 'UNBOUND') return { ...base, outcome: 'PROJECT_UNBOUND' };

    const context = this.dependencies.dataLifecycle.checkEligibility({
      useKind: 'CONTEXT_DELIVERY',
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
    if (!context.eligible) return { ...base, outcome: 'NOT_ELIGIBLE' };

    const session = this.dependencies.ensureOpenSession(
      connection.agentRegistrationId,
      request.codexInstallationId,
      request.nativeSessionId,
    );
    const barrier =
      knownTurn === null
        ? null
        : this.dependencies.dataLifecycle.deletionBarrierFor(
            'source',
            sourceTargetKey(conversationIdentityForTurn(knownTurn)),
          );
    let turn: ConnectorTurnRecord;
    try {
      turn = this.dependencies.turns.begin({
        ...turnIdentity,
        agentSessionGeneration: session.generation,
        projectId: resolution.projectId,
        projectResolution: resolution.outcome,
        capturePermissionGeneration: null,
        contextPermissionGeneration: context.generation,
        deletionGenerationObserved: barrier?.generation ?? 0,
      });
      this.dependencies.purgeClosedTurnRuntimeState();
    } catch (error) {
      if (error instanceof ConnectorTurnStale) return { ...base, outcome: 'STALE_AGENT_SESSION' };
      throw error;
    }

    let delivered: Awaited<ReturnType<AgentRuntime['beginTurnAndDeliverContext']>>;
    try {
      delivered = await this.dependencies.agentRuntime.beginTurnAndDeliverContext(
        {
          turnId: turn.turnId,
          userId: this.dependencies.userControl.getState().userId,
          agentRegistrationId: connection.agentRegistrationId,
          connectorInstallationId: request.codexInstallationId,
          agentSessionGeneration: session.generation,
          projectId: turn.projectId,
          nativeSessionId: request.nativeSessionId,
          nativeTurnId: request.nativeTurnId,
          contextPermissionGeneration: context.generation,
          deletionGenerationObserved: turn.deletionGenerationObserved,
          taskText: request.taskText,
          currentCwd: request.projectHint?.cwd ?? null,
        },
        () => this.continuationOutcome(turn) === null,
      );
    } catch (error) {
      if (error instanceof AgentRuntimeCommitRejected) {
        return { ...base, outcome: this.continuationOutcome(turn) ?? 'STALE_AGENT_SESSION' };
      }
      throw error;
    }
    const continuationOutcome = this.continuationOutcome(turn);
    if (continuationOutcome !== null) return { ...base, outcome: continuationOutcome };
    const { record, delivery, content } = delivered;
    return {
      ...base,
      outcome: toWireDeliveryOutcome(delivery.outcome),
      contextText: content,
      contextPackIdentity: delivery.contextPackIdentity,
      runId: record.runId,
      explanationSummary: this.dependencies.agentRuntime.explanationSummary(record, delivery),
    };
  }

  async replay(
    request: ContextReplayRequest,
    presentedSecret: string | undefined,
  ): Promise<ContextDeliveryResponse> {
    const connection = this.dependencies.userControl
      .listAgentConnections()
      .find((entry) => entry.agentType === request.agentType);
    if (connection === undefined) throw this.dependencies.notSynced();
    this.dependencies.authenticateBinding(
      connection.agentRegistrationId,
      request.codexInstallationId,
      presentedSecret,
    );
    const base = emptyResponse();
    if (connection.preference === 'disabled') return { ...base, outcome: 'AGENT_DISABLED' };

    const session = this.dependencies.sessions.findOpen(connection.agentRegistrationId);
    const turn = this.dependencies.turns.findLatestOpenForNativeSession({
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: request.codexInstallationId,
      nativeSessionId: request.nativeSessionId,
    });
    if (
      session === null ||
      session.connectorInstallationId !== request.codexInstallationId ||
      turn === null ||
      turn.agentSessionGeneration !== session.generation
    ) {
      return { ...base, outcome: 'STALE_AGENT_SESSION' };
    }
    const continuationOutcome = this.continuationOutcome(turn);
    if (continuationOutcome !== null) return { ...base, outcome: continuationOutcome };
    const frozen = await this.dependencies.agentRuntime.findRunForTurn(turn.turnId);
    if (frozen === null) return { ...base, outcome: 'NOT_ELIGIBLE' };
    return {
      ...base,
      outcome: toWireDeliveryOutcome(frozen.delivery.outcome),
      contextText: frozen.content,
      contextPackIdentity: frozen.delivery.contextPackIdentity,
      runId: frozen.record.runId,
      explanationSummary: this.dependencies.agentRuntime.explanationSummary(frozen.record, frozen.delivery),
    };
  }

  private continuationOutcome(expectedTurn: ConnectorTurnRecord): ContinuationOutcome | null {
    const connection = this.dependencies.userControl
      .listAgentConnections()
      .find((entry) => entry.agentRegistrationId === expectedTurn.agentRegistrationId);
    if (connection?.preference === 'disabled') return 'AGENT_DISABLED';
    if (connection === undefined) return 'STALE_AGENT_SESSION';
    const currentTurn = this.dependencies.turns.find({
      agentRegistrationId: expectedTurn.agentRegistrationId,
      connectorInstallationId: expectedTurn.connectorInstallationId,
      nativeSessionId: expectedTurn.nativeSessionId,
      nativeTurnId: expectedTurn.nativeTurnId,
    });
    if (currentTurn?.state === 'DELETED') return 'DISCARDED_DELETED_GENERATION';
    if (
      currentTurn === null ||
      currentTurn.state !== 'OPEN' ||
      currentTurn.turnId !== expectedTurn.turnId ||
      currentTurn.agentSessionGeneration !== expectedTurn.agentSessionGeneration
    ) {
      return 'STALE_AGENT_SESSION';
    }
    const session = this.dependencies.sessions.findOpen(expectedTurn.agentRegistrationId);
    if (
      session === null ||
      session.connectorInstallationId !== expectedTurn.connectorInstallationId ||
      session.generation !== expectedTurn.agentSessionGeneration
    ) {
      return 'STALE_AGENT_SESSION';
    }
    const barrier = this.dependencies.dataLifecycle.deletionBarrierFor(
      'source',
      sourceTargetKey(conversationIdentityForTurn(currentTurn)),
    );
    return barrier !== null && barrier.generation > currentTurn.deletionGenerationObserved
      ? 'DISCARDED_DELETED_GENERATION'
      : null;
  }
}

function emptyResponse() {
  return {
    contractVersion: CONNECTOR_CONTRACT_VERSION,
    contextText: null,
    contextPackIdentity: null,
    runId: null,
    explanationSummary: null,
  } as const;
}
