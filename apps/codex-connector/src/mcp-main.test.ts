import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  CONNECTOR_CONTRACT_VERSION,
  type ConnectorCognitionCommandResponse,
  type ConnectorCognitionCommandStatusResponse,
  type ConnectorStatusResponse,
} from '@sapilume/contracts/connector-contract';
import { describe, expect, it } from 'vitest';
import { CoreClientError } from './core-client.js';
import { buildConnectorMcpServer, type ConnectorMcpHandlers } from './mcp-main.js';

function statusPayload(): ConnectorStatusResponse {
  return {
    contractVersion: CONNECTOR_CONTRACT_VERSION,
    agentType: 'codex',
    registration: { agentRegistrationId: 'reg-1', preference: 'enabled' },
    observed: {
      state: 'CONNECTING',
      reasonCode: 'CODEX_HOOK_TRUST_REQUIRED',
      cliVersion: '0.142.0',
      desktopVersion: null,
      ideExtensionDetected: false,
      pluginInstalled: true,
      pluginVersion: '0.1.0',
      mcpServerConfigured: true,
    },
    plugin: {
      marketplaceRegistered: true,
      installed: true,
      enabled: true,
      installedVersion: '0.1.0',
      mcpServerConfigured: true,
    },
    binding: 'active',
    sessionGeneration: 1,
  };
}

function handlers(overrides: Partial<ConnectorMcpHandlers> = {}): ConnectorMcpHandlers {
  return {
    connectorStatus: () => Promise.resolve(statusPayload()),
    cognitionCommand: () =>
      Promise.reject(new CoreClientError('AGENT_BINDING_SECRET_MISSING', 'no binding in this test')),
    cognitionCommandStatus: () =>
      Promise.reject(new CoreClientError('AGENT_BINDING_SECRET_MISSING', 'no binding in this test')),
    ...overrides,
  };
}

async function connectClient(server: ReturnType<typeof buildConnectorMcpServer>) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.0.0' });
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
      observed: { reasonCode: 'CODEX_HOOK_TRUST_REQUIRED' },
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

  it('lists exactly the three F1 tools and advertises every implemented cognition action', async () => {
    const server = buildConnectorMcpServer(handlers());
    const client = await connectClient(server);

    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toEqual([
      'connector_status',
      'cognition_command',
      'cognition_command_status',
    ]);
    const command = tools.tools.find((tool) => tool.name === 'cognition_command');
    expect(command?.description).toMatch(/CORRECT|FORGET|CHANGE_SCOPE/);
    const schema = JSON.stringify(command?.inputSchema ?? {});
    expect(schema).toContain('REMEMBER');
    expect(schema).toContain('DISTILL');
    expect(schema).toContain('CORRECT');
    expect(schema).toContain('FORGET');
    expect(schema).toContain('CHANGE_SCOPE');
  });

  it('runs a cognition_command call through the wired handler and returns its honest receipt', async () => {
    const seen: unknown[] = [];
    const response: ConnectorCognitionCommandResponse = {
      contractVersion: CONNECTOR_CONTRACT_VERSION,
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
        cwd: '/Users/test/work',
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
        requestedScope: undefined,
        scopeAgentRegistrationId: undefined,
        cwd: '/Users/test/work',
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

  it('forwards a direct scope change with its cognition target intact', async () => {
    const seen: unknown[] = [];
    const server = buildConnectorMcpServer(
      handlers({
        cognitionCommand: (input) => {
          seen.push(input);
          return Promise.resolve({
            contractVersion: CONNECTOR_CONTRACT_VERSION,
            outcome: 'FINAL',
            operationId: 'operation-scope',
            commandId: 'command-scope',
            finalResult: 'SAVED',
            cognitionId: 'cognition-1',
            detailCode: 'COGNITION_SCOPE_CHANGED',
            userAction: null,
          });
        },
      }),
    );
    const client = await connectClient(server);

    const result = await client.callTool({
      name: 'cognition_command',
      arguments: {
        operation: 'CHANGE_SCOPE',
        commandText: 'Use this across projects.',
        cognitionId: 'cognition-1',
        requestedScope: 'USER_GLOBAL',
      },
    });

    expect(result.structuredContent).toMatchObject({ finalResult: 'SAVED' });
    expect(seen).toEqual([
      {
        operation: 'CHANGE_SCOPE',
        commandText: 'Use this across projects.',
        evidenceRefs: undefined,
        exactQuote: undefined,
        cognitionId: 'cognition-1',
        requestedScope: 'USER_GLOBAL',
        scopeAgentRegistrationId: undefined,
        cwd: undefined,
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
    const status: ConnectorCognitionCommandStatusResponse = {
      contractVersion: CONNECTOR_CONTRACT_VERSION,
      outcome: 'FINAL',
      operationId: 'operation-1',
      commandId: 'command-1',
      finalResult: 'SAVED',
      cognitionId: 'cognition-1',
      detailCode: null,
      userAction: null,
    };
    const server = buildConnectorMcpServer(
      handlers({ cognitionCommandStatus: () => Promise.resolve(status) }),
    );
    const client = await connectClient(server);

    const result = await client.callTool({
      name: 'cognition_command_status',
      arguments: { operationId: 'operation-1' },
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ outcome: 'FINAL', finalResult: 'SAVED' });
  });
});
