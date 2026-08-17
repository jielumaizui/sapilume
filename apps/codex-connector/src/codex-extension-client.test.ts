import { describe, expect, it, vi } from 'vitest';
import {
  CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION,
  type CodexCognitionCommandRequest,
  type CodexCognitionCommandStatusRequest,
} from '@sapilume/contracts/codex-connector-extension-contract';
import { CodexExtensionClient } from './codex-extension-client.js';

interface ExtensionPostCore {
  extensionPost(...args: unknown[]): Promise<unknown>;
}

function clientFor(response: unknown): {
  readonly client: CodexExtensionClient;
  readonly extensionPost: ReturnType<typeof vi.fn>;
} {
  const extensionPost = vi.fn().mockResolvedValue(response);
  const Constructor = CodexExtensionClient as unknown as new (core: ExtensionPostCore) => CodexExtensionClient;
  return { client: new Constructor({ extensionPost }), extensionPost };
}

describe('Codex extension client', () => {
  it('posts a cognition command through the versioned binding surface', async () => {
    const request: CodexCognitionCommandRequest = {
      connectorInstallationId: 'installation-1',
      operation: 'REMEMBER',
      commandText: 'Remember this exact fact.',
      evidenceRefs: null,
      exactQuote: 'exact fact',
      cognitionId: null,
      cwdHint: '/workspace',
      idempotencyKey: 'caller-key-1',
      bridgeRequestId: 'bridge-request-1',
    };
    const { client, extensionPost } = clientFor({
      extensionVersion: CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION,
      outcome: 'PROCESSING',
      operationId: 'operation-1',
      commandId: 'command-1',
      finalResult: null,
      cognitionId: null,
      detailCode: null,
      userAction: null,
    });

    await expect(client.cognitionCommand(request, 'binding-secret')).resolves.toMatchObject({
      outcome: 'PROCESSING',
      operationId: 'operation-1',
    });
    expect(extensionPost).toHaveBeenCalledWith(
      '/internal/v2/agents/codex/cognition/command',
      request,
      { kind: 'binding', bindingSecret: 'binding-secret' },
      { name: 'x-sapilume-codex-extension-version', version: CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION },
    );
  });

  it('posts cognition status through the same versioned binding surface', async () => {
    const request: CodexCognitionCommandStatusRequest = {
      connectorInstallationId: 'installation-1',
      operationId: 'operation-1',
    };
    const { client, extensionPost } = clientFor({
      extensionVersion: CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION,
      outcome: 'FINAL',
      operationId: 'operation-1',
      commandId: 'command-1',
      finalResult: 'SAVED',
      cognitionId: 'cognition-1',
      detailCode: null,
      userAction: null,
    });

    await expect(client.cognitionCommandStatus(request, 'binding-secret')).resolves.toMatchObject({
      outcome: 'FINAL',
      finalResult: 'SAVED',
    });
    expect(extensionPost).toHaveBeenCalledWith(
      '/internal/v2/agents/codex/cognition/status',
      request,
      { kind: 'binding', bindingSecret: 'binding-secret' },
      { name: 'x-sapilume-codex-extension-version', version: CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION },
    );
  });
});
