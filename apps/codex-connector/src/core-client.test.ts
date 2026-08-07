import { createServer, type Server } from 'node:http';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CONNECTOR_CONTRACT_VERSION } from '@sapilume/contracts/connector-contract';
import { CoreClient, CoreClientError, withCoreKickstart } from './core-client.js';

const TEST_CREDENTIAL = 'test-connector-credential-that-is-long-enough';

function statusPayload() {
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

describe('CoreClient', () => {
  let dir: string;
  let server: Server;
  let port: number;
  let lastRequestUrl: string | undefined;
  let healthRuntimeId: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-core-client-'));
    lastRequestUrl = undefined;
    healthRuntimeId = 'runtime-1';
    server = createServer((request, response) => {
      lastRequestUrl = request.url;
      if (request.url === '/health/live') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ status: 'ok', runtimeId: healthRuntimeId }));
        return;
      }
      if (request.url !== '/internal/v1/bootstrap/status') {
        response.writeHead(404).end(JSON.stringify({ error: { code: 'NOT_FOUND' } }));
        return;
      }
      if (request.headers['x-sapilume-connector-bootstrap'] !== TEST_CREDENTIAL) {
        response.writeHead(401).end(
          JSON.stringify({ error: { code: 'CONNECTOR_BOOTSTRAP_CREDENTIAL_INVALID' } }),
        );
        return;
      }
      if (request.headers['x-sapilume-contract-version'] !== String(CONNECTOR_CONTRACT_VERSION)) {
        response.writeHead(409).end(
          JSON.stringify({ error: { code: 'CONNECTOR_CONTRACT_VERSION_MISMATCH' } }),
        );
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(statusPayload()));
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    port = (server.address() as AddressInfo).port;

    writeFileSync(
      join(dir, 'control-center.runtime.json'),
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
  });

  afterEach(async () => {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    rmSync(dir, { recursive: true, force: true });
  });

  function clientWith(credential: string | null): Promise<CoreClient> {
    return CoreClient.connect({
      dataDir: dir,
      credentialReader: () => Promise.resolve(credential),
    });
  }

  it('fetches and parses the connector status through the guarded route', async () => {
    const credentialReads: Array<[string, string]> = [];
    const client = await CoreClient.connect({
      dataDir: dir,
      credentialReader: (service, account) => {
        credentialReads.push([service, account]);
        return Promise.resolve(TEST_CREDENTIAL);
      },
    });
    const status = await client.connectorStatus();
    expect(credentialReads).toEqual([
      ['com.sapilume.connector.bootstrap', 'bootstrap-account-1'],
    ]);
    expect(status.observed?.reasonCode).toBe('CODEX_HOOK_TRUST_REQUIRED');
    expect(status.registration?.preference).toBe('enabled');
  });

  it('surfaces credential rejection as a typed error', async () => {
    const client = await clientWith('wrong-credential-that-is-long-enough');
    await expect(client.connectorStatus()).rejects.toMatchObject({
      code: 'CONNECTOR_BOOTSTRAP_CREDENTIAL_INVALID',
    });
  });

  it('fails before any authenticated request when the credential is missing from the store', async () => {
    await expect(clientWith(null)).rejects.toMatchObject({
      code: 'CONNECTOR_BOOTSTRAP_CREDENTIAL_MISSING',
    });
  });

  it('fails with a typed error when the runtime descriptor is missing', async () => {
    rmSync(join(dir, 'control-center.runtime.json'));
    await expect(clientWith(TEST_CREDENTIAL)).rejects.toMatchObject({
      code: 'CORE_RUNTIME_DESCRIPTOR_MISSING',
    });
  });

  it('fails with a typed error when the descriptor points at a dead port', async () => {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    await expect(clientWith(TEST_CREDENTIAL)).rejects.toMatchObject({ code: 'CORE_UNREACHABLE' });
    // keep afterEach simple: replace the closed server with a dummy
    server = createServer();
  });

  it('does not read or send the bearer when a reused port has the wrong runtime identity', async () => {
    healthRuntimeId = 'unrelated-runtime';
    let credentialReads = 0;
    await expect(
      CoreClient.connect({
        dataDir: dir,
        credentialReader: () => {
          credentialReads += 1;
          return Promise.resolve(TEST_CREDENTIAL);
        },
      }),
    ).rejects.toMatchObject({ code: 'CORE_RUNTIME_IDENTITY_MISMATCH' });
    expect(credentialReads).toBe(0);
    expect(lastRequestUrl).toBe('/health/live');
  });

  it('never puts the credential into the request URL', async () => {
    const client = await clientWith(TEST_CREDENTIAL);
    await client.connectorStatus();
    expect(lastRequestUrl).toBe('/internal/v1/bootstrap/status');
    expect(lastRequestUrl).not.toContain(TEST_CREDENTIAL);
  });

  it('submits a cognition command over the Binding-authenticated route and parses the honest receipt', async () => {
    const bindingSecret = 'test-binding-secret-that-is-long-enough';
    const seen: Array<{ url: string; binding: string | undefined; body: unknown }> = [];
    server.removeAllListeners('request');
    server.on('request', (request, response) => {
      if (request.url === '/health/live') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ status: 'ok', runtimeId: healthRuntimeId }));
        return;
      }
      if (request.url === '/internal/v1/bootstrap/status') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(statusPayload()));
        return;
      }
      if (request.url === '/internal/v1/cognition/command') {
        const chunks: Buffer[] = [];
        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
          seen.push({
            url: request.url ?? '',
            binding: request.headers['x-sapilume-agent-binding'] as string | undefined,
            body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
          });
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              contractVersion: CONNECTOR_CONTRACT_VERSION,
              outcome: 'PROCESSING',
              operationId: 'operation-1',
              commandId: 'command-1',
              finalResult: null,
              cognitionId: null,
              detailCode: null,
              userAction: null,
            }),
          );
        });
        return;
      }
      response.writeHead(404).end(JSON.stringify({ error: { code: 'NOT_FOUND' } }));
    });
    const client = await clientWith(TEST_CREDENTIAL);

    const outcome = await client.cognitionCommand(
      {
        agentType: 'codex',
        codexInstallationId: 'codex-installation-1',
        operation: 'REMEMBER',
        commandText: '记住这段',
        evidenceRefs: ['span-1'],
        exactQuote: null,
        cognitionId: null,
        requestedScope: null,
        scopeAgentRegistrationId: null,
        projectHint: { cwd: '/Users/test/work' },
        idempotencyKey: 'caller-key-1',
        bridgeRequestId: 'bridge-1',
      },
      bindingSecret,
    );

    expect(outcome).toMatchObject({ outcome: 'PROCESSING', operationId: 'operation-1' });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.binding).toBe(bindingSecret);
    expect(seen[0]?.body).toMatchObject({
      operation: 'REMEMBER',
      evidenceRefs: ['span-1'],
      idempotencyKey: 'caller-key-1',
    });
  });

  it('queries the cognition operation status through the same Binding channel', async () => {
    const bindingSecret = 'test-binding-secret-that-is-long-enough';
    server.removeAllListeners('request');
    server.on('request', (request, response) => {
      if (request.url === '/health/live') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ status: 'ok', runtimeId: healthRuntimeId }));
        return;
      }
      if (request.url === '/internal/v1/bootstrap/status') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(statusPayload()));
        return;
      }
      if (request.url === '/internal/v1/cognition/status') {
        expect(request.headers['x-sapilume-agent-binding']).toBe(bindingSecret);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            contractVersion: CONNECTOR_CONTRACT_VERSION,
            outcome: 'FINAL',
            operationId: 'operation-1',
            commandId: 'command-1',
            finalResult: 'SAVED',
            cognitionId: 'cognition-1',
            detailCode: null,
            userAction: null,
          }),
        );
        return;
      }
      response.writeHead(404).end(JSON.stringify({ error: { code: 'NOT_FOUND' } }));
    });
    const client = await clientWith(TEST_CREDENTIAL);

    const status = await client.cognitionCommandStatus(
      {
        agentType: 'codex',
        codexInstallationId: 'codex-installation-1',
        operationId: 'operation-1',
      },
      bindingSecret,
    );

    expect(status).toMatchObject({ outcome: 'FINAL', finalResult: 'SAVED' });
  });

  it('maps a Binding rejection on the cognition route to a typed error', async () => {
    server.removeAllListeners('request');
    server.on('request', (request, response) => {
      if (request.url === '/health/live') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ status: 'ok', runtimeId: healthRuntimeId }));
        return;
      }
      response.writeHead(401).end(JSON.stringify({ error: { code: 'AGENT_BINDING_INVALID' } }));
    });
    const client = await clientWith(TEST_CREDENTIAL);
    await expect(
      client.cognitionCommandStatus(
        {
          agentType: 'codex',
          codexInstallationId: 'codex-installation-1',
          operationId: 'operation-1',
        },
        'wrong-binding-secret-that-is-long-enough',
      ),
    ).rejects.toMatchObject({ code: 'AGENT_BINDING_INVALID' });
  });

  it(
    'surfaces a malformed descriptor after kickstart instead of hiding it as a timeout',
    async () => {
      const binDir = join(dir, 'fake-launchctl-bin');
      mkdirSync(binDir);
      const plistPath = join(dir, 'com.sapilume.core.plist');
      writeFileSync(plistPath, '<plist/>');
      const launchctl = join(binDir, 'launchctl');
      writeFileSync(
        launchctl,
        `#!/bin/sh\nprintf '{"broken":' > ${JSON.stringify(join(dir, 'control-center.runtime.json'))}\n`,
      );
      chmodSync(launchctl, 0o755);
      const originalPath = process.env['PATH'];
      process.env['PATH'] = `${binDir}:${originalPath ?? ''}`;
      try {
        await expect(
          withCoreKickstart(
            {
              dataDir: dir,
              launchAgentPlistPath: plistPath,
            },
            () => Promise.reject(new CoreClientError('CORE_UNREACHABLE', 'not listening')),
          ),
        ).rejects.toMatchObject({ code: 'CORE_RUNTIME_DESCRIPTOR_INVALID' });
      } finally {
        process.env['PATH'] = originalPath;
      }
    },
    10_000,
  );
});
