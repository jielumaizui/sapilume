import {
  AGENT_CONNECTOR_CONTRACT_VERSION,
  type AgentConnectorContextDeliveryRequest,
  type AgentConnectorContextDeliveryResponse,
  type AgentConnectorContextReplayRequest,
  type AgentConnectorRunContextRequest,
  type AgentConnectorRunContextResponse,
} from '@sapilume/contracts/agent-connector-contract';
import type { AgentSessionStore, GatewayDataLifecyclePort } from '../../gateway/local-agent-gateway/gateway-ports.js';
import {
  type AgentRuntime,
  AgentRuntimeContextBaseMismatch,
  AgentRuntimeContextRefreshLimitReached,
  AgentRuntimeContextRequestConflict,
  AgentRuntimeContextRequestInFlight,
  AgentRuntimeCommitRejected,
  AgentRuntimeInitialContextIneligible,
  AgentRuntimeRunDeleted,
  AgentRuntimeRunUnknown,
  type TurnDelivery,
} from '../../modules/agent-runtime/agent-runtime.js';
import { exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import type { UserControl } from '../../modules/user-control/user-control.js';
import type { AgentTypeId } from '../../modules/user-control/user-control-contract.js';
import type { AgentConnectorBinding } from './agent-connector-binding.js';

export type NativeContextBindingVerifier = (
  native: { readonly nativeSessionId: string; readonly nativeTurnId: string },
  parent: { readonly nativeSessionId: string; readonly nativeTurnId: string },
  signal: AbortSignal,
) => Promise<boolean>;

/** Context remains owned by AgentRuntime/Context; this is protocol adaptation only. */
export class AgentConnectorContextExchange {
  constructor(
    private readonly dependencies: {
      readonly agentType: AgentTypeId;
      readonly contextRefreshSurface: 'NONE' | 'EXPLICIT_MCP_TOOL';
      readonly requireNativeContextBinding?: boolean;
      readonly verifyDelegatedContextBinding?: NativeContextBindingVerifier | undefined;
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
    const facts = this.contextEligibility(connection.agentRegistrationId, request.connectorInstallationId, request.nativeSessionId, request.nativeTurnId);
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
          conversationCaptureGeneration: facts.conversationCaptureGeneration,
          taskText: request.taskText,
          currentCwd: request.cwdHint,
          signal,
        },
        () =>
          this.commitDisposition({
            agentRegistrationId: connection.agentRegistrationId,
            connectorInstallationId: request.connectorInstallationId,
            nativeSessionId: request.nativeSessionId,
            nativeTurnId: request.nativeTurnId,
            sessionGeneration: session.generation,
            contextPermissionGeneration: facts.context.generation,
            deletionGenerationObserved: facts.deletionGeneration,
            conversationCaptureGeneration: facts.conversationCaptureGeneration,
          }),
      );
      return this.responseOf(delivered);
    } catch (error) {
      if (error instanceof AgentRuntimeCommitRejected) {
        return { ...base, outcome: error.outcome === 'POLICY_CHANGED' ? 'REJECTED' : error.outcome, runId: error.runId, exposureId: error.exposureId };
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
    const authorization = this.dependencies.agentRuntime.exposureAuthorization(request.exposureId);
    if (authorization === null) return { ...base, outcome: 'REJECTED' };
    const facts = this.contextEligibility(connection.agentRegistrationId, request.connectorInstallationId, request.nativeSessionId, request.nativeTurnId);
    if (
      !facts.context.eligible ||
      facts.context.generation !== authorization.contextPermissionGeneration ||
      facts.deletionGeneration !== authorization.deletionGenerationObserved ||
      facts.conversationCaptureGeneration !== authorization.conversationCaptureGeneration ||
      session.generation !== authorization.agentSessionGeneration
    ) {
      return { ...base, outcome: 'REJECTED' };
    }
    const frozen = this.dependencies.agentRuntime.readExposure(record, exposure);
    return frozen === null ? { ...base, outcome: 'REJECTED' } : this.responseOf(frozen);
  }

  async requestRunContext(
    request: AgentConnectorRunContextRequest,
    presentedSecret: string | undefined,
    signal: AbortSignal,
  ): Promise<AgentConnectorRunContextResponse> {
    const connection = this.connection(request, presentedSecret);
    const base = emptyRunContextResponse();
    if (connection.preference === 'disabled') return { ...base, outcome: 'AGENT_DISABLED', detailCode: 'AGENT_DISABLED' };
    if (this.dependencies.contextRefreshSurface !== 'EXPLICIT_MCP_TOOL') {
      return { ...base, outcome: 'REJECTED', detailCode: 'CONTEXT_REFRESH_UNSUPPORTED' };
    }
    const record = this.dependencies.agentRuntime.findRun(request.runId);
    if (
      record === null ||
      record.agentRegistrationId !== connection.agentRegistrationId ||
      record.connectorInstallationId !== request.connectorInstallationId
    ) {
      return { ...base, outcome: 'REJECTED', detailCode: 'RUN_NOT_FOUND' };
    }
    const native = request.nativeBinding;
    const delegated = native !== undefined && (native.nativeSessionId !== record.nativeSessionId || native.nativeTurnId !== record.nativeTurnId);
    if (
      (this.dependencies.requireNativeContextBinding && native === undefined) ||
      (delegated && this.dependencies.verifyDelegatedContextBinding === undefined)
    ) {
      return { ...base, outcome: 'REJECTED', detailCode: 'NATIVE_CONTEXT_BINDING_MISMATCH' };
    }
    const session = this.dependencies.sessions.findOpen(connection.agentRegistrationId);
    if (
      session === null ||
      session.connectorInstallationId !== request.connectorInstallationId ||
      session.generation !== record.agentSessionGeneration ||
      !session.activeNativeSessionIds.includes(record.nativeSessionId)
    ) {
      return { ...base, outcome: 'STALE_AGENT_SESSION', detailCode: 'STALE_AGENT_SESSION' };
    }
    const facts = this.contextEligibility(connection.agentRegistrationId, request.connectorInstallationId, record.nativeSessionId, record.nativeTurnId);
    if (!facts.context.eligible) return { ...base, outcome: 'REJECTED', detailCode: 'CONTEXT_DELIVERY_DENIED' };
    if (
      delegated &&
      (record.state !== 'OPEN' || record.observability !== 'OBSERVABLE' || !(await this.dependencies.verifyDelegatedContextBinding!(native!, record, signal)))
    ) {
      return { ...base, outcome: 'REJECTED', detailCode: 'NATIVE_CONTEXT_BINDING_MISMATCH' };
    }
    try {
      const delivered = await this.dependencies.agentRuntime.requestExplicitContext(
        {
          runId: request.runId,
          baseExposureId: request.baseExposureId,
          nativeCallerKey: delegated ? JSON.stringify([native!.nativeSessionId, native!.nativeTurnId]) : undefined,
          requestId: request.requestId,
          queryText: request.queryText,
          userId: this.dependencies.userControl.getState().userId,
          agentRegistrationId: connection.agentRegistrationId,
          connectorInstallationId: request.connectorInstallationId,
          agentSessionGeneration: session.generation,
          nativeSessionId: record.nativeSessionId,
          nativeTurnId: record.nativeTurnId,
          contextPermissionGeneration: facts.context.generation,
          deletionGenerationObserved: facts.deletionGeneration,
          conversationCaptureGeneration: facts.conversationCaptureGeneration,
          currentCwd: null,
          signal,
        },
        () =>
          this.commitDisposition({
            agentRegistrationId: connection.agentRegistrationId,
            connectorInstallationId: request.connectorInstallationId,
            nativeSessionId: record.nativeSessionId,
            nativeTurnId: record.nativeTurnId,
            sessionGeneration: session.generation,
            contextPermissionGeneration: facts.context.generation,
            deletionGenerationObserved: facts.deletionGeneration,
            conversationCaptureGeneration: facts.conversationCaptureGeneration,
          }),
      );
      return this.runContextResponseOf(delivered);
    } catch (error) {
      if (error instanceof AgentRuntimeCommitRejected) {
        return {
          ...base,
          outcome: error.outcome === 'POLICY_CHANGED' ? 'REJECTED' : error.outcome,
          runId: error.runId,
          exposureId: error.exposureId,
          detailCode: error.outcome,
        };
      }
      if (error instanceof AgentRuntimeRunDeleted) return { ...base, outcome: 'DISCARDED_DELETED_GENERATION', detailCode: 'RUN_DELETED' };
      if (
        error instanceof AgentRuntimeRunUnknown ||
        error instanceof AgentRuntimeContextBaseMismatch ||
        error instanceof AgentRuntimeContextRefreshLimitReached ||
        error instanceof AgentRuntimeContextRequestConflict ||
        error instanceof AgentRuntimeContextRequestInFlight
      ) {
        return { ...base, outcome: 'REJECTED', detailCode: error.code };
      }
      throw error;
    }
  }

  private connection(
    request: Pick<AgentConnectorContextDeliveryRequest, 'agentType' | 'surfaceId' | 'connectorInstallationId' | 'capabilityFingerprint'>,
    presentedSecret: string | undefined,
  ) {
    if (request.agentType !== this.dependencies.agentType) throw this.dependencies.notSynced();
    return this.dependencies.binding.authenticateCurrentBinding(request, presentedSecret);
  }

  private contextEligibility(agentRegistrationId: string, connectorInstallationId: string, nativeSessionId: string, nativeTurnId: string) {
    const userId = this.dependencies.userControl.getState().userId;
    const captureScope = this.dependencies.sourceEvidence.connectorCapture.conversationScope({
      userId,
      agentRegistrationId,
      connectorInstallationId,
      nativeSessionId,
      nativeTurnId,
    });
    const { sourceId } = captureScope;
    const barrier = sourceId === null ? null : this.dependencies.dataLifecycle.deletionBarrierFor('source', sourceId);
    const context = this.dependencies.dataLifecycle.checkEligibility({
      useKind: 'CONTEXT_DELIVERY',
      userId,
      scope: exactDataUseScope({ agent: agentRegistrationId, ...(sourceId === null ? {} : { source: sourceId }) }),
    });
    return {
      context: { ...context, eligible: captureScope.available && barrier === null && context.eligible },
      deletionGeneration: barrier?.generation ?? 0,
      conversationCaptureGeneration: captureScope.conversationCaptureGeneration,
    };
  }

  private commitDisposition(expected: {
    readonly agentRegistrationId: string;
    readonly connectorInstallationId: string;
    readonly nativeSessionId: string;
    readonly nativeTurnId: string;
    readonly conversationCaptureGeneration: number;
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
    const facts = this.contextEligibility(expected.agentRegistrationId, expected.connectorInstallationId, expected.nativeSessionId, expected.nativeTurnId);
    return facts.context.eligible &&
      facts.context.generation === expected.contextPermissionGeneration &&
      facts.conversationCaptureGeneration === expected.conversationCaptureGeneration &&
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
    const explanationSummary = this.dependencies.agentRuntime.explanationSummary(delivered.record, delivered.delivery);
    return {
      contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
      outcome: delivered.delivery.outcome,
      contextText: 'content' in delivered ? delivered.content : null,
      contextPackIdentity: delivered.delivery.contextPackIdentity,
      runId: delivered.record.runId,
      exposureId: delivered.delivery.exposureId,
      explanationSummary:
        explanationSummary === null
          ? null
          : {
              includedCount: explanationSummary.includedCount,
              excludedCount: explanationSummary.excludedCount,
              truncated: explanationSummary.truncated,
              reasonCodes: explanationSummary.reasonCodes,
            },
    };
  }

  private runContextResponseOf(
    delivered: TurnDelivery | { readonly record: TurnDelivery['record']; readonly delivery: TurnDelivery['delivery'] },
  ): AgentConnectorRunContextResponse {
    return { ...this.responseOf(delivered), detailCode: delivered.delivery.detailCode };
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

function emptyRunContextResponse() {
  return { ...emptyResponse(), detailCode: null } as const;
}
