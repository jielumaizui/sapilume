import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  AgentConnectorCoreClient,
  CoreClientError,
  type CredentialReader,
  defaultConnectorDataDir,
  defaultCredentialReader,
  readConnectorRuntimeDescriptor,
} from '@sapilume/agent-connector-bridge/core-client';
import {
  AGENT_BINDING_CREDENTIAL_SERVICE,
  AgentConnectorCapabilityCancelRequestSchema,
  AgentConnectorCapabilityObservationRequestSchema,
  type AgentConnectorCapabilityRequest,
  type AgentConnectorCapabilityResponse,
  AgentConnectorCapabilityStatusRequestSchema,
  AgentConnectorRunCapabilityRequestSchema,
  AgentConnectorRunContextRequestSchema,
  type AgentConnectorRunContextResponse,
  type AgentConnectorStatusResponse,
  agentConnectorCapabilityFingerprint,
} from '@sapilume/contracts/agent-connector-contract';
import type { CodexCognitionCommandResponse, CodexCognitionCommandStatusResponse } from '@sapilume/contracts/codex-connector-extension-contract';
import {
  COGNITION_COMMAND_IDEMPOTENCY_KEY_MAX_CHARS,
  COGNITION_COMMAND_TARGET_REFS_MAX,
  COGNITION_COMMAND_TEXT_MAX_CHARS,
  CognitionCommandKindSchema,
  refineCognitionCommandIntent,
} from '@sapilume/contracts/cognition-command-contract';
import { installationAgentBindingCredentialAccountV2 } from '@sapilume/contracts/credential-account';
import { z } from 'zod';
import { CodexExtensionClient } from './codex-extension-client.js';
import { readCodexInstallationId } from './hook-main.js';

/** MCP envelope around the shared command intent; the Core remains the state owner. */
export const CognitionCommandToolInputSchema = z
  .object({
    operation: CognitionCommandKindSchema,
    commandText: z.string().min(1).max(COGNITION_COMMAND_TEXT_MAX_CHARS),
    evidenceRefs: z.array(z.string().min(1)).min(1).max(COGNITION_COMMAND_TARGET_REFS_MAX).optional(),
    exactQuote: z.string().min(1).max(COGNITION_COMMAND_TEXT_MAX_CHARS).optional(),
    cognitionId: z.string().min(1).optional(),
    cwdHint: z.string().min(1).optional(),
    idempotencyKey: z.string().min(1).max(COGNITION_COMMAND_IDEMPOTENCY_KEY_MAX_CHARS).optional(),
  })
  .strict()
  .superRefine((command, context) =>
    refineCognitionCommandIntent(
      {
        operation: command.operation,
        evidenceRefs: command.evidenceRefs ?? null,
        exactQuote: command.exactQuote ?? null,
        cognitionId: command.cognitionId ?? null,
      },
      context,
    ),
  );
export type CognitionCommandToolInput = z.infer<typeof CognitionCommandToolInputSchema>;

export const RunContextToolInputSchema = AgentConnectorRunContextRequestSchema.pick({
  runId: true,
  baseExposureId: true,
  requestId: true,
  queryText: true,
}).strict();
export type RunContextToolInput = z.infer<typeof RunContextToolInputSchema>;

const NativeToolIdentityOmit = { agentType: true, surfaceId: true, connectorInstallationId: true, capabilityFingerprint: true, tool: true } as const;
export const RunCapabilityToolInputSchema = AgentConnectorRunCapabilityRequestSchema.omit(NativeToolIdentityOmit);
export const CapabilityStatusToolInputSchema = AgentConnectorCapabilityStatusRequestSchema.omit(NativeToolIdentityOmit);
export const CapabilityCancelToolInputSchema = AgentConnectorCapabilityCancelRequestSchema.omit(NativeToolIdentityOmit);
export const CapabilityObservationToolInputSchema = AgentConnectorCapabilityObservationRequestSchema.omit(NativeToolIdentityOmit);
type NativeToolInput<T> = T extends unknown ? Omit<T, 'agentType' | 'surfaceId' | 'connectorInstallationId' | 'capabilityFingerprint'> : never;
export type CapabilityToolRequest = NativeToolInput<AgentConnectorCapabilityRequest>;

export interface ConnectorMcpHandlers {
  readonly capability: (input: CapabilityToolRequest) => Promise<AgentConnectorCapabilityResponse>;
  readonly connectorStatus: () => Promise<AgentConnectorStatusResponse>;
  readonly cognitionCommand: (input: CognitionCommandToolInput) => Promise<CodexCognitionCommandResponse>;
  readonly cognitionCommandStatus: (operationId: string) => Promise<CodexCognitionCommandStatusResponse>;
  readonly requestRunContext: (input: RunContextToolInput) => Promise<AgentConnectorRunContextResponse>;
}

function toolErrorPayload(error: unknown): {
  content: Array<{ type: 'text'; text: string }>;
  isError: true;
} {
  const code = error instanceof CoreClientError ? error.code : 'CORE_UNREACHABLE';
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [{ type: 'text' as const, text: JSON.stringify({ error: { code, message } }, null, 2) }],
    isError: true,
  };
}

function cognitionResponseText(response: CodexCognitionCommandResponse | CodexCognitionCommandStatusResponse): string {
  const receipt = JSON.stringify(response, null, 2);
  return response.detailCode === 'TARGET_QUOTE_TOO_SHORT' ? `${receipt}\n\nProvide an exact quote containing at least 3 Unicode scalar values.` : receipt;
}

export function buildConnectorMcpServer(handlers: ConnectorMcpHandlers): McpServer {
  const server = new McpServer({ name: 'sapilume', version: '0.1.0' });
  server.registerTool(
    'connector_status',
    {
      description: [
        'Show the Sapilume Codex connector state: registration, connection state, plugin/Hook/MCP capability,',
        'reason code and the preferred repair action. Contains no conversation content.',
      ].join(' '),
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
    'request_run_context',
    {
      description: [
        'Request one bounded supplemental Sapilume Context pack for an explicit Run.',
        'Use the exact runId and latest settled baseExposureId supplied by Sapilume; never guess a recent Run.',
      ].join(' '),
      inputSchema: RunContextToolInputSchema,
    },
    async (input) => {
      try {
        const response = await handlers.requestRunContext(input);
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
    'cognition_command',
    {
      description: [
        'Ask Sapilume to remember or distill specific content with evidenceRefs or one unique exactQuote.',
        'Correct or forget an existing cognition with cognitionId. Never guess a session or source.',
        'The result is an honest final receipt or a processing operation id to poll.',
      ].join(' '),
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
          cwdHint: input.cwdHint,
          idempotencyKey: input.idempotencyKey,
        });
        return {
          content: [{ type: 'text' as const, text: cognitionResponseText(response) }],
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
      description: 'Read the honest status of one cognition operation submitted with cognition_command: still processing, or its final result.',
      inputSchema: {
        operationId: z.string().min(1),
      },
    },
    async (input) => {
      try {
        const response = await handlers.cognitionCommandStatus(input.operationId);
        return {
          content: [{ type: 'text' as const, text: cognitionResponseText(response) }],
          structuredContent: response as unknown as Record<string, unknown>,
        };
      } catch (error) {
        return toolErrorPayload(error);
      }
    },
  );
  server.registerTool(
    'run_capability',
    {
      description:
        'Run a Sapilume analysis using the exact supplied Run and accepted evidence. ' +
        'ACCEPTED confirms the request only; any selected method is checked for applicability during execution. ' +
        'FROM_CURRENT_USER_TURN waits for original USER capture. No code, paths or shell are accepted.',
      inputSchema: RunCapabilityToolInputSchema,
    },
    async (input) => nativeToolResult(handlers, { ...input, tool: 'RUN' }),
  );
  server.registerTool(
    'capability_execution_status',
    {
      description:
        'Read a request or execution using a current legal Run. Results are generated analysis; execution success does not prove the user goal was satisfied.',
      inputSchema: CapabilityStatusToolInputSchema,
    },
    async (input) => nativeToolResult(handlers, { ...input, tool: 'STATUS' }),
  );
  server.registerTool(
    'cancel_capability_execution',
    {
      description: 'Cancel a waiting request or stop subsequent execution steps, with its exact current revision.',
      inputSchema: CapabilityCancelToolInputSchema,
    },
    async (input) => nativeToolResult(handlers, { ...input, tool: 'CANCEL' }),
  );
  server.registerTool(
    'submit_capability_observation',
    {
      description:
        'Submit accepted evidence for the exact observation request. USER evidence must belong to this native turn. ' +
        'Tool observations require real Source records; AGENT_REPORT stays unverified and cannot prove user success.',
      inputSchema: CapabilityObservationToolInputSchema,
    },
    async (input) => nativeToolResult(handlers, { ...input, tool: 'OBSERVATION' }),
  );
  return server;
}

async function nativeToolResult(handlers: ConnectorMcpHandlers, input: CapabilityToolRequest) {
  try {
    const response = await handlers.capability(input);
    return {
      content: [{ type: 'text' as const, text: response.renderedText ?? JSON.stringify(response) }],
      structuredContent: response as unknown as Record<string, unknown>,
      isError: response.outcome === 'REJECTED' || response.outcome === 'UNSUPPORTED',
    };
  } catch (error) {
    return toolErrorPayload(error);
  }
}

export interface McpBridgeEnvironment {
  readonly dataDir?: string | undefined;
  readonly codexHome?: string | undefined;
  readonly credentialReader?: CredentialReader | undefined;
  /** The bridge process cwd, used only as a relevance hint when a call omits it. */
  readonly cwd?: string | undefined;
  /** Test-owned transport; production always uses the official stdio transport. */
  readonly transport?: Transport | undefined;
}

export async function runMcpMain(environment?: McpBridgeEnvironment): Promise<void> {
  const dataDir = environment?.dataDir ?? process.env['SAPILUME_DATA_DIR'] ?? defaultConnectorDataDir();
  const codexHome = environment?.codexHome ?? process.env['CODEX_HOME'] ?? join(homedir(), '.codex');
  const credentialReader = environment?.credentialReader ?? defaultCredentialReader();

  const connectAgentClient = (): Promise<AgentConnectorCoreClient> => AgentConnectorCoreClient.connect({ dataDir, credentialReader });
  const connectExtensionClient = (): Promise<CodexExtensionClient> => CodexExtensionClient.connect({ dataDir, credentialReader });

  /**
   * Reads the Binding secret from the deterministic Keychain account of this
   * data directory. The account and secret never enter a response, log line,
   * CLI argument or environment variable; a missing or wrong secret fails
   * closed and points at repair.
   */
  const readBindingSecret = async (): Promise<string> => {
    const account = installationAgentBindingCredentialAccountV2(readConnectorRuntimeDescriptor(dataDir).installationId, 'codex');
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
      throw new CoreClientError('CODEX_INSTALLATION_IDENTITY_MISSING', 'codex installation identity is unavailable');
    }
    return codexInstallationId;
  };

  const server = buildConnectorMcpServer({
    capability: async (input) => {
      const client = await connectAgentClient();
      const bindingSecret = await readBindingSecret();
      return client.exchangeCapability(
        {
          agentType: 'codex',
          surfaceId: 'tui',
          connectorInstallationId: requireCodexInstallationId(),
          capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'codex', surfaceId: 'tui' }),
          ...input,
        },
        bindingSecret,
      );
    },
    connectorStatus: async () => {
      const client = await connectAgentClient();
      return client.status('codex');
    },
    cognitionCommand: async (input) => {
      const client = await connectExtensionClient();
      const codexInstallationId = requireCodexInstallationId();
      const bindingSecret = await readBindingSecret();
      return client.cognitionCommand(
        {
          connectorInstallationId: codexInstallationId,
          operation: input.operation,
          commandText: input.commandText,
          evidenceRefs: input.evidenceRefs === undefined ? null : [...input.evidenceRefs],
          exactQuote: input.exactQuote ?? null,
          cognitionId: input.cognitionId ?? null,
          cwdHint: input.cwdHint ?? environment?.cwd ?? process.cwd(),
          idempotencyKey: input.idempotencyKey ?? randomUUID(),
          bridgeRequestId: randomUUID(),
        },
        bindingSecret,
      );
    },
    cognitionCommandStatus: async (operationId) => {
      const client = await connectExtensionClient();
      const codexInstallationId = requireCodexInstallationId();
      const bindingSecret = await readBindingSecret();
      return client.cognitionCommandStatus(
        {
          connectorInstallationId: codexInstallationId,
          operationId,
        },
        bindingSecret,
      );
    },
    requestRunContext: async (input) => {
      const client = await connectAgentClient();
      const codexInstallationId = requireCodexInstallationId();
      const bindingSecret = await readBindingSecret();
      return client.requestRunContext(
        {
          agentType: 'codex',
          surfaceId: 'tui',
          capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'codex', surfaceId: 'tui' }),
          connectorInstallationId: codexInstallationId,
          ...input,
        },
        bindingSecret,
      );
    },
  });
  await server.connect(environment?.transport ?? new StdioServerTransport());
}
