import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { ConnectorStatusResponse } from '@sapilume/contracts/connector-contract';
import { CoreClient, CoreClientError } from './core-client.js';

/**
 * The F0 MCP surface: exactly one diagnostic tool. It works even when no
 * Binding exists yet, because it only uses the content-free bootstrap/status
 * channel; data tools arrive with their F1 consumers (detailed design §14).
 */
export function buildConnectorMcpServer(
  statusProvider: () => Promise<ConnectorStatusResponse>,
): McpServer {
  const server = new McpServer({ name: 'sapilume', version: '0.1.0' });
  server.registerTool(
    'connector_status',
    {
      description:
        'Show the Sapilume Codex connector state: registration, connection state, plugin/Hook/MCP capability, reason code and the preferred repair action. Contains no conversation content.',
      inputSchema: {},
    },
    async () => {
      try {
        const status = await statusProvider();
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(status, null, 2) }],
          structuredContent: status,
        };
      } catch (error) {
        const code =
          error instanceof CoreClientError ? error.code : 'CORE_UNREACHABLE';
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [
            { type: 'text' as const, text: JSON.stringify({ error: { code, message } }, null, 2) },
          ],
          isError: true,
        };
      }
    },
  );
  return server;
}

export async function runMcpMain(): Promise<void> {
  const server = buildConnectorMcpServer(async () => {
    const client = await CoreClient.connect({
      dataDir: process.env['SAPILUME_DATA_DIR'],
    });
    return client.connectorStatus();
  });
  await server.connect(new StdioServerTransport());
}
