import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CoreClientError } from '@sapilume/agent-connector-bridge/core-client';
import {
  AGENT_CONNECTOR_CONTRACT_VERSION,
  AgentConnectorCapabilityRequestSchema,
  type AgentConnectorCapabilityResponse,
  type AgentConnectorRunContextResponse,
  type AgentConnectorStatusResponse,
  agentConnectorCapabilityFingerprint,
} from '@sapilume/contracts/agent-connector-contract';
import {
  CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION,
  type CodexCognitionCommandResponse,
  type CodexCognitionCommandStatusResponse,
} from '@sapilume/contracts/codex-connector-extension-contract';
import { afterEach, describe, expect, it } from 'vitest';
import { buildConnectorMcpServer, type ConnectorMcpHandlers, RunContextToolInputSchema, runMcpMain } from './mcp-main.js';

const connections: Array<{ close(): Promise<void> }> = [];
const capabilityRequestId = '21212121-2121-4212-8212-212121212121';
const capabilityExecutionId = '22222222-2222-4222-8222-222222222222';
const capabilityProblemId = '23232323-2323-4232-8232-232323232323';
const capabilityCalls = [
  {
    name: 'run_capability',
    arguments: { runId: 'run-main-1', requestId: capabilityRequestId, problem: { kind: 'FROM_CURRENT_USER_TURN' }, inputRefs: [], method: 'AUTO' },
  },
  { name: 'capability_execution_status', arguments: { runId: 'run-main-1', target: { kind: 'EXECUTION', executionId: capabilityExecutionId } } },
  { name: 'cancel_capability_execution', arguments: { runId: 'run-main-1', target: { kind: 'REQUEST', requestId: capabilityRequestId }, expectedRevision: 1 } },
  {
    name: 'submit_capability_observation',
    arguments: {
      runId: 'run-main-1',
      requestId: capabilityRequestId,
      problemId: capabilityProblemId,
      executionId: capabilityExecutionId,
      requestRef: 'observation-1',
      expectedExecutionRevision: 1,
      expectedProblemRevision: 1,
      evidence: { kind: 'USER_EVIDENCE_REF', sourceRef: { sourceId: 'source-1', sourceRevisionId: 'revision-1', evidenceSpanId: 'span-1' } },
    },
  },
] as const;
const capabilityResponse = (outcome: AgentConnectorCapabilityResponse['outcome'], renderedText: string | null = null): AgentConnectorCapabilityResponse => ({
  contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
  outcome,
  detailCode: null,
  requestId: capabilityRequestId,
  executionId: capabilityExecutionId,
  problemId: capabilityProblemId,
  revision: 1,
  result: null,
  renderedText,
});

afterEach(async () => {
  const results = await Promise.allSettled(
    connections
      .splice(0)
      .reverse()
      .map(async (connection) => connection.close()),
  );
  const failures = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (failures.length > 0)
    throw new AggregateError(
      failures.map((result) => result.reason),
      'MCP fixture cleanup failed',
    );
});

function statusPayload(): AgentConnectorStatusResponse {
  return {
    contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
    agentType: 'codex',
    registration: { agentRegistrationId: 'reg-1', preference: 'enabled' },
    state: 'CONNECTING',
    reasonCode: 'CODEX_HOOK_TRUST_REQUIRED',
    binding: 'active',
    sessionGeneration: 1,
  };
}

function handlers(overrides: Partial<ConnectorMcpHandlers> = {}): ConnectorMcpHandlers {
  return {
    capability: () => Promise.reject(new CoreClientError('AGENT_BINDING_SECRET_MISSING', 'no binding in this test')),
    connectorStatus: () => Promise.resolve(statusPayload()),
    cognitionCommand: () => Promise.reject(new CoreClientError('AGENT_BINDING_SECRET_MISSING', 'no binding in this test')),
    cognitionCommandStatus: () => Promise.reject(new CoreClientError('AGENT_BINDING_SECRET_MISSING', 'no binding in this test')),
    requestRunContext: () => Promise.reject(new CoreClientError('AGENT_BINDING_SECRET_MISSING', 'no binding in this test')),
    ...overrides,
  };
}

async function connectClient(server: ReturnType<typeof buildConnectorMcpServer>) {
  if (process.platform === 'win32') connections.push(server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  if (process.platform === 'win32') connections.push(client);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

describe('connector MCP bridge', () => {
  it.each(['REJECTED', 'UNSUPPORTED'] as const)('reports a %s capability response as an MCP error while preserving its typed receipt', async (outcome) => {
    const response = capabilityResponse(outcome);
    const client = await connectClient(buildConnectorMcpServer(handlers({ capability: async () => response })));
    const result = await client.callTool(capabilityCalls[1]);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual(response);
    expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text)).toEqual(response);
  });

  it('rejects forged native identity and executable input before any capability handler runs', async () => {
    let calls = 0;
    const client = await connectClient(
      buildConnectorMcpServer(
        handlers({
          capability: async () => {
            calls++;
            return capabilityResponse('ACCEPTED');
          },
        }),
      ),
    );
    for (const extra of [
      { agentType: 'claude-code' },
      { connectorInstallationId: 'foreign-installation' },
      { capabilityFingerprint: 'forged' },
      { programSource: 'process.exit()' },
    ]) {
      expect(await client.callTool({ ...capabilityCalls[0], arguments: { ...capabilityCalls[0].arguments, ...extra } })).toMatchObject({ isError: true });
    }
    expect(calls).toBe(0);
  });

  it('preserves a capability transport failure as a typed MCP error', async () => {
    const client = await connectClient(buildConnectorMcpServer(handlers()));
    const result = await client.callTool(capabilityCalls[0]);
    expect(result.isError).toBe(true);
    expect(JSON.parse((result.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ error: { code: 'AGENT_BINDING_SECRET_MISSING' } });
  });
  it('exposes connector_status and returns the parsed status', async () => {
    const server = buildConnectorMcpServer(handlers());
    const client = await connectClient(server);

    const result = await client.callTool({ name: 'connector_status', arguments: {} });
    expect(result.structuredContent).toMatchObject({
      agentType: 'codex',
      reasonCode: 'CODEX_HOOK_TRUST_REQUIRED',
    });
    expect(result.isError).toBeUndefined();
  });

  it('returns a typed error payload when the core is unreachable', async () => {
    const server = buildConnectorMcpServer(
      handlers({
        connectorStatus: () => Promise.reject(new CoreClientError('CORE_UNREACHABLE', 'core is down')),
      }),
    );
    const client = await connectClient(server);

    const result = await client.callTool({ name: 'connector_status', arguments: {} });
    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ type: string; text: string }>)[0]?.text ?? '';
    expect(JSON.parse(text)).toMatchObject({ error: { code: 'CORE_UNREACHABLE' } });
  });

  it('normalizes an unexpected non-Error failure without leaking an untyped payload', async () => {
    const server = buildConnectorMcpServer(
      handlers({
        connectorStatus: () => Promise.reject('transport closed'),
      }),
    );
    const client = await connectClient(server);

    const result = await client.callTool({ name: 'connector_status', arguments: {} });
    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ type: string; text: string }>)[0]?.text ?? '';
    expect(JSON.parse(text)).toMatchObject({ error: { code: 'CORE_UNREACHABLE', message: 'transport closed' } });
  });

  it('lists the current connector tools and advertises the explicit Run target contract', async () => {
    const server = buildConnectorMcpServer(handlers());
    const client = await connectClient(server);

    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toEqual([
      'connector_status',
      'request_run_context',
      'cognition_command',
      'cognition_command_status',
      'run_capability',
      'capability_execution_status',
      'cancel_capability_execution',
      'submit_capability_observation',
    ]);
    expect(tools.tools.find((tool) => tool.name === 'run_capability')?.description).toContain('ACCEPTED confirms the request only');
    const requestContext = tools.tools.find((tool) => tool.name === 'request_run_context');
    expect(requestContext?.description).toMatch(/exact runId.*baseExposureId/i);
    expect(JSON.stringify(requestContext?.inputSchema ?? {})).toContain('queryText');
    const command = tools.tools.find((tool) => tool.name === 'cognition_command');
    expect(command?.description).toMatch(/correct.*forget/i);
    const schema = JSON.stringify(command?.inputSchema ?? {});
    expect(schema).toContain('REMEMBER');
    expect(schema).toContain('DISTILL');
    expect(schema).toContain('CORRECT');
    expect(schema).toContain('FORGET');
    expect(schema).not.toContain('CHANGE_SCOPE');
  });

  it('forwards one strict explicit Context request and rejects invalid Unicode scalar bounds before the handler', async () => {
    const seen: unknown[] = [];
    const response: AgentConnectorRunContextResponse = {
      contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
      outcome: 'EMPTY',
      contextText: '',
      contextPackIdentity: 'pack-refresh-1',
      runId: 'run-1',
      exposureId: 'exposure-2',
      explanationSummary: { includedCount: 0, excludedCount: 0, truncated: false, reasonCodes: [] },
      detailCode: null,
    };
    const server = buildConnectorMcpServer(
      handlers({
        requestRunContext: (input) => {
          seen.push(input);
          return Promise.resolve(response);
        },
      }),
    );
    const client = await connectClient(server);
    const input = {
      runId: 'run-1',
      baseExposureId: 'exposure-1',
      requestId: '92720911-ea70-418c-90b2-d37806b8a16e',
      queryText: '补充当前任务所需的约束',
    };

    await expect(client.callTool({ name: 'request_run_context', arguments: input })).resolves.toMatchObject({
      structuredContent: { runId: 'run-1', exposureId: 'exposure-2', outcome: 'EMPTY' },
    });
    expect(seen).toEqual([input]);
    await expect(
      client.callTool({ name: 'request_run_context', arguments: { ...input, requestId: 'b0b9ae42-4cbb-4645-b008-55fdd94fa686', queryText: '' } }),
    ).resolves.toMatchObject({ isError: true });
    await expect(
      client.callTool({
        name: 'request_run_context',
        arguments: { ...input, requestId: '31b67c6f-6063-4973-82c2-720e9f97deec', queryText: 'x'.repeat(4_001) },
      }),
    ).resolves.toMatchObject({ isError: true });
    expect(RunContextToolInputSchema.safeParse({ ...input, queryText: '\ud800' }).success).toBe(false);
    expect(seen).toHaveLength(1);
  });

  it('runs a cognition_command call through the wired handler and returns its honest receipt', async () => {
    const seen: unknown[] = [];
    const response: CodexCognitionCommandResponse = {
      extensionVersion: CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION,
      outcome: 'PROCESSING',
      operationId: 'operation-1',
      commandId: 'command-1',
      finalResult: null,
      cognitionId: null,
      detailCode: null,
      userAction: null,
    };
    const server = buildConnectorMcpServer(
      handlers({
        cognitionCommand: (input) => {
          seen.push(input);
          return Promise.resolve(response);
        },
      }),
    );
    const client = await connectClient(server);

    const result = await client.callTool({
      name: 'cognition_command',
      arguments: {
        operation: 'REMEMBER',
        commandText: '记住这段',
        exactQuote: 'unique-marker',
        cwdHint: '/Users/test/work',
        idempotencyKey: 'caller-key-1',
      },
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ outcome: 'PROCESSING' });
    expect(seen).toEqual([
      {
        operation: 'REMEMBER',
        commandText: '记住这段',
        evidenceRefs: undefined,
        exactQuote: 'unique-marker',
        cognitionId: undefined,
        cwdHint: '/Users/test/work',
        idempotencyKey: 'caller-key-1',
      },
    ]);
  });

  it('rejects an invalid command intent before the MCP handler runs', async () => {
    let calls = 0;
    const server = buildConnectorMcpServer(
      handlers({
        cognitionCommand: () => {
          calls += 1;
          return Promise.reject(new Error('unreachable'));
        },
      }),
    );
    const client = await connectClient(server);

    const result = await client.callTool({
      name: 'cognition_command',
      arguments: {
        operation: 'CORRECT',
        commandText: 'invalid direct command',
        evidenceRefs: ['span-1'],
      },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('Invalid arguments');
    expect(calls).toBe(0);
  });

  it('forwards a direct correction with its cognition target intact', async () => {
    const seen: unknown[] = [];
    const server = buildConnectorMcpServer(
      handlers({
        cognitionCommand: (input) => {
          seen.push(input);
          return Promise.resolve({
            extensionVersion: CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION,
            outcome: 'FINAL',
            operationId: 'operation-correct',
            commandId: 'command-correct',
            finalResult: 'SAVED',
            cognitionId: 'cognition-1',
            detailCode: 'COGNITION_CORRECTED',
            userAction: null,
          });
        },
      }),
    );
    const client = await connectClient(server);

    const result = await client.callTool({
      name: 'cognition_command',
      arguments: {
        operation: 'CORRECT',
        commandText: 'Use the corrected statement.',
        cognitionId: 'cognition-1',
      },
    });

    expect(result.structuredContent).toMatchObject({ finalResult: 'SAVED' });
    expect(seen).toEqual([
      {
        operation: 'CORRECT',
        commandText: 'Use the corrected statement.',
        evidenceRefs: undefined,
        exactQuote: undefined,
        cognitionId: 'cognition-1',
        cwdHint: undefined,
        idempotencyKey: undefined,
      },
    ]);
  });

  it('fails closed with a typed error when the Binding secret is unavailable', async () => {
    const server = buildConnectorMcpServer(handlers());
    const client = await connectClient(server);

    const result = await client.callTool({
      name: 'cognition_command',
      arguments: { operation: 'DISTILL', commandText: '提炼这段', exactQuote: 'x' },
    });
    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ type: string; text: string }>)[0]?.text ?? '';
    expect(JSON.parse(text)).toMatchObject({ error: { code: 'AGENT_BINDING_SECRET_MISSING' } });
  });

  it('returns the cognition operation status through the status tool', async () => {
    const status: CodexCognitionCommandStatusResponse = {
      extensionVersion: CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION,
      outcome: 'FINAL',
      operationId: 'operation-1',
      commandId: 'command-1',
      finalResult: 'SAVED',
      cognitionId: 'cognition-1',
      detailCode: null,
      userAction: null,
    };
    const server = buildConnectorMcpServer(handlers({ cognitionCommandStatus: () => Promise.resolve(status) }));
    const client = await connectClient(server);

    const result = await client.callTool({
      name: 'cognition_command_status',
      arguments: { operationId: 'operation-1' },
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ outcome: 'FINAL', finalResult: 'SAVED' });
  });

  it('tells the Agent how to recover from an exact quote below the owner minimum', async () => {
    const server = buildConnectorMcpServer(
      handlers({
        cognitionCommandStatus: () =>
          Promise.resolve({
            extensionVersion: CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION,
            outcome: 'FINAL',
            operationId: 'operation-short',
            commandId: 'command-short',
            finalResult: 'NEEDS_TARGET',
            cognitionId: null,
            detailCode: 'TARGET_QUOTE_TOO_SHORT',
            userAction: null,
          }),
      }),
    );
    const client = await connectClient(server);
    const result = await client.callTool({
      name: 'cognition_command_status',
      arguments: { operationId: 'operation-short' },
    });
    expect((result.content as Array<{ text: string }>)[0]?.text).toContain('at least 3 Unicode scalar values');
  });

  it('wires the production MCP handlers to the shared and Codex extension clients', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-codex-mcp-main-'));
    const dataDir = join(root, 'data');
    const codexHome = join(root, 'codex-home');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(codexHome, 'installation_id'), 'codex-installation-1\n');
    const requests: Array<{ path: string; body: unknown }> = [];
    const core = createServer((request, response) => {
      if (request.url === '/health/live') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ status: 'ok', runtimeId: 'runtime-1' }));
        return;
      }
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const path = request.url ?? '';
        const body = chunks.length === 0 ? null : (JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown);
        requests.push({ path, body });
        response.writeHead(200, { 'content-type': 'application/json' });
        if (path === '/internal/v2/connector/capability') {
          const input = AgentConnectorCapabilityRequestSchema.parse(body);
          const outcome = { RUN: 'WAITING_SOURCE', STATUS: 'STATUS', CANCEL: 'CANCELLED', OBSERVATION: 'OBSERVATION_ACCEPTED' } as const;
          response.end(JSON.stringify(capabilityResponse(outcome[input.tool], 'Synthetic native receipt')));
          return;
        }
        if (path === '/internal/v2/connector/status/codex') {
          response.end(JSON.stringify(statusPayload()));
          return;
        }
        if (path === '/internal/v2/agents/codex/cognition/command') {
          response.end(
            JSON.stringify({
              extensionVersion: CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION,
              outcome: 'PROCESSING',
              operationId: 'operation-main-1',
              commandId: 'command-main-1',
              finalResult: null,
              cognitionId: null,
              detailCode: null,
              userAction: null,
            }),
          );
          return;
        }
        if (path === '/internal/v2/connector/context/request') {
          response.end(
            JSON.stringify({
              contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
              outcome: 'PREPARED',
              contextText: 'supplemental context',
              contextPackIdentity: 'pack-main-refresh',
              runId: 'run-main-1',
              exposureId: 'exposure-main-2',
              explanationSummary: { includedCount: 1, excludedCount: 0, truncated: false, reasonCodes: [] },
              detailCode: null,
            }),
          );
          return;
        }
        response.end(
          JSON.stringify({
            extensionVersion: CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION,
            outcome: 'FINAL',
            operationId: 'operation-main-1',
            commandId: 'command-main-1',
            finalResult: 'SAVED',
            cognitionId: 'cognition-main-1',
            detailCode: null,
            userAction: null,
          }),
        );
      });
    });
    let client: Client | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        core.once('error', reject);
        core.listen(0, '127.0.0.1', () => {
          core.off('error', reject);
          resolve();
        });
      });
      const port = (core.address() as AddressInfo).port;
      writeFileSync(
        join(dataDir, 'control-center.runtime.json'),
        JSON.stringify({
          schemaVersion: 2,
          runtimeId: 'runtime-1',
          installationId: 'installation-1',
          bootstrapCredentialAccount: 'bootstrap-account-1',
          pid: process.pid,
          port,
          canonicalUrl: `http://sapilume-test.localhost:${port}/`,
          startedAtMs: Date.now(),
        }),
      );
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await runMcpMain({
        dataDir,
        codexHome,
        cwd: '/workspace/default',
        credentialReader: (service) => Promise.resolve(service.includes('agent-binding') ? 'binding-secret-long-enough' : 'bootstrap-credential-long-enough'),
        transport: serverTransport,
      });
      client = new Client({ name: 'run-main-test-client', version: '0.0.0' });
      await client.connect(clientTransport);

      await expect(client.callTool({ name: 'connector_status', arguments: {} })).resolves.toMatchObject({
        structuredContent: { agentType: 'codex' },
      });
      await expect(
        client.callTool({
          name: 'request_run_context',
          arguments: {
            runId: 'run-main-1',
            baseExposureId: 'exposure-main-1',
            requestId: '8defd49f-a9a4-4681-98dd-5b81317e7f48',
            queryText: 'need supplemental context',
          },
        }),
      ).resolves.toMatchObject({ structuredContent: { outcome: 'PREPARED', exposureId: 'exposure-main-2' } });
      await expect(
        client.callTool({
          name: 'cognition_command',
          arguments: { operation: 'REMEMBER', commandText: 'remember from main', evidenceRefs: ['span-1'] },
        }),
      ).resolves.toMatchObject({ structuredContent: { outcome: 'PROCESSING' } });
      await expect(
        client.callTool({
          name: 'cognition_command',
          arguments: {
            operation: 'CORRECT',
            commandText: 'correct from main',
            cognitionId: 'cognition-main-1',
            cwdHint: '/workspace/explicit',
            idempotencyKey: 'caller-key-main-1',
          },
        }),
      ).resolves.toMatchObject({ structuredContent: { outcome: 'PROCESSING' } });
      await expect(
        client.callTool({
          name: 'cognition_command',
          arguments: { operation: 'DISTILL', commandText: 'distill from main', exactQuote: 'exact source quote' },
        }),
      ).resolves.toMatchObject({ structuredContent: { outcome: 'PROCESSING' } });
      await expect(client.callTool({ name: 'cognition_command_status', arguments: { operationId: 'operation-main-1' } })).resolves.toMatchObject({
        structuredContent: { finalResult: 'SAVED' },
      });
      for (const call of capabilityCalls) {
        expect(await client.callTool(call)).toMatchObject({ content: [{ type: 'text', text: 'Synthetic native receipt' }], isError: false });
      }

      expect(requests.map((request) => request.path)).toEqual([
        '/internal/v2/connector/status/codex',
        '/internal/v2/connector/context/request',
        '/internal/v2/agents/codex/cognition/command',
        '/internal/v2/agents/codex/cognition/command',
        '/internal/v2/agents/codex/cognition/command',
        '/internal/v2/agents/codex/cognition/status',
        ...capabilityCalls.map(() => '/internal/v2/connector/capability'),
      ]);
      expect(requests.slice(6).map(({ body }) => body)).toEqual(
        capabilityCalls.map((call, index) => ({
          ...call.arguments,
          agentType: 'codex',
          surfaceId: 'tui',
          connectorInstallationId: 'codex-installation-1',
          capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'codex', surfaceId: 'tui' }),
          tool: ['RUN', 'STATUS', 'CANCEL', 'OBSERVATION'][index],
        })),
      );
      expect(requests[1]?.body).toMatchObject({
        agentType: 'codex',
        connectorInstallationId: 'codex-installation-1',
        runId: 'run-main-1',
        baseExposureId: 'exposure-main-1',
        queryText: 'need supplemental context',
      });
      expect(requests[2]?.body).toMatchObject({
        connectorInstallationId: 'codex-installation-1',
        evidenceRefs: ['span-1'],
        exactQuote: null,
        cognitionId: null,
        cwdHint: '/workspace/default',
      });
      expect(requests[3]?.body).toMatchObject({
        connectorInstallationId: 'codex-installation-1',
        evidenceRefs: null,
        exactQuote: null,
        cognitionId: 'cognition-main-1',
        cwdHint: '/workspace/explicit',
        idempotencyKey: 'caller-key-main-1',
      });
      expect(requests[4]?.body).toMatchObject({
        connectorInstallationId: 'codex-installation-1',
        evidenceRefs: null,
        exactQuote: 'exact source quote',
        cognitionId: null,
        cwdHint: '/workspace/default',
      });
    } finally {
      await client?.close();
      await new Promise<void>((resolve) => {
        core.close(() => resolve());
        core.closeAllConnections();
      });
      rmSync(root, { recursive: true, force: true });
    }
  });
});
