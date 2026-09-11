import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AGENT_CONNECTOR_CONTRACT_VERSION, type AgentConnectorStatusResponse } from '@sapilume/contracts/agent-connector-contract';
import {
  CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION,
  type CodexCognitionCommandResponse,
  type CodexCognitionCommandStatusResponse,
} from '@sapilume/contracts/codex-connector-extension-contract';
import { afterEach, describe, expect, it } from 'vitest';
import { CoreClientError } from '@sapilume/agent-connector-bridge/core-client';
import { buildConnectorMcpServer, type ConnectorMcpHandlers } from './mcp-main.js';

const connections: Array<{ close(): Promise<void> }> = [];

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
    connectorStatus: () => Promise.resolve(statusPayload()),
    cognitionCommand: () => Promise.reject(new CoreClientError('AGENT_BINDING_SECRET_MISSING', 'no binding in this test')),
    cognitionCommandStatus: () => Promise.reject(new CoreClientError('AGENT_BINDING_SECRET_MISSING', 'no binding in this test')),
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

  it('lists exactly the three connector tools and advertises every implemented cognition action', async () => {
    const server = buildConnectorMcpServer(handlers());
    const client = await connectClient(server);

    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toEqual(['connector_status', 'cognition_command', 'cognition_command_status']);
    const command = tools.tools.find((tool) => tool.name === 'cognition_command');
    expect(command?.description).toMatch(/correct.*forget/i);
    const schema = JSON.stringify(command?.inputSchema ?? {});
    expect(schema).toContain('REMEMBER');
    expect(schema).toContain('DISTILL');
    expect(schema).toContain('CORRECT');
    expect(schema).toContain('FORGET');
    expect(schema).not.toContain('CHANGE_SCOPE');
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
});
