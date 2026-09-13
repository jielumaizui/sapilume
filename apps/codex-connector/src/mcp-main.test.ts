import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { AGENT_CONNECTOR_CONTRACT_VERSION, type AgentConnectorStatusResponse } from '@sapilume/contracts/agent-connector-contract';
import {
  CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION,
  type CodexCognitionCommandResponse,
  type CodexCognitionCommandStatusResponse,
} from '@sapilume/contracts/codex-connector-extension-contract';
import { afterEach, describe, expect, it } from 'vitest';
import { CoreClientError } from '@sapilume/agent-connector-bridge/core-client';
import { buildConnectorMcpServer, runMcpMain, type ConnectorMcpHandlers } from './mcp-main.js';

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

      expect(requests.map((request) => request.path)).toEqual([
        '/internal/v2/connector/status/codex',
        '/internal/v2/agents/codex/cognition/command',
        '/internal/v2/agents/codex/cognition/command',
        '/internal/v2/agents/codex/cognition/command',
        '/internal/v2/agents/codex/cognition/status',
      ]);
      expect(requests[1]?.body).toMatchObject({
        connectorInstallationId: 'codex-installation-1',
        evidenceRefs: ['span-1'],
        exactQuote: null,
        cognitionId: null,
        cwdHint: '/workspace/default',
      });
      expect(requests[2]?.body).toMatchObject({
        connectorInstallationId: 'codex-installation-1',
        evidenceRefs: null,
        exactQuote: null,
        cognitionId: 'cognition-main-1',
        cwdHint: '/workspace/explicit',
        idempotencyKey: 'caller-key-main-1',
      });
      expect(requests[3]?.body).toMatchObject({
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
