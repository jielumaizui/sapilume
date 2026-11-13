import { createHash } from 'node:crypto';
import {
  AGENT_CONNECTOR_CONTRACT_VERSION,
  type AgentConnectorAcceptance,
  type AgentConnectorContextHandoffRequest,
  type AgentConnectorContextHandoffResponse,
  type AgentConnectorEventEnvelope,
  type AgentConnectorPreflightRequest,
  type AgentConnectorPreflightResponse,
  type AgentConnectorRunBoundaryRequest,
  type AgentConnectorRunBoundaryResponse,
} from '@sapilume/contracts/agent-connector-contract';
import type { AgentSessionStore, GatewayDataLifecyclePort } from '../../gateway/local-agent-gateway/gateway-ports.js';
import { LocalAgentGatewayNotSynced } from '../../gateway/local-agent-gateway/local-agent-gateway-contract.js';
import type { AgentRuntime } from '../../modules/agent-runtime/agent-runtime.js';
import { AgentRuntimeRunDeleted } from '../../modules/agent-runtime/agent-runtime.js';
import { exactDataUseScope } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import type { SourceEvidence } from '../../modules/source-evidence/source-evidence.js';
import type { SourceConnectorTurnRecord } from '../../modules/source-evidence/source-evidence-contract.js';
import {
  SourceEvidenceCaptureBackpressure,
  SourceEvidenceEventConflict,
  SourceEvidenceTurnDeleted,
} from '../../modules/source-evidence/source-evidence-values.js';
import type { UserControl } from '../../modules/user-control/user-control.js';
import type { AgentTypeId } from '../../modules/user-control/user-control-contract.js';
import { canonicalizeCwdIdentity } from '../../platform/cwd-identity.js';
import { NeedsAttention } from '../../support/needs-attention.js';
import type { SqliteDatabase } from '../sqlite/database.js';
import type { AgentConnectorBinding } from './agent-connector-binding.js';

function sha256Hex(value: string): string {
  return `sha256:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

/** Stateless acceptance adapter; SourceEvidence remains the durable writer. */
export class AgentConnectorIngress {
  constructor(
    private readonly dependencies: {
      readonly agentType: AgentTypeId;
      readonly userControl: UserControl;
      readonly sessions: AgentSessionStore;
      readonly dataLifecycle: GatewayDataLifecyclePort;
      readonly sourceEvidence: SourceEvidence;
      readonly agentRuntime: AgentRuntime;
      readonly database: SqliteDatabase;
      readonly limits: {
        readonly inboxMaxPendingEvents: number;
        readonly inboxMaxPendingPayloadBytes: number;
      };
      readonly binding: Pick<AgentConnectorBinding, 'assertIdentity' | 'authenticateCurrentBinding' | 'ensureOpenSession'>;
    },
  ) {}

  async preflight(request: AgentConnectorPreflightRequest, presentedSecret: string | undefined): Promise<AgentConnectorPreflightResponse> {
    const connection = this.connection(request, presentedSecret);
    const base = {
      contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
      captureEligible: false,
      contextEligible: false,
      captureGeneration: null,
      contextGeneration: null,
      deletionGeneration: 0,
      userAction: null,
    } as const;
    if (connection.preference === 'disabled') return { ...base, outcome: 'AGENT_DISABLED' };
    const contentEvent = request.eventKind === 'USER_PROMPT_SUBMITTED' || request.eventKind === 'ASSISTANT_STOP_OBSERVED';
    const session = this.dependencies.sessions.findOpen(connection.agentRegistrationId);
    if (
      contentEvent &&
      (session === null ||
        session.connectorInstallationId !== request.connectorInstallationId ||
        !session.activeNativeSessionIds.includes(request.nativeSessionId))
    ) {
      return { ...base, outcome: 'STALE_AGENT_SESSION' };
    }
    // A UserPromptSubmit Hook may need its just-written transcript to obtain
    // the native turn UUID after this content-free decision. Assistant events
    // never have that exception: they must already name the user turn whose
    // capture generation they inherit.
    if (request.eventKind === 'ASSISTANT_STOP_OBSERVED' && request.nativeTurnId === null) {
      return { ...base, outcome: 'STALE_AGENT_SESSION' };
    }
    const facts = this.eligibility(connection.agentRegistrationId, request.connectorInstallationId, request.nativeSessionId, request.nativeTurnId);
    // Accepted work may drain after permission revocation, but Delete retires its
    // original read scope. Check that owner before authorizing a replay read.
    if (!facts.available) return { ...base, deletionGeneration: facts.deletionGeneration, outcome: 'STALE_AGENT_SESSION' };
    const replay =
      contentEvent && request.nativeTurnId !== null
        ? this.dependencies.sourceEvidence.connectorCapture.findEvent({
            agentRegistrationId: connection.agentRegistrationId,
            connectorInstallationId: request.connectorInstallationId,
            nativeSessionId: request.nativeSessionId,
            nativeTurnId: request.nativeTurnId!,
            eventKind: request.eventKind,
          })
        : null;
    if (replay !== null && replay.origin === 'LIVE') {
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
      const userEvent = this.userEvent(connection.agentRegistrationId, request.connectorInstallationId, request.nativeSessionId, request.nativeTurnId!);
      if (userEvent === null || !facts.available || facts.deletionGeneration > userEvent.deletionGenerationObserved) {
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

  async accept(envelope: AgentConnectorEventEnvelope, presentedSecret: string | undefined): Promise<AgentConnectorAcceptance> {
    const connection = this.connection(envelope, presentedSecret);
    const response = (
      outcome: AgentConnectorAcceptance['outcome'],
      inboxId: string | null = null,
      stopCycle: number | null = null,
    ): AgentConnectorAcceptance => ({
      contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
      outcome,
      inboxId,
      stopCycle,
    });
    if (connection.preference === 'disabled') return response('AGENT_DISABLED');
    // A native adapter's explicit discontinuity is operational evidence, not
    // content and not a replacement event owner. It becomes one Agent-scoped
    // support issue while SourceEvidence still owns the accepted event below.
    if (envelope.gap !== null) {
      new NeedsAttention(this.dependencies.database).open('CONNECTOR_GAP', this.dependencies.agentType, `IN_BAND_GAP:${envelope.gap.code}`);
    }
    let session = this.dependencies.sessions.findOpen(connection.agentRegistrationId);
    if (
      session === null ||
      session.connectorInstallationId !== envelope.connectorInstallationId ||
      !session.activeNativeSessionIds.includes(envelope.nativeSessionId)
    ) {
      session = this.dependencies.binding.ensureOpenSession(connection.agentRegistrationId, envelope.connectorInstallationId, envelope.nativeSessionId);
    }
    const replay = this.dependencies.sourceEvidence.connectorCapture.findEvent({
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: envelope.connectorInstallationId,
      nativeSessionId: envelope.nativeSessionId,
      nativeTurnId: envelope.nativeTurnId,
      eventKind: envelope.eventKind,
      nativeEvent: envelope.nativeEvent,
    });
    if (replay !== null && replay.origin === 'LIVE') {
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
    const facts = this.eligibility(connection.agentRegistrationId, envelope.connectorInstallationId, envelope.nativeSessionId, envelope.nativeTurnId);
    if (!facts.available) return response('DISCARDED_DELETED_GENERATION');
    let permissionGeneration = facts.capture.generation;
    if (envelope.eventKind === 'USER_PROMPT_SUBMITTED') {
      if (facts.capture.eligible || facts.context.eligible) {
        try {
          this.dependencies.agentRuntime.ensureNativeRun({
            turnId: this.dependencies.agentRuntime.nativeTurnCoordinationId({
              agentRegistrationId: connection.agentRegistrationId,
              connectorInstallationId: envelope.connectorInstallationId,
              nativeSessionId: envelope.nativeSessionId,
              nativeTurnId: envelope.nativeTurnId,
            }),
            agentRegistrationId: connection.agentRegistrationId,
            connectorInstallationId: envelope.connectorInstallationId,
            agentSessionGeneration: session.generation,
            nativeSessionId: envelope.nativeSessionId,
            nativeTurnId: envelope.nativeTurnId,
          });
        } catch (error) {
          if (error instanceof AgentRuntimeRunDeleted) return response('DISCARDED_DELETED_GENERATION');
          throw error;
        }
      }
      if (!facts.capture.eligible) return response('DATA_USE_DENIED');
    } else {
      const userEvent = this.userEvent(connection.agentRegistrationId, envelope.connectorInstallationId, envelope.nativeSessionId, envelope.nativeTurnId);
      if (userEvent === null) return response('STALE_AGENT_SESSION');
      if (facts.deletionGeneration > userEvent.deletionGenerationObserved) {
        return response('DISCARDED_DELETED_GENERATION');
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
      envelope.finality === null ? null : envelope.finality === 'CONTINUATION_REQUESTED',
    );
  }

  observeRunBoundary(request: AgentConnectorRunBoundaryRequest, presentedSecret: string | undefined): AgentConnectorRunBoundaryResponse {
    const connection = this.connection(request, presentedSecret);
    const base = { contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION, runId: null, state: null } as const;
    if (connection.preference === 'disabled') return { ...base, outcome: 'AGENT_DISABLED' };
    const session = this.activeSession(connection.agentRegistrationId, request.connectorInstallationId, request.nativeSessionId);
    if (session === null) return { ...base, outcome: 'STALE_AGENT_SESSION' };
    if (request.boundary === 'START') {
      const facts = this.eligibility(connection.agentRegistrationId, request.connectorInstallationId, request.nativeSessionId, request.nativeTurnId);
      if (!facts.available) return { ...base, outcome: 'RUN_NOT_FOUND' };
      if (!facts.capture.eligible && !facts.context.eligible) return { ...base, outcome: 'DATA_USE_DENIED' };
      let ensured: ReturnType<AgentRuntime['ensureNativeRun']>;
      try {
        ensured = this.dependencies.agentRuntime.ensureNativeRun({
          turnId: this.dependencies.agentRuntime.nativeTurnCoordinationId({
            agentRegistrationId: connection.agentRegistrationId,
            connectorInstallationId: request.connectorInstallationId,
            nativeSessionId: request.nativeSessionId,
            nativeTurnId: request.nativeTurnId,
          }),
          agentRegistrationId: connection.agentRegistrationId,
          connectorInstallationId: request.connectorInstallationId,
          agentSessionGeneration: session.generation,
          nativeSessionId: request.nativeSessionId,
          nativeTurnId: request.nativeTurnId,
        });
      } catch (error) {
        if (error instanceof AgentRuntimeRunDeleted) return { ...base, outcome: 'RUN_NOT_FOUND' };
        throw error;
      }
      return {
        ...base,
        outcome: ensured.changed ? 'RECORDED' : 'NO_CHANGE_IDEMPOTENT',
        runId: ensured.record.runId,
        state: ensured.record.state,
      };
    }
    const observed = this.dependencies.agentRuntime.observeRunBoundary({
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: request.connectorInstallationId,
      agentSessionGeneration: session.generation,
      nativeSessionId: request.nativeSessionId,
      nativeTurnId: request.nativeTurnId,
      eventId: request.eventId,
      boundary: request.boundary,
      observedAtMs: request.observedAtMs,
    });
    return observed === null
      ? { ...base, outcome: 'RUN_NOT_FOUND' }
      : {
          ...base,
          outcome: observed.changed ? 'RECORDED' : 'NO_CHANGE_IDEMPOTENT',
          runId: observed.record.runId,
          state: observed.record.state,
        };
  }

  reportContextHandoff(request: AgentConnectorContextHandoffRequest, presentedSecret: string | undefined): AgentConnectorContextHandoffResponse {
    const connection = this.connection(request, presentedSecret);
    if (connection.preference === 'disabled') {
      return { contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION, outcome: 'AGENT_DISABLED', handoff: null };
    }
    if (this.activeSession(connection.agentRegistrationId, request.connectorInstallationId, request.nativeSessionId) === null) {
      return { contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION, outcome: 'STALE_AGENT_SESSION', handoff: null };
    }
    const result = this.dependencies.agentRuntime.reportContextHandoff({
      agentRegistrationId: connection.agentRegistrationId,
      connectorInstallationId: request.connectorInstallationId,
      nativeSessionId: request.nativeSessionId,
      nativeTurnId: request.nativeTurnId,
      runId: request.runId,
      exposureId: request.exposureId,
      reportId: request.reportId,
      handoff: request.handoff,
      observedAtMs: request.observedAtMs,
    });
    return { contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION, ...result };
  }

  private acceptEvent(
    envelope: AgentConnectorEventEnvelope,
    agentRegistrationId: string,
    agentSessionGeneration: number,
    permissionGeneration: number,
    deletionGenerationObserved: number,
    stopCycle: number | null,
    stopHookActive: boolean | null,
  ): AgentConnectorAcceptance {
    try {
      const accepted = this.dependencies.sourceEvidence.connectorCapture.accept(
        {
          userId: this.dependencies.userControl.getState().userId,
          agentRegistrationId,
          connectorInstallationId: envelope.connectorInstallationId,
          nativeSessionId: envelope.nativeSessionId,
          nativeTurnId: envelope.nativeTurnId,
          eventKind: envelope.eventKind,
          nativeEvent: envelope.nativeEvent,
          origin: 'LIVE',
          bridgeRequestId: envelope.bridgeRequestId,
          nativeCursor: envelope.cursor,
          continuityGap: envelope.gap,
          agentSessionGeneration,
          permissionGeneration,
          deletionGenerationObserved,
          stopCycle,
          stopHookActive,
          payloadSha256: sha256Hex(envelope.payload),
          payload: envelope.payload,
          cwdHint: envelope.cwdHint === null ? null : canonicalizeCwdIdentity(envelope.cwdHint),
          occurredAtMs: envelope.occurredAtMs,
          capturedAtMs: envelope.capturedAtMs,
        },
        {
          maxPendingEvents: this.dependencies.limits.inboxMaxPendingEvents,
          maxPendingPayloadBytes: this.dependencies.limits.inboxMaxPendingPayloadBytes,
        },
      );
      return {
        contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
        outcome: accepted.outcome,
        inboxId: accepted.inboxId,
        stopCycle: accepted.stopCycle,
      };
    } catch (error) {
      if (error instanceof SourceEvidenceTurnDeleted) {
        return { contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION, outcome: 'DISCARDED_DELETED_GENERATION', inboxId: null, stopCycle: null };
      }
      if (error instanceof SourceEvidenceEventConflict) {
        return {
          contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
          outcome: 'SOURCE_EVENT_CONFLICT',
          inboxId: null,
          stopCycle: null,
        };
      }
      if (error instanceof SourceEvidenceCaptureBackpressure) {
        return {
          contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
          outcome: 'CAPTURE_BACKPRESSURE',
          inboxId: null,
          stopCycle: null,
        };
      }
      throw error;
    }
  }

  private connection(
    request: Pick<AgentConnectorPreflightRequest, 'agentType' | 'surfaceId' | 'connectorInstallationId' | 'capabilityFingerprint'>,
    presentedSecret: string | undefined,
  ) {
    if (request.agentType !== this.dependencies.agentType) throw new LocalAgentGatewayNotSynced();
    return this.dependencies.binding.authenticateCurrentBinding(request, presentedSecret);
  }

  private activeSession(agentRegistrationId: string, connectorInstallationId: string, nativeSessionId: string) {
    const session = this.dependencies.sessions.findOpen(agentRegistrationId);
    return session?.connectorInstallationId === connectorInstallationId && session.activeNativeSessionIds.includes(nativeSessionId) ? session : null;
  }

  private eligibility(agentRegistrationId: string, connectorInstallationId: string, nativeSessionId: string, nativeTurnId: string | null) {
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
    const available = captureScope.available && barrier === null;
    const scope = exactDataUseScope({
      agent: agentRegistrationId,
      ...(sourceId === null ? {} : { source: sourceId }),
    });
    const capture = this.dependencies.dataLifecycle.checkEligibility({ useKind: 'NEW_CONVERSATION_CAPTURE', userId, scope });
    const context = this.dependencies.dataLifecycle.checkEligibility({ useKind: 'CONTEXT_DELIVERY', userId, scope });
    return {
      available,
      capture: { ...capture, eligible: available && capture.eligible },
      context: { ...context, eligible: available && context.eligible },
      deletionGeneration: barrier?.generation ?? 0,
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
