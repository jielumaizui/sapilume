import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  BootstrapHandshakeRequestSchema,
  BootstrapHandshakeResponseSchema,
  CONNECTOR_CONTRACT_VERSION,
  ConnectorAcceptanceSchema,
  ConnectorCognitionCommandRequestSchema,
  ConnectorCognitionCommandResponseSchema,
  ConnectorCognitionCommandStatusRequestSchema,
  ConnectorCognitionCommandStatusResponseSchema,
  ConnectorEventEnvelopeSchema,
  ConnectorStatusResponseSchema,
  ContextDeliveryRequestSchema,
  ContextDeliveryResponseSchema,
  ContextReplayRequestSchema,
  ExchangeHandshakeRequestSchema,
  ExchangeHandshakeResponseSchema,
  ExchangePreflightRequestSchema,
  ExchangePreflightResponseSchema,
  SessionEndedRequestSchema,
  SessionEndedResponseSchema,
  SessionEndWatchRequestSchema,
  SessionEndWatchResponseSchema,
} from '@sapilume/contracts/connector-contract';
import type { ApplicationCommandRouter } from '../../application/application-command-router.js';
import { CognitionCommandInvalid } from '../../modules/cognition/cognition-contract.js';
import {
  AgentBindingInvalid,
  AgentConnectionDisabled,
  LocalAgentGatewayNotSynced,
  type LocalAgentGateway,
} from '../../gateway/local-agent-gateway/local-agent-gateway.js';
import {
  SessionEndWatchCapacityExceeded,
  SessionEndWatcherClosed,
  type SessionEndWatcher,
} from '../../support/session-end-watcher.js';

interface ConnectorRouteOptions {
  readonly runtimeId: string;
  readonly connectorBootstrapCredential: string;
  readonly agentGateway: LocalAgentGateway;
  readonly commandRouter: ApplicationCommandRouter;
  readonly sessionEndWatcher: Pick<SessionEndWatcher, 'register' | 'cancel'>;
}
interface ConnectorRouteContext {
  readonly app: FastifyInstance;
  readonly options: ConnectorRouteOptions;
  readonly checkConnectorBootstrap: (request: FastifyRequest, reply: FastifyReply) => boolean;
  readonly checkContractVersion: (request: FastifyRequest, reply: FastifyReply) => boolean;
  readonly sendError: (
    reply: FastifyReply,
    statusCode: number,
    code: string,
    details?: Record<string, unknown>,
  ) => FastifyReply;
}

export function registerConnectorRoutes({
  app,
  options,
  checkConnectorBootstrap,
  checkContractVersion,
  sendError,
}: ConnectorRouteContext): void {
  // Internal connector bootstrap routes: no user content, gated by the
  // Keychain-held InstallationBootstrapCredential plus the contract version.
  app.get('/internal/v1/bootstrap/status', async (request, reply) => {
    if (!checkConnectorBootstrap(request, reply)) {
      return;
    }
    return ConnectorStatusResponseSchema.parse(options.agentGateway.connectorStatus('codex'));
  });

  app.post('/internal/v1/bootstrap/handshake', async (request, reply) => {
    if (!checkConnectorBootstrap(request, reply)) {
      return;
    }
    const parsed = BootstrapHandshakeRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    }
    try {
      const response = BootstrapHandshakeResponseSchema.parse(
        await options.agentGateway.handleBootstrapHandshake(parsed.data),
      );
      return response;
    } catch (error) {
      if (error instanceof LocalAgentGatewayNotSynced) {
        return sendError(reply, 503, error.code);
      }
      throw error;
    }
  });

  app.post('/internal/v1/bootstrap/session-ended', async (request, reply) => {
    if (!checkConnectorBootstrap(request, reply)) {
      return;
    }
    const parsed = SessionEndedRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    }
    try {
      const response = SessionEndedResponseSchema.parse(
        options.agentGateway.handleSessionEnded(parsed.data),
      );
      await options.sessionEndWatcher.cancel(parsed.data);
      return response;
    } catch (error) {
      if (error instanceof LocalAgentGatewayNotSynced) {
        return sendError(reply, 503, error.code);
      }
      throw error;
    }
  });

  app.post('/internal/v1/bootstrap/session-end-watch', async (request, reply) => {
    if (!checkConnectorBootstrap(request, reply)) {
      return;
    }
    const parsed = SessionEndWatchRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    }
    try {
      if (!options.agentGateway.isNativeSessionActive(parsed.data)) {
        return SessionEndWatchResponseSchema.parse({
          contractVersion: CONNECTOR_CONTRACT_VERSION,
          outcome: 'NO_ACTIVE_SESSION',
        });
      }
      const response = SessionEndWatchResponseSchema.parse(
        await options.sessionEndWatcher.register(parsed.data),
      );
      if (response.outcome === 'ENDED') {
        SessionEndedResponseSchema.parse(
          options.agentGateway.handleSessionEnded({
            agentType: parsed.data.agentType,
            codexInstallationId: parsed.data.codexInstallationId,
            nativeSessionId: parsed.data.nativeSessionId,
            reason: 'codex_host_process_exited',
          }),
        );
      } else if (!options.agentGateway.isNativeSessionActive(parsed.data)) {
        // SessionEnd may have landed while the process probe was in flight.
        // Its earlier cancel saw no watch, so retire the just-added fallback.
        await options.sessionEndWatcher.cancel(parsed.data);
        return SessionEndWatchResponseSchema.parse({
          contractVersion: CONNECTOR_CONTRACT_VERSION,
          outcome: 'NO_ACTIVE_SESSION',
        });
      }
      return response;
    } catch (error) {
      if (error instanceof SessionEndWatchCapacityExceeded) {
        return sendError(reply, 429, error.code);
      }
      if (error instanceof SessionEndWatcherClosed || error instanceof LocalAgentGatewayNotSynced) {
        return sendError(reply, 503, error.code);
      }
      throw error;
    }
  });

  app.post('/internal/v1/exchange/handshake', async (request, reply) => {
    if (!checkContractVersion(request, reply)) {
      return;
    }
    const parsed = ExchangeHandshakeRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    }
    const tokenHeader = request.headers['x-sapilume-agent-binding'];
    const token = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
    try {
      const result = await options.agentGateway.handleExchangeHandshake(parsed.data, token);
      return ExchangeHandshakeResponseSchema.parse(result);
    } catch (error) {
      if (error instanceof AgentBindingInvalid) {
        return sendError(reply, 401, error.code);
      }
      if (error instanceof AgentConnectionDisabled) {
        return sendError(reply, 403, error.code);
      }
      if (error instanceof LocalAgentGatewayNotSynced) {
        return sendError(reply, 503, error.code);
      }
      throw error;
    }
  });

  // Durable acceptance of content events (F0-07). The core re-checks
  // everything: binding, preference, resolution, eligibility, tombstones,
  // idempotency and backpressure.
  app.post('/internal/v1/exchange/events', async (request, reply) => {
    if (!checkContractVersion(request, reply)) {
      return;
    }
    const parsed = ConnectorEventEnvelopeSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    }
    const tokenHeader = request.headers['x-sapilume-agent-binding'];
    const token = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
    try {
      return ConnectorAcceptanceSchema.parse(
        await options.agentGateway.handleExchangeEvent(parsed.data, token),
      );
    } catch (error) {
      if (error instanceof AgentBindingInvalid) {
        return sendError(reply, 401, error.code);
      }
      if (error instanceof LocalAgentGatewayNotSynced) {
        return sendError(reply, 503, error.code);
      }
      throw error;
    }
  });

  // The bounded F0 context seam (F0-08): binding-token authenticated; only
  // CONTEXT_DELIVERY-eligible turns create a coordination record.
  app.post('/internal/v1/exchange/context', async (request, reply) => {
    if (!checkContractVersion(request, reply)) {
      return;
    }
    const parsed = ContextDeliveryRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    }
    const tokenHeader = request.headers['x-sapilume-agent-binding'];
    const token = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
    try {
      return ContextDeliveryResponseSchema.parse(
        await options.agentGateway.handleContextDelivery(parsed.data, token),
      );
    } catch (error) {
      if (error instanceof AgentBindingInvalid) {
        return sendError(reply, 401, error.code);
      }
      if (error instanceof LocalAgentGatewayNotSynced) {
        return sendError(reply, 503, error.code);
      }
      throw error;
    }
  });

  app.post('/internal/v1/exchange/context/replay', async (request, reply) => {
    if (!checkContractVersion(request, reply)) {
      return;
    }
    const parsed = ContextReplayRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    }
    const tokenHeader = request.headers['x-sapilume-agent-binding'];
    const token = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
    try {
      return ContextDeliveryResponseSchema.parse(
        await options.agentGateway.handleContextReplay(parsed.data, token),
      );
    } catch (error) {
      if (error instanceof AgentBindingInvalid) {
        return sendError(reply, 401, error.code);
      }
      if (error instanceof LocalAgentGatewayNotSynced) {
        return sendError(reply, 503, error.code);
      }
      throw error;
    }
  });

  // The default-deny boundary for connector content events. Content-free by
  // contract: identity and project hints only; denial persists nothing.
  app.post('/internal/v1/exchange/preflight', async (request, reply) => {
    if (!checkContractVersion(request, reply)) {
      return;
    }
    const parsed = ExchangePreflightRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    }
    const tokenHeader = request.headers['x-sapilume-agent-binding'];
    const token = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
    try {
      return ExchangePreflightResponseSchema.parse(
        await options.agentGateway.handleExchangePreflight(parsed.data, token),
      );
    } catch (error) {
      if (error instanceof AgentBindingInvalid) {
        return sendError(reply, 401, error.code);
      }
      if (error instanceof LocalAgentGatewayNotSynced) {
        return sendError(reply, 503, error.code);
      }
      throw error;
    }
  });

  // The v11 explicit cognition content routes: Binding credential only.
  // The bootstrap credential and browser session headers both fail closed at
  // the gateway's Binding check.
  app.post('/internal/v1/cognition/command', async (request, reply) => {
    if (!checkContractVersion(request, reply)) {
      return;
    }
    const parsed = ConnectorCognitionCommandRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    }
    const tokenHeader = request.headers['x-sapilume-agent-binding'];
    const token = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
    try {
      const binding = options.agentGateway.authenticateCognitionBinding(
        parsed.data.agentType,
        parsed.data.codexInstallationId,
        token,
      );
      if (binding.preference === 'disabled') {
        return ConnectorCognitionCommandResponseSchema.parse({
          contractVersion: CONNECTOR_CONTRACT_VERSION,
          outcome: 'AGENT_DISABLED',
          operationId: null,
          commandId: null,
          finalResult: null,
          cognitionId: null,
          detailCode: null,
          userAction: null,
        });
      }
      const outcome = await options.commandRouter.submitConnectorCommand({
        kind: parsed.data.operation,
        commandText: parsed.data.commandText,
        agentRegistrationId: binding.agentRegistrationId,
        connectorInstallationId: parsed.data.codexInstallationId,
        projectCwdHint: parsed.data.projectHint?.cwd ?? null,
        callerIdempotencyKey: parsed.data.idempotencyKey,
        targetHint:
          parsed.data.cognitionId !== null && parsed.data.cognitionId !== undefined
            ? {
                kind: 'COGNITION_ID',
                cognitionId: parsed.data.cognitionId,
                requestedScope: parsed.data.requestedScope ?? undefined,
                scopeAgentRegistrationId: parsed.data.scopeAgentRegistrationId ?? undefined,
              }
            : parsed.data.evidenceRefs !== null
              ? { kind: 'EVIDENCE_REFS', evidenceSpanIds: parsed.data.evidenceRefs }
              : parsed.data.exactQuote !== null
                ? { kind: 'EXACT_QUOTE', quote: parsed.data.exactQuote }
                : null,
      });
      return ConnectorCognitionCommandResponseSchema.parse({
        contractVersion: CONNECTOR_CONTRACT_VERSION,
        outcome: outcome.outcome,
        operationId: outcome.operationId,
        commandId: outcome.commandId,
        finalResult: outcome.finalResult,
        cognitionId: outcome.cognitionId,
        detailCode: outcome.detailCode,
        userAction: outcome.userAction,
      });
    } catch (error) {
      if (error instanceof AgentBindingInvalid) {
        return sendError(reply, 401, error.code);
      }
      if (error instanceof CognitionCommandInvalid) {
        return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
      }
      if (error instanceof LocalAgentGatewayNotSynced) {
        return sendError(reply, 503, error.code);
      }
      throw error;
    }
  });

  app.post('/internal/v1/cognition/status', async (request, reply) => {
    if (!checkContractVersion(request, reply)) {
      return;
    }
    const parsed = ConnectorCognitionCommandStatusRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    }
    const tokenHeader = request.headers['x-sapilume-agent-binding'];
    const token = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
    try {
      const binding = options.agentGateway.authenticateCognitionBinding(
        parsed.data.agentType,
        parsed.data.codexInstallationId,
        token,
      );
      if (binding.preference === 'disabled') {
        return ConnectorCognitionCommandStatusResponseSchema.parse({
          contractVersion: CONNECTOR_CONTRACT_VERSION,
          outcome: 'AGENT_DISABLED',
          operationId: null,
          commandId: null,
          finalResult: null,
          cognitionId: null,
          detailCode: null,
          userAction: null,
        });
      }
      const status = options.commandRouter.connectorCommandStatus(
        parsed.data.operationId,
        binding.agentRegistrationId,
      );
      return ConnectorCognitionCommandStatusResponseSchema.parse({
        contractVersion: CONNECTOR_CONTRACT_VERSION,
        outcome: status === null ? 'OPERATION_UNKNOWN' : status.outcome,
        operationId: status?.operationId ?? null,
        commandId: status?.commandId ?? null,
        finalResult: status?.finalResult ?? null,
        cognitionId: status?.cognitionId ?? null,
        detailCode: status?.detailCode ?? null,
        userAction: status?.userAction ?? null,
      });
    } catch (error) {
      if (error instanceof AgentBindingInvalid) {
        return sendError(reply, 401, error.code);
      }
      if (error instanceof LocalAgentGatewayNotSynced) {
        return sendError(reply, 503, error.code);
      }
      throw error;
    }
  });
}
