import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  CONNECTOR_CONTRACT_VERSION,
  type ConnectorStatusResponse,
} from '@sapilume/contracts/connector-contract';
import { describe, expect, it } from 'vitest';
import { CoreClientError } from './core-client.js';
import { buildConnectorMcpServer } from './mcp-main.js';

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

async function connectClient(server: ReturnType<typeof buildConnectorMcpServer>) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return client;
}

describe('connector MCP bridge', () => {
  it('exposes connector_status as the only tool and returns the parsed status', async () => {
    const server = buildConnectorMcpServer(() => Promise.resolve(statusPayload()));
    const client = await connectClient(server);

    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toEqual(['connector_status']);

    const result = await client.callTool({ name: 'connector_status', arguments: {} });
    expect(result.structuredContent).toMatchObject({
      agentType: 'codex',
      observed: { reasonCode: 'CODEX_HOOK_TRUST_REQUIRED' },
    });
    expect(result.isError).toBeUndefined();
  });

  it('returns a typed error payload when the core is unreachable', async () => {
    const server = buildConnectorMcpServer(() =>
      Promise.reject(new CoreClientError('CORE_UNREACHABLE', 'core is down')),
    );
    const client = await connectClient(server);

    const result = await client.callTool({ name: 'connector_status', arguments: {} });
    expect(result.isError).toBe(true);
    const text = (result.content as Array<{ type: string; text: string }>)[0]?.text ?? '';
    expect(JSON.parse(text)).toMatchObject({ error: { code: 'CORE_UNREACHABLE' } });
  });
});
