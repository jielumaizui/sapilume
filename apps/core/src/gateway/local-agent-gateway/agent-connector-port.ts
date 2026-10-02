import type {
  AgentConnectorCapabilityRequest,
  AgentConnectorCapabilityResponse,
  AgentConnectorAcceptance,
  AgentConnectorBootstrapRequest,
  AgentConnectorBootstrapResponse,
  AgentConnectorContextDeliveryRequest,
  AgentConnectorContextDeliveryResponse,
  AgentConnectorContextReplayRequest,
  AgentConnectorRunContextRequest,
  AgentConnectorRunContextResponse,
  AgentConnectorContextHandoffRequest,
  AgentConnectorContextHandoffResponse,
  AgentConnectorEventEnvelope,
  AgentConnectorPreflightRequest,
  AgentConnectorPreflightResponse,
  AgentConnectorRunBoundaryRequest,
  AgentConnectorRunBoundaryResponse,
  AgentConnectorSessionEndedRequest,
  AgentConnectorSessionEndedResponse,
  AgentConnectorStatusResponse,
} from '@sapilume/contracts/agent-connector-contract';

/**
 * The sole shared Core-to-adapter protocol seam. Agent-specific hooks,
 * process observations and MCP tools normalize before reaching this port.
 */
export interface AgentConnectorPort {
  exchangeCapability(request: AgentConnectorCapabilityRequest, presentedSecret: string | undefined): AgentConnectorCapabilityResponse;
  status(): AgentConnectorStatusResponse;
  bootstrap(request: AgentConnectorBootstrapRequest): Promise<AgentConnectorBootstrapResponse>;
  sessionEnded(request: AgentConnectorSessionEndedRequest): AgentConnectorSessionEndedResponse;
  exchangePreflight(request: AgentConnectorPreflightRequest, presentedSecret: string | undefined): Promise<AgentConnectorPreflightResponse>;
  exchangeEvent(envelope: AgentConnectorEventEnvelope, presentedSecret: string | undefined): Promise<AgentConnectorAcceptance>;
  deliverContext(
    request: AgentConnectorContextDeliveryRequest,
    presentedSecret: string | undefined,
    signal: AbortSignal,
  ): Promise<AgentConnectorContextDeliveryResponse>;
  replayContext(request: AgentConnectorContextReplayRequest, presentedSecret: string | undefined): Promise<AgentConnectorContextDeliveryResponse>;
  requestRunContext(
    request: AgentConnectorRunContextRequest,
    presentedSecret: string | undefined,
    signal: AbortSignal,
  ): Promise<AgentConnectorRunContextResponse>;
  observeRunBoundary(request: AgentConnectorRunBoundaryRequest, presentedSecret: string | undefined): AgentConnectorRunBoundaryResponse;
  reportContextHandoff(request: AgentConnectorContextHandoffRequest, presentedSecret: string | undefined): AgentConnectorContextHandoffResponse;
}
