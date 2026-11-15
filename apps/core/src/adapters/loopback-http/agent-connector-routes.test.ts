import { AGENT_CONNECTOR_CONTRACT_VERSION, agentConnectorCapabilityFingerprint } from '@sapilume/contracts/agent-connector-contract';
import Fastify, { type FastifyReply } from 'fastify';
import { describe, expect, it } from 'vitest';
import type { AgentConnectorPort } from '../../gateway/local-agent-gateway/agent-connector-port.js';
import { registerAgentConnectorRoutes } from './agent-connector-routes.js';

const agentType = 'claude-code';
const surfaceId = 'tui';
const connectorInstallationId = 'claude-installation';
const capabilityFingerprint = agentConnectorCapabilityFingerprint({ agentType, surfaceId });

function connector(): AgentConnectorPort {
  return {
    exchangeCapability: () => ({
      contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
      outcome: 'UNSUPPORTED',
      detailCode: 'CAPABILITY_EXECUTION_UNSUPPORTED',
      requestId: null,
      executionId: null,
      problemId: null,
      revision: null,
      result: null,
      renderedText: null,
    }),
    status: () => ({
      contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
      agentType,
      registration: null,
      state: 'WAITING_FOR_AGENT',
      reasonCode: null,
      binding: 'missing',
      sessionGeneration: null,
    }),
    bootstrap: async () => ({
      contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
      outcome: 'CONNECTED',
      reasonCode: null,
      bindingKeychainAccount: 'binding-account',
      sessionGeneration: 1,
      preference: 'enabled',
    }),
    sessionEnded: () => ({ contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION, outcome: 'ENDED' }),
    exchangePreflight: async () => ({
      contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
      outcome: 'ELIGIBLE',
      captureEligible: true,
      contextEligible: true,
      captureGeneration: 1,
      contextGeneration: 1,
      deletionGeneration: 0,
      userAction: null,
    }),
    exchangeEvent: async () => ({
      contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
      outcome: 'ACCEPTED',
      inboxId: 'inbox-1',
      stopCycle: null,
    }),
    deliverContext: async () => ({
      contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
      outcome: 'EMPTY',
      contextText: 'No eligible cognition.',
      contextPackIdentity: 'pack-1',
      runId: 'run-1',
      exposureId: 'exposure-1',
      explanationSummary: { includedCount: 0, excludedCount: 0, truncated: false, reasonCodes: [] },
    }),
    replayContext: async () => ({
      contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
      outcome: 'REJECTED',
      contextText: null,
      contextPackIdentity: null,
      runId: null,
      exposureId: null,
      explanationSummary: null,
    }),
    requestRunContext: async () => ({
      contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
      outcome: 'REJECTED',
      contextText: null,
      contextPackIdentity: null,
      runId: null,
      exposureId: null,
      explanationSummary: null,
      detailCode: 'CONTEXT_REFRESH_UNSUPPORTED',
    }),
    observeRunBoundary: () => ({
      contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
      outcome: 'RECORDED',
      runId: 'run-1',
      state: 'OPEN',
    }),
    reportContextHandoff: () => ({
      contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
      outcome: 'RECORDED',
      handoff: 'REPORTED',
    }),
  };
}

function app(
  port: AgentConnectorPort = connector(),
  requestSignal: () => AbortSignal = () => new AbortController().signal,
  retireSessionObservation: Parameters<typeof registerAgentConnectorRoutes>[0]['options']['retireSessionObservation'] = () => Promise.resolve(),
) {
  const instance = Fastify();
  registerAgentConnectorRoutes({
    app: instance,
    options: {
      connectorBootstrapCredential: 'bootstrap-secret',
      connectorFor: (requestedAgentType) => (requestedAgentType === agentType ? port : null),
      retireSessionObservation,
    },
    requestSignal,
    sendError: (reply: FastifyReply, statusCode, code) => reply.code(statusCode).send({ error: { code } }),
  });
  return instance;
}

function headers() {
  return {
    'x-sapilume-contract-version': String(AGENT_CONNECTOR_CONTRACT_VERSION),
    'x-sapilume-agent-binding': 'binding-secret',
  };
}

describe('vNext Agent connector routes', () => {
  it('accepts only strict binding-authenticated Run boundary and Context handoff metadata', async () => {
    const server = app();
    try {
      const identity = {
        agentType,
        surfaceId,
        connectorInstallationId,
        capabilityFingerprint,
        nativeSessionId: 'session-1',
        nativeTurnId: 'turn-1',
      };
      const boundary = await server.inject({
        method: 'POST',
        url: '/internal/v2/connector/run-boundary',
        headers: headers(),
        payload: { ...identity, eventId: 'start:turn-1', boundary: 'START', observedAtMs: 1 },
      });
      expect(boundary.statusCode).toBe(200);
      expect(boundary.json()).toMatchObject({ outcome: 'RECORDED', runId: 'run-1', state: 'OPEN' });

      const handoff = await server.inject({
        method: 'POST',
        url: '/internal/v2/connector/context/handoff',
        headers: headers(),
        payload: { ...identity, runId: 'run-1', exposureId: 'exposure-1', reportId: 'handoff-1', handoff: 'REPORTED', observedAtMs: 2 },
      });
      expect(handoff.statusCode).toBe(200);
      expect(handoff.json()).toEqual({ contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION, outcome: 'RECORDED', handoff: 'REPORTED' });
    } finally {
      await server.close();
    }
  });

  it('dispatches an agent-neutral event only to its registered adapter', async () => {
    const server = app();
    try {
      const response = await server.inject({
        method: 'POST',
        url: '/internal/v2/connector/events',
        headers: headers(),
        payload: {
          schemaVersion: 2,
          nativeEvent: null,
          agentType,
          surfaceId,
          connectorInstallationId,
          capabilityFingerprint,
          nativeSessionId: 'session-1',
          nativeTurnId: 'turn-1',
          eventKind: 'USER_PROMPT_SUBMITTED',
          role: 'USER',
          finality: null,
          bridgeRequestId: 'request-1',
          cursor: 'cursor-1',
          gap: null,
          cwdHint: null,
          payload: 'remember this',
          occurredAtMs: null,
          capturedAtMs: 1,
        },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ outcome: 'ACCEPTED', inboxId: 'inbox-1' });
    } finally {
      await server.close();
    }
  });

  it('dispatches SessionEnd to the connector port before surfacing an observation-retirement failure', async () => {
    let closeCount = 0;
    const port: AgentConnectorPort = {
      ...connector(),
      sessionEnded: () => {
        closeCount += 1;
        return { contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION, outcome: 'ENDED' };
      },
    };
    const server = app(port, undefined, () => Promise.reject(new Error('retirement failed')));
    try {
      const response = await server.inject({
        method: 'POST',
        url: '/internal/v2/connector/session-ended',
        headers: {
          'x-sapilume-contract-version': String(AGENT_CONNECTOR_CONTRACT_VERSION),
          'x-sapilume-connector-bootstrap': 'bootstrap-secret',
        },
        payload: {
          agentType,
          surfaceId,
          connectorInstallationId,
          capabilityFingerprint,
          nativeSessionId: 'session-1',
          reason: 'session_end',
        },
      });

      expect(response.statusCode).toBe(500);
      expect(closeCount).toBe(1);
    } finally {
      await server.close();
    }
  });

  it('rejects unknown fields, wrong versions, and unknown identities without a fallback', async () => {
    const server = app();
    try {
      const unknownField = await server.inject({
        method: 'POST',
        url: '/internal/v2/connector/preflight',
        headers: headers(),
        payload: {
          agentType,
          surfaceId,
          connectorInstallationId,
          capabilityFingerprint,
          nativeSessionId: 'session-1',
          eventKind: 'USER_PROMPT_SUBMITTED',
          nativeTurnId: 'turn-1',
          cwdHint: null,
          codexOnly: true,
        },
      });
      expect(unknownField.statusCode).toBe(400);

      const wrongVersion = await server.inject({
        method: 'GET',
        url: `/internal/v2/connector/status/${agentType}`,
        headers: {
          'x-sapilume-contract-version': '13',
          'x-sapilume-connector-bootstrap': 'bootstrap-secret',
        },
      });
      expect(wrongVersion.statusCode).toBe(409);
      expect(wrongVersion.json()).toEqual({
        error: { code: 'AGENT_CONNECTOR_CONTRACT_VERSION_MISMATCH' },
      });

      const unknownAgent = await server.inject({
        method: 'GET',
        url: '/internal/v2/connector/status/unknown-agent',
        headers: {
          'x-sapilume-contract-version': String(AGENT_CONNECTOR_CONTRACT_VERSION),
          'x-sapilume-connector-bootstrap': 'bootstrap-secret',
        },
      });
      expect(unknownAgent.statusCode).toBe(404);
      expect(unknownAgent.json()).toEqual({ error: { code: 'AGENT_CONNECTOR_UNAVAILABLE' } });
    } finally {
      await server.close();
    }
  });

  it('passes the HTTP request cancellation identity through the shared Context port', async () => {
    const controller = new AbortController();
    let deliveredSignal: AbortSignal | null = null;
    const port: AgentConnectorPort = {
      ...connector(),
      deliverContext: async (_request, _secret, signal) => {
        deliveredSignal = signal;
        return {
          contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
          outcome: 'EMPTY',
          contextText: 'No eligible cognition.',
          contextPackIdentity: 'pack-1',
          runId: 'run-1',
          exposureId: 'exposure-1',
          explanationSummary: { includedCount: 0, excludedCount: 0, truncated: false, reasonCodes: [] },
        };
      },
    };
    const server = app(port, () => controller.signal);
    try {
      const response = await server.inject({
        method: 'POST',
        url: '/internal/v2/connector/context',
        headers: headers(),
        payload: {
          agentType,
          surfaceId,
          connectorInstallationId,
          capabilityFingerprint,
          nativeSessionId: 'session-1',
          nativeTurnId: 'turn-1',
          taskText: 'Find the relevant context.',
          cwdHint: null,
        },
      });
      expect(response.statusCode).toBe(200);
      expect(deliveredSignal).toBe(controller.signal);
    } finally {
      await server.close();
    }
  });

  it('routes Context replay only to the registered Agent connector', async () => {
    let replayed: { request: unknown; secret: string | undefined } | null = null;
    const port: AgentConnectorPort = {
      ...connector(),
      replayContext: async (request, secret) => {
        replayed = { request, secret };
        return {
          contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
          outcome: 'REJECTED',
          contextText: null,
          contextPackIdentity: null,
          runId: null,
          exposureId: null,
          explanationSummary: null,
        };
      },
    };
    const server = app(port);
    try {
      const response = await server.inject({
        method: 'POST',
        url: '/internal/v2/connector/context/replay',
        headers: headers(),
        payload: {
          agentType,
          surfaceId,
          connectorInstallationId,
          capabilityFingerprint,
          nativeSessionId: 'session-1',
          nativeTurnId: 'turn-1',
          runId: 'run-1',
          exposureId: 'exposure-1',
        },
      });
      expect(response.statusCode).toBe(200);
      expect(replayed).toEqual({
        request: {
          agentType,
          surfaceId,
          connectorInstallationId,
          capabilityFingerprint,
          nativeSessionId: 'session-1',
          nativeTurnId: 'turn-1',
          runId: 'run-1',
          exposureId: 'exposure-1',
        },
        secret: 'binding-secret',
      });
    } finally {
      await server.close();
    }
  });
});
