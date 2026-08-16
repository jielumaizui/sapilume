import { createHash } from 'node:crypto';
import {
  AGENT_CONNECTOR_CONTRACT_VERSION,
  type AgentConnectorContextDeliveryRequest,
  type AgentConnectorContextDeliveryResponse,
  type AgentConnectorContextReplayRequest,
} from '@sapilume/contracts/agent-connector-contract';
import {
  AgentRuntimeCommitRejected,
  type AgentRuntime,
  type TurnDelivery,
} from '../../modules/agent-runtime/agent-runtime.js';
import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import type { UserControl } from '../../modules/user-control/user-control.js';
import type { AgentTypeId } from '../../modules/user-control/user-control-contract.js';
import { exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import type {
  AgentSessionStore,
  GatewayDataLifecyclePort,
} from '../../gateway/local-agent-gateway/gateway-ports.js';
import type { AgentConnectorBinding } from './agent-connector-binding.js';

function contextTurnId(parts: readonly string[]): string {
  const hash = createHash('sha256');
  for (const part of parts) {
    const bytes = Buffer.from(part, 'utf8');
    const length = Buffer.allocUnsafe(4);
    length.writeUInt32BE(bytes.byteLength);
    hash.update(length).update(bytes);
  }
  return `context-turn-${hash.digest('hex')}`;
}

/** Context remains owned by AgentRuntime/Context; this is protocol adaptation only. */
export class AgentConnectorContextExchange {
  constructor(
    private readonly dependencies: {
      readonly agentType: AgentTypeId;
      readonly userControl: UserControl;
      readonly dataLifecycle: GatewayDataLifecyclePort;
      readonly sourceEvidence: SourceEvidence;
      readonly sessions: AgentSessionStore;
      readonly agentRuntime: AgentRuntime;
      readonly binding: Pick<
        AgentConnectorBinding,
        'authenticateCurrentBinding' | 'ensureOpenSession'
      >;
      readonly notSynced: () => Error;
    },
  ) {}

  async deliver(
    request: AgentConnectorContextDeliveryRequest,
    presentedSecret: string | undefined,
    signal: AbortSignal,
  ): Promise<AgentConnectorContextDeliveryResponse> {
    const connection = this.connection(request, presentedSecret);
    const base = emptyResponse();
    if (connection.preference === 'disabled') return { ...base, outcome: 'AGENT_DISABLED' };
    const session = this.dependencies.binding.ensureOpenSession(
      connection.agentRegistrationId,
      request.connectorInstallationId,
      request.nativeSessionId,
    );
    const facts = this.contextEligibility(
      connection.agentRegistrationId,
      request.connectorInstallationId,
      request.nativeSessionId,
    );
    if (!facts.context.eligible) return { ...base, outcome: 'REJECTED' };
    const turnId = contextTurnId([
      connection.agentRegistrationId,
      request.connectorInstallationId,
      request.nativeSessionId,
      request.nativeTurnId,
    ]);
    try {
      const delivered = await this.dependencies.agentRuntime.beginTurnAndDeliverContext({
        turnId,
        userId: this.dependencies.userControl.getState().userId,
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId: request.connectorInstallationId,
        agentSessionGeneration: session.generation,
        nativeSessionId: request.nativeSessionId,
        nativeTurnId: request.nativeTurnId,
        contextPermissionGeneration: facts.context.generation,
        deletionGenerationObserved: facts.deletionGeneration,
        taskText: request.taskText,
        currentCwd: request.cwdHint,
        signal,
      }, () => this.commitDisposition({
        agentRegistrationId: connection.agentRegistrationId,
        connectorInstallationId: request.connectorInstallationId,
        nativeSessionId: request.nativeSessionId,
        sessionGeneration: session.generation,
        contextPermissionGeneration: facts.context.generation,
        deletionGenerationObserved: facts.deletionGeneration,
      }));
      if ('transient' in delivered) return { ...base, outcome: delivered.outcome };
      return this.responseOf(delivered);
    } catch (error) {
      if (error instanceof AgentRuntimeCommitRejected) return { ...base, outcome: error.outcome };
      throw error;
    }
  }

  async replay(
    request: AgentConnectorContextReplayRequest,
    presentedSecret: string | undefined,
  ): Promise<AgentConnectorContextDeliveryResponse> {
    const connection = this.connection(request, presentedSecret);
    const base = emptyResponse();
    if (connection.preference === 'disabled') return { ...base, outcome: 'AGENT_DISABLED' };
    const session = this.dependencies.sessions.findOpen(connection.agentRegistrationId);
    if (
      session === null ||
      session.connectorInstallationId !== request.connectorInstallationId ||
      !session.activeNativeSessionIds.includes(request.nativeSessionId)
    ) {
      return { ...base, outcome: 'STALE_AGENT_SESSION' };
    }
    const record = this.dependencies.agentRuntime.findLatestOpenRunForSession({
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: request.connectorInstallationId,
      nativeSessionId: request.nativeSessionId,
      agentSessionGeneration: session.generation,
    });
    if (record === null) return { ...base, outcome: 'REJECTED' };
    const facts = this.contextEligibility(
      connection.agentRegistrationId,
      request.connectorInstallationId,
      request.nativeSessionId,
    );
    if (!facts.context.eligible || facts.context.generation !== record.contextPermissionGeneration) {
      return { ...base, outcome: 'REJECTED' };
    }
    const frozen = await this.dependencies.agentRuntime.findRunForTurn(record.turnId);
    return frozen === null ? { ...base, outcome: 'REJECTED' } : this.responseOf(frozen);
  }

  private connection(
    request: Pick<
      AgentConnectorContextDeliveryRequest,
      'agentType' | 'surfaceId' | 'connectorInstallationId' | 'capabilityFingerprint'
    >,
    presentedSecret: string | undefined,
  ) {
    if (request.agentType !== this.dependencies.agentType) throw this.dependencies.notSynced();
    return this.dependencies.binding.authenticateCurrentBinding(request, presentedSecret);
  }

  private contextEligibility(
    agentRegistrationId: string,
    connectorInstallationId: string,
    nativeSessionId: string,
  ) {
    const userId = this.dependencies.userControl.getState().userId;
    const sourceId = this.dependencies.sourceEvidence.connectorCapture.findConversationSourceId({
      userId, agentRegistrationId, connectorInstallationId, nativeSessionId,
    });
    return {
      context: this.dependencies.dataLifecycle.checkEligibility({
        useKind: 'CONTEXT_DELIVERY',
        userId,
        scope: exactDataUseScope({
          agent: agentRegistrationId,
          ...(sourceId === null ? {} : { source: sourceId }),
        }),
      }),
      deletionGeneration: sourceId === null
        ? 0
        : (this.dependencies.dataLifecycle.deletionBarrierFor('source', sourceId)?.generation ?? 0),
    };
  }

  private commitDisposition(expected: {
    readonly agentRegistrationId: string;
    readonly connectorInstallationId: string;
    readonly nativeSessionId: string;
    readonly sessionGeneration: number;
    readonly contextPermissionGeneration: number;
    readonly deletionGenerationObserved: number;
  }): 'ALLOWED' | 'REJECTED' | 'STALE_AGENT_SESSION' {
    const connection = this.dependencies.userControl.getPrimaryAgentConnection(this.dependencies.agentType);
    const session = this.dependencies.sessions.findOpen(expected.agentRegistrationId);
    if (
      connection?.agentRegistrationId !== expected.agentRegistrationId ||
      connection.preference !== 'enabled' ||
      session === null ||
      session.connectorInstallationId !== expected.connectorInstallationId ||
      session.generation !== expected.sessionGeneration ||
      !session.activeNativeSessionIds.includes(expected.nativeSessionId)
    ) {
      return 'STALE_AGENT_SESSION';
    }
    const facts = this.contextEligibility(
      expected.agentRegistrationId,
      expected.connectorInstallationId,
      expected.nativeSessionId,
    );
    return facts.context.eligible &&
      facts.context.generation === expected.contextPermissionGeneration &&
      facts.deletionGeneration === expected.deletionGenerationObserved
      ? 'ALLOWED'
      : 'REJECTED';
  }

  private responseOf(delivered: TurnDelivery): AgentConnectorContextDeliveryResponse {
    return {
      contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
      outcome: delivered.delivery.outcome,
      contextText: delivered.content,
      contextPackIdentity: delivered.delivery.contextPackIdentity,
      runId: delivered.record.runId,
      explanationSummary: this.dependencies.agentRuntime.explanationSummary(
        delivered.record,
        delivered.delivery,
      ),
    };
  }
}

function emptyResponse() {
  return {
    contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
    contextText: null,
    contextPackIdentity: null,
    runId: null,
    explanationSummary: null,
  } as const;
}
