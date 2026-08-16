import { createHash } from 'node:crypto';
import {
  CONNECTOR_CONTRACT_VERSION,
  type ConnectorAcceptance,
  type ConnectorEventEnvelope,
  type ExchangePreflightRequest,
  type ExchangePreflightResponse,
} from '@sapilume/contracts/connector-contract';
import type { SourceConnectorTurnRecord } from '../../modules/source-evidence/source-evidence-contract.js';
import {
  SourceEvidenceCaptureBackpressure,
  SourceEvidenceEventConflict,
} from '../../modules/source-evidence/source-evidence-values.js';
import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import type { UserControl } from '../../modules/user-control/user-control.js';
import { CODEX_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import { exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import type {
  AgentSessionStore,
  GatewayDataLifecyclePort,
} from '../../gateway/local-agent-gateway/gateway-ports.js';
import { LocalAgentGatewayNotSynced } from '../../gateway/local-agent-gateway/local-agent-gateway-contract.js';
import type { CodexV13Binding } from './codex-v13-binding.js';

function sha256Hex(value: string): string {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

/** Stateless v13 ingress; SourceEvidence owns every durable acceptance and receipt. */
export class CodexV13Ingress {
  constructor(
    private readonly dependencies: {
      readonly userControl: UserControl;
      readonly sessions: AgentSessionStore;
      readonly dataLifecycle: GatewayDataLifecyclePort;
      readonly sourceEvidence: SourceEvidence;
      readonly limits: {
        readonly inboxMaxPendingEvents: number;
        readonly inboxMaxPendingPayloadBytes: number;
      };
      readonly binding: Pick<CodexV13Binding, 'authenticateBinding' | 'ensureOpenSession'>;
    },
  ) {}

  async handleExchangePreflight(
    request: ExchangePreflightRequest,
    presentedSecret: string | undefined,
  ): Promise<ExchangePreflightResponse> {
    const connection = this.connection(request.codexInstallationId, presentedSecret);
    const base = {
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      captureEligible: false,
      contextEligible: false,
      captureGeneration: null,
      contextGeneration: null,
      deletionGeneration: 0,
      userAction: null,
    } as const;
    if (connection.preference === 'disabled') return { ...base, outcome: 'AGENT_DISABLED' };
    const contentEvent =
      request.eventKind === 'USER_PROMPT_SUBMITTED' ||
      request.eventKind === 'ASSISTANT_STOP_OBSERVED';
    if (contentEvent && request.nativeTurnId === null) {
      return { ...base, outcome: 'CODEX_NATIVE_TURN_ID_MISSING' };
    }
    const session = this.dependencies.sessions.findOpen(connection.agentRegistrationId);
    if (
      contentEvent &&
      (session === null ||
        session.connectorInstallationId !== request.codexInstallationId ||
        !session.activeNativeSessionIds.includes(request.nativeSessionId))
    ) {
      return { ...base, outcome: 'STALE_AGENT_SESSION' };
    }
    const facts = this.eligibility(
      connection.agentRegistrationId,
      request.codexInstallationId,
      request.nativeSessionId,
    );
    const replay = contentEvent
      ? this.dependencies.sourceEvidence.connectorCapture.findEvent({
          agentRegistrationId: connection.agentRegistrationId,
          connectorInstallationId: request.codexInstallationId,
          nativeSessionId: request.nativeSessionId,
          nativeTurnId: request.nativeTurnId!,
          eventKind: request.eventKind as 'USER_PROMPT_SUBMITTED' | 'ASSISTANT_STOP_OBSERVED',
        })
      : null;
    if (replay !== null) {
      return {
        ...base,
        outcome: 'ELIGIBLE',
        captureEligible: true,
        contextEligible: facts.context.eligible,
        captureGeneration: replay.permissionGeneration,
        contextGeneration: facts.context.eligible ? facts.context.generation : null,
        deletionGeneration: facts.deletionGeneration,
      };
    }
    let captureEligible = facts.capture.eligible;
    let captureGeneration = captureEligible ? facts.capture.generation : null;
    if (request.eventKind === 'ASSISTANT_STOP_OBSERVED') {
      const userEvent = this.userEvent(
        connection.agentRegistrationId,
        request.codexInstallationId,
        request.nativeSessionId,
        request.nativeTurnId!,
      );
      if (userEvent === null || facts.deletionGeneration > userEvent.deletionGenerationObserved) {
        return { ...base, deletionGeneration: facts.deletionGeneration, outcome: 'STALE_AGENT_SESSION' };
      }
      captureEligible = true;
      captureGeneration = userEvent.permissionGeneration;
    }
    return {
      ...base,
      outcome: captureEligible || facts.context.eligible ? 'ELIGIBLE' : 'DATA_USE_DENIED',
      captureEligible,
      contextEligible: facts.context.eligible,
      captureGeneration,
      contextGeneration: facts.context.eligible ? facts.context.generation : null,
      deletionGeneration: facts.deletionGeneration,
    };
  }

  async handleExchangeEvent(
    envelope: ConnectorEventEnvelope,
    presentedSecret: string | undefined,
  ): Promise<ConnectorAcceptance> {
    const connection = this.connection(envelope.codexInstallationId, presentedSecret);
    const denied = (
      outcome: ConnectorAcceptance['outcome'],
      inboxId: string | null = null,
      stopCycle: number | null = null,
    ): ConnectorAcceptance => ({
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      outcome,
      inboxId,
      stopCycle,
    });
    if (connection.preference === 'disabled') return denied('AGENT_DISABLED');
    let session = this.dependencies.sessions.findOpen(connection.agentRegistrationId);
    if (
      session === null ||
      session.connectorInstallationId !== envelope.codexInstallationId ||
      !session.activeNativeSessionIds.includes(envelope.nativeSessionId)
    ) {
      session = this.dependencies.binding.ensureOpenSession(
        connection.agentRegistrationId,
        envelope.codexInstallationId,
        envelope.nativeSessionId,
      );
    }
    const replay = this.dependencies.sourceEvidence.connectorCapture.findEvent({
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: envelope.codexInstallationId,
      nativeSessionId: envelope.nativeSessionId,
      nativeTurnId: envelope.nativeTurnId,
      eventKind: envelope.eventKind,
    });
    if (replay !== null) {
      return this.acceptEvent(
        envelope,
        connection.agentRegistrationId,
        replay.agentSessionGeneration,
        replay.permissionGeneration,
        replay.deletionGenerationObserved,
        replay.stopCycle,
        replay.stopHookActive,
      );
    }
    const facts = this.eligibility(
      connection.agentRegistrationId,
      envelope.codexInstallationId,
      envelope.nativeSessionId,
    );
    let permissionGeneration = facts.capture.generation;
    if (envelope.eventKind === 'USER_PROMPT_SUBMITTED') {
      if (!facts.capture.eligible) return denied('DATA_USE_DENIED');
    } else {
      const userEvent = this.userEvent(
        connection.agentRegistrationId,
        envelope.codexInstallationId,
        envelope.nativeSessionId,
        envelope.nativeTurnId,
      );
      if (userEvent === null) return denied('STALE_AGENT_SESSION');
      if (facts.deletionGeneration > userEvent.deletionGenerationObserved) {
        return denied('DISCARDED_DELETED_GENERATION');
      }
      permissionGeneration = userEvent.permissionGeneration;
    }
    return this.acceptEvent(
      envelope,
      connection.agentRegistrationId,
      session.generation,
      permissionGeneration,
      facts.deletionGeneration,
      envelope.eventKind === 'ASSISTANT_STOP_OBSERVED' ? 1 : null,
      envelope.stopHookActive,
    );
  }

  private acceptEvent(
    envelope: ConnectorEventEnvelope,
    agentRegistrationId: string,
    agentSessionGeneration: number,
    permissionGeneration: number,
    deletionGenerationObserved: number,
    stopCycle: number | null,
    stopHookActive: boolean | null,
  ): ConnectorAcceptance {
    const result = (
      outcome: ConnectorAcceptance['outcome'],
      inboxId: string | null = null,
      acceptedStopCycle: number | null = null,
    ): ConnectorAcceptance => ({
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      outcome,
      inboxId,
      stopCycle: acceptedStopCycle,
    });
    try {
      const accepted = this.dependencies.sourceEvidence.connectorCapture.accept({
        agentRegistrationId,
        connectorInstallationId: envelope.codexInstallationId,
        nativeSessionId: envelope.nativeSessionId,
        nativeTurnId: envelope.nativeTurnId,
        eventKind: envelope.eventKind,
        origin: 'LIVE',
        bridgeRequestId: envelope.bridgeRequestId,
        agentSessionGeneration,
        permissionGeneration,
        deletionGenerationObserved,
        stopCycle,
        stopHookActive,
        payloadSha256: sha256Hex(envelope.payload),
        payload: envelope.payload,
        cwdHint: envelope.cwdHint,
        occurredAtMs: envelope.occurredAtMs,
        capturedAtMs: envelope.capturedAtMs,
      }, {
        maxPendingEvents: this.dependencies.limits.inboxMaxPendingEvents,
        maxPendingPayloadBytes: this.dependencies.limits.inboxMaxPendingPayloadBytes,
      });
      return result(accepted.outcome, accepted.inboxId, accepted.stopCycle);
    } catch (error) {
      if (error instanceof SourceEvidenceEventConflict) return result('SOURCE_EVENT_CONFLICT');
      if (error instanceof SourceEvidenceCaptureBackpressure) return result('CAPTURE_BACKPRESSURE');
      throw error;
    }
  }

  private connection(
    connectorInstallationId: string,
    presentedSecret: string | undefined,
  ) {
    const connection = this.dependencies.userControl.getPrimaryAgentConnection(CODEX_AGENT_TYPE);
    if (connection === null) throw new LocalAgentGatewayNotSynced();
    this.dependencies.binding.authenticateBinding(
      connection.agentRegistrationId,
      connectorInstallationId,
      presentedSecret,
    );
    return connection;
  }

  private eligibility(
    agentRegistrationId: string,
    connectorInstallationId: string,
    nativeSessionId: string,
  ) {
    const userId = this.dependencies.userControl.getState().userId;
    const sourceId = this.dependencies.sourceEvidence.connectorCapture.findConversationSourceId({
      userId,
      agentRegistrationId,
      connectorInstallationId,
      nativeSessionId,
    });
    const scope = exactDataUseScope({
      agent: agentRegistrationId,
      ...(sourceId === null ? {} : { source: sourceId }),
    });
    return {
      capture: this.dependencies.dataLifecycle.checkEligibility({
        useKind: 'NEW_CONVERSATION_CAPTURE',
        userId,
        scope,
      }),
      context: this.dependencies.dataLifecycle.checkEligibility({
        useKind: 'CONTEXT_DELIVERY',
        userId,
        scope,
      }),
      deletionGeneration:
        sourceId === null
          ? 0
          : (this.dependencies.dataLifecycle.deletionBarrierFor('source', sourceId)?.generation ?? 0),
    };
  }

  private userEvent(
    agentRegistrationId: string,
    connectorInstallationId: string,
    nativeSessionId: string,
    nativeTurnId: string,
  ): SourceConnectorTurnRecord | null {
    return this.dependencies.sourceEvidence.connectorCapture.findEvent({
      agentRegistrationId,
      connectorInstallationId,
      nativeSessionId,
      nativeTurnId,
      eventKind: 'USER_PROMPT_SUBMITTED',
    });
  }
}
