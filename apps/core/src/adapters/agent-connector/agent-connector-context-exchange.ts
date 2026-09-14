import {
  AGENT_CONNECTOR_CONTRACT_VERSION,
  type AgentConnectorContextDeliveryRequest,
  type AgentConnectorContextDeliveryResponse,
  type AgentConnectorContextReplayRequest,
} from '@sapilume/contracts/agent-connector-contract';
import type { AgentSessionStore, GatewayDataLifecyclePort } from '../../gateway/local-agent-gateway/gateway-ports.js';
import {
  type AgentRuntime,
  AgentRuntimeCommitRejected,
  AgentRuntimeInitialContextIneligible,
  AgentRuntimeRunDeleted,
  type TurnDelivery,
} from '../../modules/agent-runtime/agent-runtime.js';
import { exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import type { UserControl } from '../../modules/user-control/user-control.js';
import type { AgentTypeId } from '../../modules/user-control/user-control-contract.js';
import type { AgentConnectorBinding } from './agent-connector-binding.js';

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
      readonly binding: Pick<AgentConnectorBinding, 'authenticateCurrentBinding' | 'ensureOpenSession'>;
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
    const session = this.dependencies.binding.ensureOpenSession(connection.agentRegistrationId, request.connectorInstallationId, request.nativeSessionId);
    const facts = this.contextEligibility(connection.agentRegistrationId, request.connectorInstallationId, request.nativeSessionId);
    if (!facts.context.eligible) return { ...base, outcome: 'REJECTED' };
    const turnId = this.dependencies.agentRuntime.nativeTurnCoordinationId({
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: request.connectorInstallationId,
      nativeSessionId: request.nativeSessionId,
      nativeTurnId: request.nativeTurnId,
    });
    try {
      const delivered = await this.dependencies.agentRuntime.requestContextForRun(
        {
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
        },
        () =>
          this.commitDisposition({
            agentRegistrationId: connection.agentRegistrationId,
            connectorInstallationId: request.connectorInstallationId,
            nativeSessionId: request.nativeSessionId,
            sessionGeneration: session.generation,
            contextPermissionGeneration: facts.context.generation,
            deletionGenerationObserved: facts.deletionGeneration,
          }),
      );
      return this.responseOf(delivered);
    } catch (error) {
      if (error instanceof AgentRuntimeCommitRejected) {
        return { ...base, outcome: error.outcome, runId: error.runId, exposureId: error.exposureId };
      }
      if (error instanceof AgentRuntimeInitialContextIneligible) return { ...base, outcome: 'REJECTED' };
      if (error instanceof AgentRuntimeRunDeleted) return { ...base, outcome: 'DISCARDED_DELETED_GENERATION' };
      throw error;
    }
  }

  async replay(request: AgentConnectorContextReplayRequest, presentedSecret: string | undefined): Promise<AgentConnectorContextDeliveryResponse> {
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
    const record = this.dependencies.agentRuntime.findRun(request.runId);
    if (
      record === null ||
      record.agentRegistrationId !== connection.agentRegistrationId ||
      record.connectorInstallationId !== request.connectorInstallationId ||
      record.agentSessionGeneration !== session.generation ||
      record.nativeSessionId !== request.nativeSessionId ||
      record.nativeTurnId !== request.nativeTurnId ||
      record.state !== 'OPEN' ||
      record.observability !== 'OBSERVABLE'
    )
      return { ...base, outcome: 'REJECTED' };
    const exposure = this.dependencies.agentRuntime.findExposure(request.exposureId);
    if (exposure === null || exposure.runId !== record.runId) return { ...base, outcome: 'REJECTED' };
    const facts = this.contextEligibility(connection.agentRegistrationId, request.connectorInstallationId, request.nativeSessionId);
    if (!facts.context.eligible || facts.context.generation !== record.contextPermissionGeneration) {
      return { ...base, outcome: 'REJECTED' };
    }
    const frozen = await this.dependencies.agentRuntime.findRunForTurn(record.turnId);
    return frozen === null || frozen.delivery.exposureId !== exposure.exposureId ? { ...base, outcome: 'REJECTED' } : this.responseOf(frozen);
  }

  private connection(
    request: Pick<AgentConnectorContextDeliveryRequest, 'agentType' | 'surfaceId' | 'connectorInstallationId' | 'capabilityFingerprint'>,
    presentedSecret: string | undefined,
  ) {
    if (request.agentType !== this.dependencies.agentType) throw this.dependencies.notSynced();
    return this.dependencies.binding.authenticateCurrentBinding(request, presentedSecret);
  }

  private contextEligibility(agentRegistrationId: string, connectorInstallationId: string, nativeSessionId: string) {
    const userId = this.dependencies.userControl.getState().userId;
    const sourceId = this.dependencies.sourceEvidence.connectorCapture.findConversationSourceId({
      userId,
      agentRegistrationId,
      connectorInstallationId,
      nativeSessionId,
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
      deletionGeneration: sourceId === null ? 0 : (this.dependencies.dataLifecycle.deletionBarrierFor('source', sourceId)?.generation ?? 0),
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
    const facts = this.contextEligibility(expected.agentRegistrationId, expected.connectorInstallationId, expected.nativeSessionId);
    return facts.context.eligible &&
      facts.context.generation === expected.contextPermissionGeneration &&
      facts.deletionGeneration === expected.deletionGenerationObserved
      ? 'ALLOWED'
      : 'REJECTED';
  }

  private responseOf(
    delivered: TurnDelivery | { readonly record: TurnDelivery['record']; readonly delivery: TurnDelivery['delivery'] },
  ): AgentConnectorContextDeliveryResponse {
    if (delivered.delivery.contextPackIdentity === null) {
      return {
        ...emptyResponse(),
        outcome: delivered.delivery.outcome,
        runId: delivered.record.runId,
        exposureId: delivered.delivery.exposureId,
      };
    }
    return {
      contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
      outcome: delivered.delivery.outcome,
      contextText: 'content' in delivered ? delivered.content : null,
      contextPackIdentity: delivered.delivery.contextPackIdentity,
      runId: delivered.record.runId,
      exposureId: delivered.delivery.exposureId,
      explanationSummary: this.dependencies.agentRuntime.explanationSummary(delivered.record, delivered.delivery),
    };
  }
}

function emptyResponse() {
  return {
    contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
    contextText: null,
    contextPackIdentity: null,
    runId: null,
    exposureId: null,
    explanationSummary: null,
  } as const;
}
