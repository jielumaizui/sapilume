import { timingSafeEqual } from 'node:crypto';
import {
  CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION,
  CodexCognitionCommandRequestSchema,
  CodexCognitionCommandResponseSchema,
  CodexCognitionCommandStatusRequestSchema,
  CodexCognitionCommandStatusResponseSchema,
  CodexSessionEndWatchRequestSchema,
  CodexSessionEndWatchResponseSchema,
} from '@sapilume/contracts/codex-connector-extension-contract';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ApplicationCommandRouter } from '../../application/application-command-router.js';
import { AgentBindingInvalid, LocalAgentGatewayNotSynced } from '../../gateway/local-agent-gateway/local-agent-gateway-contract.js';
import { CognitionCommandInvalid, CognitionCommandReplayConflict, CognitionTargetBusy } from '../../modules/cognition/cognition-contract.js';
import { requestHeaderGuards } from '../loopback-http/application-admission.js';
import type { CodexAgentAdapter } from './codex-agent-adapter.js';
import { SessionEndWatchCapacityExceeded, type SessionEndWatcher, SessionEndWatcherClosed } from './codex-session-end-watcher.js';

interface CodexExtensionRouteContext {
  readonly app: FastifyInstance;
  readonly options: {
    readonly connectorBootstrapCredential: string;
    readonly codexAdapter: CodexAgentAdapter;
    readonly commandRouter: ApplicationCommandRouter;
    readonly sessionEndWatcher: Pick<SessionEndWatcher, 'register' | 'cancel'>;
  };
  readonly sendError: (reply: FastifyReply, statusCode: number, code: string, details?: Record<string, unknown>) => FastifyReply;
}

function bindingSecret(request: FastifyRequest): string | undefined {
  const value = request.headers['x-sapilume-agent-binding'];
  return Array.isArray(value) ? value[0] : value;
}

/** Codex-private host-exit and MCP cognition routes, separate from the shared Agent wire. */
export function registerCodexExtensionRoutes({ app, options, sendError }: CodexExtensionRouteContext): void {
  const checkVersion = (request: FastifyRequest, reply: FastifyReply): boolean => {
    const value = request.headers['x-sapilume-codex-extension-version'];
    const version = Array.isArray(value) ? value[0] : value;
    if (version !== String(CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION)) {
      sendError(reply.header('Connection', 'close'), 409, 'CODEX_CONNECTOR_EXTENSION_VERSION_MISMATCH');
      return false;
    }
    return true;
  };
  const checkBootstrap = (request: FastifyRequest, reply: FastifyReply): boolean => {
    const value = request.headers['x-sapilume-connector-bootstrap'];
    const provided = Buffer.from(Array.isArray(value) ? (value[0] ?? '') : (value ?? ''), 'utf8');
    const expected = Buffer.from(options.connectorBootstrapCredential, 'utf8');
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
      sendError(reply.header('Connection', 'close'), 401, 'CONNECTOR_BOOTSTRAP_CREDENTIAL_INVALID');
      return false;
    }
    return checkVersion(request, reply);
  };

  app.post('/internal/v2/agents/codex/session-end-watch', requestHeaderGuards(checkBootstrap), async (request, reply) => {
    const parsed = CodexSessionEndWatchRequestSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    const input = parsed.data;
    try {
      if (!options.codexAdapter.isExtensionNativeSessionActive(input)) {
        return CodexSessionEndWatchResponseSchema.parse({
          extensionVersion: CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION,
          outcome: 'NO_ACTIVE_SESSION',
        });
      }
      const result = await options.sessionEndWatcher.register({
        connectorInstallationId: input.connectorInstallationId,
        nativeSessionId: input.nativeSessionId,
        hostProcess: input.hostProcess,
      });
      if (result.outcome === 'ENDED') {
        options.codexAdapter.handleExtensionSessionEnded({
          connectorInstallationId: input.connectorInstallationId,
          nativeSessionId: input.nativeSessionId,
          reason: 'codex_host_process_exited',
        });
      } else if (!options.codexAdapter.isExtensionNativeSessionActive(input)) {
        await options.sessionEndWatcher.cancel({
          connectorInstallationId: input.connectorInstallationId,
          nativeSessionId: input.nativeSessionId,
        });
        return CodexSessionEndWatchResponseSchema.parse({
          extensionVersion: CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION,
          outcome: 'NO_ACTIVE_SESSION',
        });
      }
      return CodexSessionEndWatchResponseSchema.parse({
        extensionVersion: CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION,
        outcome: result.outcome,
      });
    } catch (error) {
      if (error instanceof SessionEndWatchCapacityExceeded) return sendError(reply, 429, error.code);
      if (error instanceof SessionEndWatcherClosed || error instanceof LocalAgentGatewayNotSynced) {
        return sendError(reply, 503, error.code);
      }
      throw error;
    }
  });

  app.post('/internal/v2/agents/codex/cognition/command', requestHeaderGuards(checkVersion), async (request, reply) => {
    const parsed = CodexCognitionCommandRequestSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    try {
      const binding = options.codexAdapter.authenticateExtensionCognitionBinding(parsed.data.connectorInstallationId, bindingSecret(request));
      if (binding.preference === 'disabled') {
        return CodexCognitionCommandResponseSchema.parse({
          extensionVersion: CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION,
          outcome: 'AGENT_DISABLED',
          operationId: null,
          commandId: null,
          finalResult: null,
          cognitionId: null,
          detailCode: null,
          userAction: null,
        });
      }
      const result = await options.commandRouter.submitConnectorCommand({
        kind: parsed.data.operation,
        commandText: parsed.data.commandText,
        agentRegistrationId: binding.agentRegistrationId,
        callerIdempotencyKey: parsed.data.idempotencyKey,
        targetHint:
          parsed.data.cognitionId !== null
            ? { kind: 'COGNITION_ID', cognitionId: parsed.data.cognitionId }
            : parsed.data.evidenceRefs !== null
              ? { kind: 'EVIDENCE_REFS', evidenceSpanIds: parsed.data.evidenceRefs }
              : parsed.data.exactQuote !== null
                ? { kind: 'EXACT_QUOTE', quote: parsed.data.exactQuote }
                : null,
      });
      return CodexCognitionCommandResponseSchema.parse({
        extensionVersion: CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION,
        outcome: result.outcome,
        operationId: result.operationId,
        commandId: result.commandId,
        finalResult: result.finalResult,
        cognitionId: result.cognitionId,
        detailCode: result.detailCode,
        userAction: result.userAction,
      });
    } catch (error) {
      if (error instanceof AgentBindingInvalid) return sendError(reply, 401, error.code);
      if (error instanceof CognitionCommandInvalid) return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
      if (error instanceof CognitionCommandReplayConflict || error instanceof CognitionTargetBusy) return sendError(reply, 409, error.code);
      if (error instanceof LocalAgentGatewayNotSynced) return sendError(reply, 503, error.code);
      throw error;
    }
  });

  app.post('/internal/v2/agents/codex/cognition/status', requestHeaderGuards(checkVersion), async (request, reply) => {
    const parsed = CodexCognitionCommandStatusRequestSchema.safeParse(request.body);
    if (!parsed.success) return sendError(reply, 400, 'CONNECTOR_REQUEST_INVALID');
    try {
      const binding = options.codexAdapter.authenticateExtensionCognitionBinding(parsed.data.connectorInstallationId, bindingSecret(request));
      if (binding.preference === 'disabled') {
        return CodexCognitionCommandStatusResponseSchema.parse({
          extensionVersion: CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION,
          outcome: 'AGENT_DISABLED',
          operationId: null,
          commandId: null,
          finalResult: null,
          cognitionId: null,
          detailCode: null,
          userAction: null,
        });
      }
      const status = options.commandRouter.connectorCommandStatus(parsed.data.operationId, binding.agentRegistrationId);
      return CodexCognitionCommandStatusResponseSchema.parse({
        extensionVersion: CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION,
        outcome: status === null ? 'OPERATION_UNKNOWN' : status.outcome,
        operationId: status?.operationId ?? null,
        commandId: status?.commandId ?? null,
        finalResult: status?.finalResult ?? null,
        cognitionId: status?.cognitionId ?? null,
        detailCode: status?.detailCode ?? null,
        userAction: status?.userAction ?? null,
      });
    } catch (error) {
      if (error instanceof AgentBindingInvalid) return sendError(reply, 401, error.code);
      if (error instanceof LocalAgentGatewayNotSynced) return sendError(reply, 503, error.code);
      throw error;
    }
  });
}
