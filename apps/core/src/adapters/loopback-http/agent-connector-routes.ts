import { timingSafeEqual } from 'node:crypto';
import {
  AGENT_CONNECTOR_CONTRACT_VERSION,
  AgentConnectorCapabilityRequestSchema,
  AgentConnectorCapabilityResponseSchema,
  AgentConnectorAcceptanceSchema,
  AgentConnectorBootstrapRequestSchema,
  AgentConnectorBootstrapResponseSchema,
  AgentConnectorContextDeliveryRequestSchema,
  AgentConnectorContextDeliveryResponseSchema,
  AgentConnectorContextReplayRequestSchema,
  AgentConnectorRunContextRequestSchema,
  AgentConnectorRunContextResponseSchema,
  AgentConnectorContextHandoffRequestSchema,
  AgentConnectorContextHandoffResponseSchema,
  AgentConnectorEventEnvelopeSchema,
  AgentConnectorPreflightRequestSchema,
  AgentConnectorPreflightResponseSchema,
  AgentConnectorRunBoundaryRequestSchema,
  AgentConnectorRunBoundaryResponseSchema,
  type AgentConnectorSessionEndedRequest,
  AgentConnectorSessionEndedRequestSchema,
  AgentConnectorSessionEndedResponseSchema,
  AgentConnectorStatusRequestSchema,
  AgentConnectorStatusResponseSchema,
} from '@sapilume/contracts/agent-connector-contract';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AgentConnectorPort } from '../../gateway/local-agent-gateway/agent-connector-port.js';
import { AgentBindingInvalid, LocalAgentGatewayNotSynced } from '../../gateway/local-agent-gateway/local-agent-gateway-contract.js';

interface AgentConnectorRouteOptions {
  readonly connectorBootstrapCredential: string;
  readonly connectorFor: (agentType: string) => AgentConnectorPort | null;
  readonly retireSessionObservation: (request: AgentConnectorSessionEndedRequest) => Promise<void>;
}

interface AgentConnectorRouteContext {
  readonly app: FastifyInstance;
  readonly options: AgentConnectorRouteOptions;
  readonly requestSignal: (request: FastifyRequest) => AbortSignal;
  readonly sendError: (reply: FastifyReply, statusCode: number, code: string, details?: Record<string, unknown>) => FastifyReply;
}

function bindingSecret(request: FastifyRequest): string | undefined {
  const value = request.headers['x-sapilume-agent-binding'];
  return Array.isArray(value) ? value[0] : value;
}

/**
 * The shared vNext route family. It resolves a registered adapter by the
 * payload's build-time AgentTypeId and has no Agent-specific branch.
 */
export function registerAgentConnectorRoutes({ app, options, requestSignal, sendError }: AgentConnectorRouteContext): void {
  const checkContractVersion = (request: FastifyRequest, reply: FastifyReply): boolean => {
    const version = request.headers['x-sapilume-contract-version'];
    const provided = Array.isArray(version) ? version[0] : version;
    if (provided !== String(AGENT_CONNECTOR_CONTRACT_VERSION)) {
      sendError(reply, 409, 'AGENT_CONNECTOR_CONTRACT_VERSION_MISMATCH');
      return false;
    }
    return true;
  };
  const checkBootstrap = (request: FastifyRequest, reply: FastifyReply): boolean => {
    const header = request.headers['x-sapilume-connector-bootstrap'];
    const provided = Array.isArray(header) ? header[0] : header;
    const expected = Buffer.from(options.connectorBootstrapCredential, 'utf8');
    const presented = Buffer.from(provided ?? '', 'utf8');
    if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
      sendError(reply, 401, 'CONNECTOR_BOOTSTRAP_CREDENTIAL_INVALID');
      return false;
    }
    return checkContractVersion(request, reply);
  };
  const connectorFor = (agentType: string, reply: FastifyReply): AgentConnectorPort | null => {
    const connector = options.connectorFor(agentType);
    if (connector === null) {
      sendError(reply, 404, 'AGENT_CONNECTOR_UNAVAILABLE');
      return null;
    }
    return connector;
  };
  const handleError = (error: unknown, reply: FastifyReply): never | FastifyReply => {
    if (error instanceof AgentBindingInvalid) return sendError(reply, 401, error.code);
    if (error instanceof LocalAgentGatewayNotSynced) return sendError(reply, 503, error.code);
    throw error;
  };

  app.get('/internal/v2/connector/status/:agentType', async (request, reply) => {
    if (!checkBootstrap(request, reply)) return;
    const parsed = AgentConnectorStatusRequestSchema.safeParse(request.params);
    if (!parsed.success) return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    const connector = connectorFor(parsed.data.agentType, reply);
    return connector === null ? undefined : AgentConnectorStatusResponseSchema.parse(connector.status());
  });

  app.post('/internal/v2/connector/bootstrap', async (request, reply) => {
    if (!checkBootstrap(request, reply)) return;
    const parsed = AgentConnectorBootstrapRequestSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    const connector = connectorFor(parsed.data.agentType, reply);
    if (connector === null) return;
    try {
      return AgentConnectorBootstrapResponseSchema.parse(await connector.bootstrap(parsed.data));
    } catch (error) {
      return handleError(error, reply);
    }
  });

  app.post('/internal/v2/connector/session-ended', async (request, reply) => {
    if (!checkBootstrap(request, reply)) return;
    const parsed = AgentConnectorSessionEndedRequestSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    const connector = connectorFor(parsed.data.agentType, reply);
    if (connector === null) return;
    try {
      const result = connector.sessionEnded(parsed.data);
      await options.retireSessionObservation(parsed.data);
      return AgentConnectorSessionEndedResponseSchema.parse(result);
    } catch (error) {
      return handleError(error, reply);
    }
  });

  app.post('/internal/v2/connector/preflight', async (request, reply) => {
    if (!checkContractVersion(request, reply)) return;
    const parsed = AgentConnectorPreflightRequestSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    const connector = connectorFor(parsed.data.agentType, reply);
    if (connector === null) return;
    try {
      return AgentConnectorPreflightResponseSchema.parse(await connector.exchangePreflight(parsed.data, bindingSecret(request)));
    } catch (error) {
      return handleError(error, reply);
    }
  });

  app.post('/internal/v2/connector/events', async (request, reply) => {
    if (!checkContractVersion(request, reply)) return;
    const parsed = AgentConnectorEventEnvelopeSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    const connector = connectorFor(parsed.data.agentType, reply);
    if (connector === null) return;
    try {
      return AgentConnectorAcceptanceSchema.parse(await connector.exchangeEvent(parsed.data, bindingSecret(request)));
    } catch (error) {
      return handleError(error, reply);
    }
  });

  app.post('/internal/v2/connector/context', async (request, reply) => {
    if (!checkContractVersion(request, reply)) return;
    const parsed = AgentConnectorContextDeliveryRequestSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    const connector = connectorFor(parsed.data.agentType, reply);
    if (connector === null) return;
    try {
      return AgentConnectorContextDeliveryResponseSchema.parse(await connector.deliverContext(parsed.data, bindingSecret(request), requestSignal(request)));
    } catch (error) {
      return handleError(error, reply);
    }
  });

  app.post('/internal/v2/connector/context/replay', async (request, reply) => {
    if (!checkContractVersion(request, reply)) return;
    const parsed = AgentConnectorContextReplayRequestSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    const connector = connectorFor(parsed.data.agentType, reply);
    if (connector === null) return;
    try {
      return AgentConnectorContextDeliveryResponseSchema.parse(await connector.replayContext(parsed.data, bindingSecret(request)));
    } catch (error) {
      return handleError(error, reply);
    }
  });

  app.post('/internal/v2/connector/context/request', async (request, reply) => {
    if (!checkContractVersion(request, reply)) return;
    const parsed = AgentConnectorRunContextRequestSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    const connector = connectorFor(parsed.data.agentType, reply);
    if (connector === null) return;
    try {
      return AgentConnectorRunContextResponseSchema.parse(await connector.requestRunContext(parsed.data, bindingSecret(request), requestSignal(request)));
    } catch (error) {
      return handleError(error, reply);
    }
  });

  app.post('/internal/v2/connector/capability', async (request, reply) => {
    if (!checkContractVersion(request, reply)) return;
    const parsed = AgentConnectorCapabilityRequestSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    const connector = connectorFor(parsed.data.agentType, reply);
    if (connector === null) return;
    try {
      return AgentConnectorCapabilityResponseSchema.parse(connector.exchangeCapability(parsed.data, bindingSecret(request)));
    } catch (error) {
      return handleError(error, reply);
    }
  });

  app.post('/internal/v2/connector/run-boundary', async (request, reply) => {
    if (!checkContractVersion(request, reply)) return;
    const parsed = AgentConnectorRunBoundaryRequestSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    const connector = connectorFor(parsed.data.agentType, reply);
    if (connector === null) return;
    try {
      return AgentConnectorRunBoundaryResponseSchema.parse(connector.observeRunBoundary(parsed.data, bindingSecret(request)));
    } catch (error) {
      return handleError(error, reply);
    }
  });

  app.post('/internal/v2/connector/context/handoff', async (request, reply) => {
    if (!checkContractVersion(request, reply)) return;
    const parsed = AgentConnectorContextHandoffRequestSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    const connector = connectorFor(parsed.data.agentType, reply);
    if (connector === null) return;
    try {
      return AgentConnectorContextHandoffResponseSchema.parse(connector.reportContextHandoff(parsed.data, bindingSecret(request)));
    } catch (error) {
      return handleError(error, reply);
    }
  });
}
