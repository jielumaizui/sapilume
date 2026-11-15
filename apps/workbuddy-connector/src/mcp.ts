import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AgentConnectorCoreClient } from '@sapilume/agent-connector-bridge/core-client';
import { nativeRecord, nativeString, WorkBuddyProtocolError } from '@sapilume/agent-connector-bridge/workbuddy-native';
import { AgentConnectorRunContextRequestSchema } from '@sapilume/contracts/agent-connector-contract';
import { WORKBUDDY_IDENTITY } from './hook.js';

export const WorkBuddyRunContextInput = AgentConnectorRunContextRequestSchema.pick({
  runId: true,
  baseExposureId: true,
  requestId: true,
  queryText: true,
}).strict();

export function workBuddyMcpIdentity(meta: unknown) {
  const value = nativeRecord(meta);
  return { nativeSessionId: nativeString(value['workbuddy.ai/conversationId']), nativeTurnId: nativeString(value['workbuddy.ai/requestId']) };
}

export interface WorkBuddyMcpPort {
  readonly client: Pick<AgentConnectorCoreClient, 'bootstrap' | 'requestRunContext' | 'status'>;
  readonly installationId: string;
  readonly bindingSecret: (account: string) => Promise<string>;
}

/** Model-supplied control IDs are accepted only after Core validates the exact native tuple. */
export async function requestWorkBuddyContext(input: unknown, meta: unknown, port: WorkBuddyMcpPort) {
  const args = WorkBuddyRunContextInput.parse(input);
  const native = workBuddyMcpIdentity(meta);
  const identity = { ...WORKBUDDY_IDENTITY, connectorInstallationId: port.installationId };
  const boot = await port.client.bootstrap({ ...identity, nativeSessionId: native.nativeSessionId, lifecycleSource: null });
  if (boot.outcome !== 'CONNECTED' || boot.bindingKeychainAccount === null) throw new WorkBuddyProtocolError('WORKBUDDY_MCP_NOT_CONNECTED');
  const secret = await port.bindingSecret(boot.bindingKeychainAccount);
  return port.client.requestRunContext({ ...identity, ...args, nativeBinding: native }, secret);
}

export function createWorkBuddyMcpServer(withPort: <T>(operation: (port: WorkBuddyMcpPort) => Promise<T>) => Promise<T>) {
  const server = new McpServer({ name: 'sapilume-workbuddy', version: '1.0.0' });
  server.registerTool(
    'sapilume_connection_status',
    {
      description: 'Read the Sapilume connection state without reading conversations or granting data use.',
      inputSchema: {},
    },
    async () => {
      const result = await withPort((port) => port.client.status('workbuddy'));
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    },
  );
  server.registerTool(
    'request_run_context',
    {
      description:
        'Refresh Context for this native turn. Use the Sapilume runId, latest exposureId as baseExposureId, a new request UUID and query. Never guess Run IDs.',
      inputSchema: WorkBuddyRunContextInput,
    },
    async (input, extra) => {
      try {
        // Check identity before connecting; model arguments cannot supply or replace it.
        workBuddyMcpIdentity(extra._meta);
        const result = await withPort((port) => requestWorkBuddyContext(input, extra._meta, port));
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: { ...result } };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: error instanceof WorkBuddyProtocolError ? error.code : 'WORKBUDDY_MCP_REQUEST_FAILED' }] };
      }
    },
  );
  return server;
}
