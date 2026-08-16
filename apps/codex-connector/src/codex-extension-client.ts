import {
  AgentConnectorCoreClient,
  CoreClientError,
  defaultCredentialReader,
  defaultConnectorDataDir,
  type CredentialReader,
} from '@sapilume/agent-connector-bridge/core-client';
import {
  CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION,
  CodexCognitionCommandResponseSchema,
  CodexCognitionCommandStatusResponseSchema,
  CodexSessionEndWatchResponseSchema,
  type CodexCognitionCommandRequest,
  type CodexCognitionCommandResponse,
  type CodexCognitionCommandStatusRequest,
  type CodexCognitionCommandStatusResponse,
  type CodexSessionEndWatchRequest,
  type CodexSessionEndWatchResponse,
} from '@sapilume/contracts/codex-connector-extension-contract';

const EXTENSION_VERSION_HEADER = 'x-sapilume-codex-extension-version';

function parseResponse<T>(schema: {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}, value: unknown, message: string): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new CoreClientError('CORE_RESPONSE_INVALID', message);
  return parsed.data;
}

/**
 * Codex-only client facade. Runtime discovery, credential handling and HTTP
 * bounds remain owned by the shared bridge client.
 */
export class CodexExtensionClient {
  private constructor(private readonly core: AgentConnectorCoreClient) {}

  static async connect(options: {
    dataDir?: string | undefined;
    credentialReader?: CredentialReader | undefined;
  }): Promise<CodexExtensionClient> {
    return new CodexExtensionClient(await AgentConnectorCoreClient.connect({
      dataDir: options.dataDir,
      credentialReader: options.credentialReader ?? defaultCredentialReader(),
    }));
  }

  async watchSessionEnd(request: CodexSessionEndWatchRequest): Promise<CodexSessionEndWatchResponse> {
    return parseResponse(
      CodexSessionEndWatchResponseSchema,
      await this.core.extensionPost(
        '/internal/v2/agents/codex/session-end-watch',
        request,
        { kind: 'bootstrap' },
        { name: EXTENSION_VERSION_HEADER, version: CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION },
      ),
      'core Codex session-end watch response failed schema parse',
    );
  }

  async cognitionCommand(
    request: CodexCognitionCommandRequest,
    bindingSecret: string,
  ): Promise<CodexCognitionCommandResponse> {
    return parseResponse(
      CodexCognitionCommandResponseSchema,
      await this.core.extensionPost(
        '/internal/v2/agents/codex/cognition/command',
        request,
        { kind: 'binding', bindingSecret },
        { name: EXTENSION_VERSION_HEADER, version: CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION },
      ),
      'core Codex cognition command response failed schema parse',
    );
  }

  async cognitionCommandStatus(
    request: CodexCognitionCommandStatusRequest,
    bindingSecret: string,
  ): Promise<CodexCognitionCommandStatusResponse> {
    return parseResponse(
      CodexCognitionCommandStatusResponseSchema,
      await this.core.extensionPost(
        '/internal/v2/agents/codex/cognition/status',
        request,
        { kind: 'binding', bindingSecret },
        { name: EXTENSION_VERSION_HEADER, version: CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION },
      ),
      'core Codex cognition status response failed schema parse',
    );
  }
}

export {
  CoreClientError,
  defaultConnectorDataDir,
  defaultCredentialReader as readKeychainCredential,
  type CredentialReader,
};
