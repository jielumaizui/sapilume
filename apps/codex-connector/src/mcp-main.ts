import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  AGENT_BINDING_CREDENTIAL_SERVICE,
  type ConnectorCognitionCommandResponse,
  type ConnectorCognitionCommandStatusResponse,
  type ConnectorStatusResponse,
} from '@sapilume/contracts/connector-contract';
import {
  COGNITION_COMMAND_IDEMPOTENCY_KEY_MAX_CHARS,
  COGNITION_COMMAND_TARGET_REFS_MAX,
  COGNITION_COMMAND_TEXT_MAX_CHARS,
  CognitionCommandKindSchema,
  CognitionCommandScopeSchema,
  refineCognitionCommandIntent,
} from '@sapilume/contracts/cognition-command-contract';
import { agentBindingCredentialAccount } from '@sapilume/contracts/credential-account';
import {
  CoreClient,
  CoreClientError,
  defaultConnectorDataDir,
  readKeychainCredential,
  type CredentialReader,
} from './core-client.js';
import { readCodexInstallationId } from './hook-main.js';

/** MCP envelope around the shared command intent; the Core remains the state owner. */
export const CognitionCommandToolInputSchema = z
  .object({
    operation: CognitionCommandKindSchema,
    commandText: z.string().min(1).max(COGNITION_COMMAND_TEXT_MAX_CHARS),
    evidenceRefs: z
      .array(z.string().min(1))
      .min(1)
      .max(COGNITION_COMMAND_TARGET_REFS_MAX)
      .optional(),
    exactQuote: z.string().min(1).max(COGNITION_COMMAND_TEXT_MAX_CHARS).optional(),
    cognitionId: z.string().min(1).optional(),
    requestedScope: CognitionCommandScopeSchema.optional(),
    scopeAgentRegistrationId: z.string().min(1).optional(),
    cwd: z.string().min(1).optional(),
    idempotencyKey: z
      .string()
      .min(1)
      .max(COGNITION_COMMAND_IDEMPOTENCY_KEY_MAX_CHARS)
      .optional(),
  })
  .strict()
  .superRefine((command, context) =>
    refineCognitionCommandIntent(
      {
        operation: command.operation,
        evidenceRefs: command.evidenceRefs ?? null,
        exactQuote: command.exactQuote ?? null,
        cognitionId: command.cognitionId ?? null,
        requestedScope: command.requestedScope ?? null,
        scopeAgentRegistrationId: command.scopeAgentRegistrationId ?? null,
        browserUserGlobalConfirmed: false,
      },
      context,
    ),
  );
export type CognitionCommandToolInput = z.infer<typeof CognitionCommandToolInputSchema>;

export interface ConnectorMcpHandlers {
  readonly connectorStatus: () => Promise<ConnectorStatusResponse>;
  readonly cognitionCommand: (
    input: CognitionCommandToolInput,
  ) => Promise<ConnectorCognitionCommandResponse>;
  readonly cognitionCommandStatus: (
    operationId: string,
  ) => Promise<ConnectorCognitionCommandStatusResponse>;
}

function toolErrorPayload(error: unknown): {
  content: Array<{ type: 'text'; text: string }>;
  isError: true;
} {
  const code = error instanceof CoreClientError ? error.code : 'CORE_UNREACHABLE';
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [
      { type: 'text' as const, text: JSON.stringify({ error: { code, message } }, null, 2) },
    ],
    isError: true,
  };
}

/**
 * The F1-10 MCP surface: `connector_status` (content-free) plus the explicit
 * cognition command tools. The cognition tools are a content surface: they
 * only ever use the Binding credential, never the bootstrap credential.
 * Direct actions target a supplied cognition id; they never guess a Source
 * or native session.
 */
export function buildConnectorMcpServer(handlers: ConnectorMcpHandlers): McpServer {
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
        const status = await handlers.connectorStatus();
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(status, null, 2) }],
          structuredContent: status,
        };
      } catch (error) {
        return toolErrorPayload(error);
      }
    },
  );
  server.registerTool(
    'cognition_command',
    {
      description:
        'Ask Sapilume to remember or distill specific content with evidenceRefs or one unique exactQuote. Correct, forget, or change the scope of an existing cognition with cognitionId; CHANGE_SCOPE also requires requestedScope (and scopeAgentRegistrationId for PROJECT_AGENT). Never guess a session or source. The result is an honest final receipt or a processing operation id to poll.',
      inputSchema: CognitionCommandToolInputSchema,
    },
    async (input) => {
      try {
        const response = await handlers.cognitionCommand({
          operation: input.operation,
          commandText: input.commandText,
          evidenceRefs: input.evidenceRefs,
          exactQuote: input.exactQuote,
          cognitionId: input.cognitionId,
          requestedScope: input.requestedScope,
          scopeAgentRegistrationId: input.scopeAgentRegistrationId,
          cwd: input.cwd,
          idempotencyKey: input.idempotencyKey,
        });
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(response, null, 2) }],
          structuredContent: response as unknown as Record<string, unknown>,
        };
      } catch (error) {
        return toolErrorPayload(error);
      }
    },
  );
  server.registerTool(
    'cognition_command_status',
    {
      description:
        'Read the honest status of one cognition operation submitted with cognition_command: still processing, or its final result.',
      inputSchema: {
        operationId: z.string().min(1),
      },
    },
    async (input) => {
      try {
        const response = await handlers.cognitionCommandStatus(input.operationId);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(response, null, 2) }],
          structuredContent: response as unknown as Record<string, unknown>,
        };
      } catch (error) {
        return toolErrorPayload(error);
      }
    },
  );
  return server;
}

export interface McpBridgeEnvironment {
  readonly dataDir?: string | undefined;
  readonly codexHome?: string | undefined;
  readonly credentialReader?: CredentialReader | undefined;
  /** The bridge process cwd, used as the Project hint when a call omits it. */
  readonly cwd?: string | undefined;
}

export async function runMcpMain(environment?: McpBridgeEnvironment): Promise<void> {
  const dataDir = environment?.dataDir ?? process.env['SAPILUME_DATA_DIR'] ?? defaultConnectorDataDir();
  const codexHome = environment?.codexHome ?? process.env['CODEX_HOME'] ?? join(homedir(), '.codex');
  const credentialReader = environment?.credentialReader ?? readKeychainCredential;

  const connectClient = (): Promise<CoreClient> =>
    CoreClient.connect({ dataDir, credentialReader });

  /**
   * Reads the Binding secret from the deterministic Keychain account of this
   * data directory. The account and secret never enter a response, log line,
   * CLI argument or environment variable; a missing or wrong secret fails
   * closed and points at repair.
   */
  const readBindingSecret = async (): Promise<string> => {
    const account = agentBindingCredentialAccount(dataDir, 'codex');
    const secret = await credentialReader(AGENT_BINDING_CREDENTIAL_SERVICE, account);
    if (secret === null) {
      throw new CoreClientError(
        'AGENT_BINDING_SECRET_MISSING',
        'the Agent Binding secret is missing from the secure store; run `sapilume repair` to rebind the Codex agent',
      );
    }
    return secret;
  };

  const requireCodexInstallationId = (): string => {
    const codexInstallationId = readCodexInstallationId(codexHome);
    if (codexInstallationId === null) {
      throw new CoreClientError(
        'CODEX_INSTALLATION_IDENTITY_MISSING',
        'codex installation identity is unavailable',
      );
    }
    return codexInstallationId;
  };

  const server = buildConnectorMcpServer({
    connectorStatus: async () => {
      const client = await connectClient();
      return client.connectorStatus();
    },
    cognitionCommand: async (input) => {
      const client = await connectClient();
      const codexInstallationId = requireCodexInstallationId();
      const bindingSecret = await readBindingSecret();
      return client.cognitionCommand(
        {
          agentType: 'codex',
          codexInstallationId,
          operation: input.operation,
          commandText: input.commandText,
          evidenceRefs: input.evidenceRefs === undefined ? null : [...input.evidenceRefs],
          exactQuote: input.exactQuote ?? null,
          cognitionId: input.cognitionId ?? null,
          requestedScope: input.requestedScope ?? null,
          scopeAgentRegistrationId: input.scopeAgentRegistrationId ?? null,
          projectHint: { cwd: input.cwd ?? environment?.cwd ?? process.cwd() },
          idempotencyKey: input.idempotencyKey ?? randomUUID(),
          bridgeRequestId: randomUUID(),
        },
        bindingSecret,
      );
    },
    cognitionCommandStatus: async (operationId) => {
      const client = await connectClient();
      const codexInstallationId = requireCodexInstallationId();
      const bindingSecret = await readBindingSecret();
      return client.cognitionCommandStatus(
        {
          agentType: 'codex',
          codexInstallationId,
          operationId,
        },
        bindingSecret,
      );
    },
  });
  await server.connect(new StdioServerTransport());
}
