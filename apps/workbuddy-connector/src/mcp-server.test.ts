import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, expect, it, vi } from 'vitest';
import { createWorkBuddyMcpServer, type WorkBuddyMcpPort } from './mcp.js';

const connections: Array<{ close(): Promise<void> }> = [];
afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.close()));
});
const input = { runId: 'synthetic-run', baseExposureId: 'synthetic-base', requestId: '9a85e60d-5941-49c3-9c18-cb227e282361', queryText: 'synthetic query' };
const meta = { 'workbuddy.ai/conversationId': 'synthetic-session', 'workbuddy.ai/requestId': 'synthetic-turn', future: 'accepted' };
async function fixture() {
  const core = {
    bootstrap: vi.fn(async () => ({ outcome: 'CONNECTED', bindingKeychainAccount: 'synthetic-binding' })),
    requestRunContext: vi.fn(async () => ({ outcome: 'PREPARED', exposureId: 'synthetic-next', contextText: 'SYNTHETIC-CONTEXT' })),
    status: vi.fn(async () => ({ state: 'CONNECTED' })),
  };
  const port = { client: core, installationId: 'synthetic-installation', bindingSecret: vi.fn(async () => 'synthetic-secret') } as unknown as WorkBuddyMcpPort;
  const withPort = vi.fn();
  const server = createWorkBuddyMcpServer(async (operation) => {
    withPort();
    return operation(port);
  });
  const client = new Client({ name: 'synthetic-acceptance', version: '1.0.0' });
  connections.push(client, server);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { core, port, withPort, client };
}
it('exposes connection status without bootstrapping a content-bearing Run', async () => {
  const { core, client } = await fixture();
  const result = await client.callTool({ name: 'sapilume_connection_status', arguments: {} });
  expect(result.content).toEqual([{ type: 'text', text: '{"state":"CONNECTED"}' }]);
  expect(core.status).toHaveBeenCalledWith('workbuddy');
  expect(core.bootstrap).not.toHaveBeenCalled();
});
it('delivers a nonempty tool result and binds the exact native identity from metadata', async () => {
  const { core, client } = await fixture();
  const result = await client.callTool({ name: 'request_run_context', arguments: input, _meta: meta });
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toEqual({ outcome: 'PREPARED', exposureId: 'synthetic-next', contextText: 'SYNTHETIC-CONTEXT' });
  expect(core.requestRunContext).toHaveBeenCalledWith(
    expect.objectContaining({ ...input, nativeBinding: { nativeSessionId: 'synthetic-session', nativeTurnId: 'synthetic-turn' } }),
    'synthetic-secret',
  );
});
it.each([
  { label: 'absent', metadata: undefined, code: 'WORKBUDDY_OBJECT_REQUIRED' },
  { label: 'empty', metadata: {}, code: 'WORKBUDDY_IDENTITY_INVALID' },
])('rejects $label native metadata before connecting to Core', async ({ metadata, code }) => {
  const { client, withPort } = await fixture();
  const result = await client.callTool({ name: 'request_run_context', arguments: input, ...(metadata === undefined ? {} : { _meta: metadata }) });
  expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: code }] });
  expect(withPort).not.toHaveBeenCalled();
});
it('rejects model-supplied native identity at the actual MCP schema boundary', async () => {
  const { client, withPort } = await fixture();
  const result = await client.callTool({ name: 'request_run_context', arguments: { ...input, nativeBinding: meta }, _meta: meta });
  expect(result.isError).toBe(true);
  expect(withPort).not.toHaveBeenCalled();
});
it('does not fetch Context when bootstrap has no active binding', async () => {
  const { client, core } = await fixture();
  core.bootstrap.mockResolvedValue({ outcome: 'UNAVAILABLE', bindingKeychainAccount: 'synthetic-binding' });
  const result = await client.callTool({ name: 'request_run_context', arguments: input, _meta: meta });
  expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: 'WORKBUDDY_MCP_NOT_CONNECTED' }] });
  expect(core.requestRunContext).not.toHaveBeenCalled();
});
it('does not expose unexpected transport error details to the model', async () => {
  const { client, core } = await fixture();
  core.requestRunContext.mockRejectedValue(new Error('synthetic private transport details'));
  const result = await client.callTool({ name: 'request_run_context', arguments: input, _meta: meta });
  expect(result).toMatchObject({ isError: true, content: [{ type: 'text', text: 'WORKBUDDY_MCP_REQUEST_FAILED' }] });
});
