import type {
  AgentConnectorAcceptance,
  AgentConnectorBootstrapRequest,
  AgentConnectorBootstrapResponse,
  AgentConnectorContextDeliveryRequest,
  AgentConnectorContextDeliveryResponse,
  AgentConnectorContextReplayRequest,
  AgentConnectorEventEnvelope,
  AgentConnectorPreflightRequest,
  AgentConnectorPreflightResponse,
  AgentConnectorSessionEndedRequest,
  AgentConnectorSessionEndedResponse,
  AgentConnectorStatusResponse,
} from '@sapilume/contracts/agent-connector-contract';

/**
 * The sole shared Core-to-adapter protocol seam. Agent-specific hooks,
 * process observations and MCP tools normalize before reaching this port.
 */
export interface AgentConnectorPort {
  status(): AgentConnectorStatusResponse;
  bootstrap(request: AgentConnectorBootstrapRequest): Promise<AgentConnectorBootstrapResponse>;
  sessionEnded(request: AgentConnectorSessionEndedRequest): AgentConnectorSessionEndedResponse;
  exchangePreflight(
    request: AgentConnectorPreflightRequest,
    presentedSecret: string | undefined,
  ): Promise<AgentConnectorPreflightResponse>;
  exchangeEvent(
    envelope: AgentConnectorEventEnvelope,
    presentedSecret: string | undefined,
  ): Promise<AgentConnectorAcceptance>;
  deliverContext(
    request: AgentConnectorContextDeliveryRequest,
    presentedSecret: string | undefined,
    signal: AbortSignal,
  ): Promise<AgentConnectorContextDeliveryResponse>;
  replayContext(
    request: AgentConnectorContextReplayRequest,
    presentedSecret: string | undefined,
  ): Promise<AgentConnectorContextDeliveryResponse>;
}
