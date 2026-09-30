import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AGENT_BINDING_CREDENTIAL_SERVICE,
  AGENT_CONNECTOR_CONTRACT_VERSION,
  AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES,
  AGENT_CONNECTOR_NATIVE_IDENTIFIER_MAX_LENGTH,
} from '@sapilume/contracts/agent-connector-contract';
import { HERMES_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/hermes-connector-extension-contract';
import { PLATFORM_DIAGNOSTICS_FILENAME } from '@sapilume/contracts/runtime-descriptor';
import type { AgentConnectorCoreClient } from '@sapilume/agent-connector-bridge/core-client';
import { afterEach, describe, expect, it } from 'vitest';
import { executeHermesBridgeRequest, reportHermesContextHandoff, type HermesBridgeEnvironment } from './bridge.js';

async function bridgeResponse(raw: unknown, environment?: HermesBridgeEnvironment): Promise<Record<string, unknown>> {
  return (await executeHermesBridgeRequest(raw, environment)).response;
}

const roots: string[] = [];
const servers: Server[] = [];
function root(): string {
  const value = mkdtempSync(join(tmpdir(), 'sapilume-hermes-bridge-'));
  roots.push(value);
  return value;
}
afterEach(async () => {
  if (process.platform === 'win32') {
    const failures: unknown[] = [];
    for (const server of servers.splice(0).reverse()) {
      try {
        if (server.listening) {
          await new Promise<void>((resolveClose, rejectClose) => {
            server.close((error) => (error ? rejectClose(error) : resolveClose()));
            server.closeAllConnections();
          });
        }
      } catch (error) {
        failures.push(error);
      }
    }
    for (const root of roots.splice(0).reverse()) {
      try {
        rmSync(root, { recursive: true, force: true });
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'Hermes bridge fixture cleanup failed');
    return;
  }
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('Hermes bridge request boundary', () => {
  it('persists a content-free diagnostic and rejects when a context handoff report fails', async () => {
    const dataDir = root();
    const markers: unknown[] = [];
    const client = {
      reportContextHandoff: () => Promise.reject(new Error('private transport detail')),
    } as unknown as AgentConnectorCoreClient;

    await expect(
      reportHermesContextHandoff(
        {
          client,
          bindingSecret: 'binding-secret-long-enough',
          connectorInstallationId: '8a5827d6-d759-43c5-93be-6e833ed0edbd',
          dataDir,
          gapWriter: (_path, marker) => {
            markers.push(marker);
            return true;
          },
          nativeSessionId: 'private-native-session',
          nativeTurnId: 'private-native-turn',
          runId: 'run-1',
          exposureId: 'exposure-1',
        },
        'REPORTED',
      ),
    ).rejects.toThrow('private transport detail');
    expect(markers).toEqual([
      expect.objectContaining({
        eventKind: 'CONTEXT_HANDOFF_REPORT',
        errorCode: 'HERMES_CONTEXT_HANDOFF_REPORT_FAILED',
      }),
    ]);
    expect(JSON.stringify(markers)).not.toMatch(/private-native-session|private-native-turn|private transport detail/u);
  });

  it('rejects relative paths, unsafe native identities, and UTF-8 payloads that exceed the shared wire contract', async () => {
    const dataDir = root();
    const idPath = join(dataDir, HERMES_INSTALLATION_ID_FILENAME);
    writeFileSync(idPath, '8a5827d6-d759-43c5-93be-6e833ed0edbd\n');
    await expect(
      bridgeResponse({
        action: 'gap',
        data_dir: 'relative',
        installation_id_path: idPath,
        native_session_id: 's',
        error_code: 'BAD',
      }),
    ).resolves.toEqual({ ok: false, error_code: 'HERMES_BRIDGE_REQUEST_INVALID' });
    await expect(
      bridgeResponse({
        action: 'user-turn',
        data_dir: dataDir,
        installation_id_path: idPath,
        native_session_id: '-bad',
        native_turn_id: 't',
        payload: 'x',
      }),
    ).resolves.toEqual({ ok: false, error_code: 'HERMES_BRIDGE_REQUEST_INVALID' });
    await expect(
      bridgeResponse({
        action: 'assistant-turn',
        data_dir: dataDir,
        installation_id_path: idPath,
        native_session_id: 's',
        native_turn_id: 't',
        payload: '界'.repeat(AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES),
      }),
    ).resolves.toEqual({ ok: false, error_code: 'HERMES_BRIDGE_REQUEST_INVALID' });
    await expect(
      bridgeResponse({
        action: 'gap',
        data_dir: dataDir,
        installation_id_path: idPath,
        native_session_id: 'x'.repeat(AGENT_CONNECTOR_NATIVE_IDENTIFIER_MAX_LENGTH + 1),
        error_code: 'BAD',
      }),
    ).resolves.toEqual({ ok: false, error_code: 'HERMES_BRIDGE_REQUEST_INVALID' });
  });

  it('records only an explicit bounded gap when the host reports callback loss', async () => {
    const dataDir = root();
    mkdirSync(dataDir, { recursive: true });
    const result = await bridgeResponse({
      action: 'gap',
      data_dir: dataDir,
      installation_id_path: join(dataDir, HERMES_INSTALLATION_ID_FILENAME),
      native_session_id: 'native-session-1',
      error_code: 'HERMES_PENDING_TURN_CAPACITY_REACHED',
    });
    expect(result).toEqual({ ok: true });
    const diagnostic = readFileSync(join(dataDir, PLATFORM_DIAGNOSTICS_FILENAME), 'utf8');
    expect(diagnostic).toContain('HERMES_PENDING_TURN_CAPACITY_REACHED');
    expect(diagnostic).not.toContain('installation_id_path');
  });

  it('returns a deterministic failure when an explicit gap marker cannot be persisted', async () => {
    const dataDir = root();
    const result = await bridgeResponse(
      {
        action: 'gap',
        data_dir: dataDir,
        installation_id_path: join(dataDir, HERMES_INSTALLATION_ID_FILENAME),
        native_session_id: 'native-session-1',
        error_code: 'HERMES_PENDING_TURN_CAPACITY_REACHED',
      },
      { bridgeRequestId: () => 'unused', gapWriter: () => false },
    );

    expect(result).toEqual({ ok: false, error_code: 'HERMES_GAP_MARKER_PERSIST_FAILED' });
    expect(JSON.stringify(result)).not.toMatch(/native-session-1|installation_id_path/u);
  });

  it('fails a rejected event when its fallback gap marker cannot be persisted', async () => {
    const dataDir = root();
    mkdirSync(dataDir, { recursive: true });
    const installationIdPath = join(dataDir, HERMES_INSTALLATION_ID_FILENAME);
    writeFileSync(installationIdPath, '8a5827d6-d759-43c5-93be-6e833ed0edbd\n');
    const paths: string[] = [];
    const server = createServer((request, response) => {
      paths.push(request.url ?? '');
      request.resume();
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'application/json' });
        if (request.url === '/health/live') {
          response.end(JSON.stringify({ status: 'ok', runtimeId: 'runtime-1' }));
        } else if (request.url === '/internal/v2/connector/bootstrap') {
          response.end(
            JSON.stringify({
              contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
              outcome: 'CONNECTED',
              reasonCode: null,
              bindingKeychainAccount: 'binding-account',
              sessionGeneration: 1,
              preference: 'enabled',
            }),
          );
        } else if (request.url === '/internal/v2/connector/preflight') {
          response.end(
            JSON.stringify({
              contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
              outcome: 'ELIGIBLE',
              captureEligible: true,
              contextEligible: false,
              captureGeneration: 1,
              contextGeneration: null,
              deletionGeneration: 0,
              userAction: null,
            }),
          );
        } else if (request.url === '/internal/v2/connector/run-boundary') {
          response.end(
            JSON.stringify({
              contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
              outcome: 'RECORDED',
              runId: 'run-1',
              state: 'OPEN',
            }),
          );
        } else {
          response.end(
            JSON.stringify({
              contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
              outcome: 'CAPTURE_BACKPRESSURE',
              inboxId: null,
              stopCycle: null,
            }),
          );
        }
      });
    });
    servers.push(server);
    await new Promise<void>((resolveListen, rejectListen) => {
      if (process.platform === 'win32') server.once('error', rejectListen);
      server.listen(0, '127.0.0.1', () => {
        if (process.platform === 'win32') server.off('error', rejectListen);
        resolveListen();
      });
    });
    const port = (server.address() as AddressInfo).port;
    writeFileSync(
      join(dataDir, 'control-center.runtime.json'),
      JSON.stringify({
        schemaVersion: 2,
        runtimeId: 'runtime-1',
        installationId: 'installation-1',
        bootstrapCredentialAccount: 'bootstrap-account',
        pid: process.pid,
        port,
        canonicalUrl: `http://sapilume-test.localhost:${port}/`,
        startedAtMs: Date.now(),
      }),
    );

    const result = await bridgeResponse(
      {
        action: 'user-turn',
        data_dir: dataDir,
        installation_id_path: installationIdPath,
        native_session_id: 'native-session-1',
        native_turn_id: 'native-turn-1',
        payload: 'private Hermes prompt',
      },
      {
        credentialReader: (service) =>
          Promise.resolve(service === AGENT_BINDING_CREDENTIAL_SERVICE ? 'binding-secret-long-enough' : 'bootstrap-credential-long-enough'),
        bridgeRequestId: () => 'bridge-request-1',
        gapWriter: () => false,
      },
    );

    expect(result).toEqual({ ok: false, error_code: 'HERMES_GAP_MARKER_PERSIST_FAILED' });
    expect(paths.filter((path) => path === '/internal/v2/connector/events')).toHaveLength(1);
    expect(JSON.stringify(result)).not.toMatch(/native-session-1|native-turn-1|private Hermes prompt/u);
  });

  it.each(['context', 'events'] as const)('keeps the other user-turn use active when %s delivery fails', async (failingPath) => {
    const dataDir = root();
    const installationIdPath = join(dataDir, HERMES_INSTALLATION_ID_FILENAME);
    writeFileSync(installationIdPath, '8a5827d6-d759-43c5-93be-6e833ed0edbd\n');
    const paths: string[] = [];
    const server = createServer((request, response) => {
      paths.push(request.url ?? '');
      request.resume();
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'application/json' });
        if (request.url === '/health/live') response.end(JSON.stringify({ status: 'ok', runtimeId: 'runtime-1' }));
        else if (request.url === '/internal/v2/connector/bootstrap') {
          response.end(
            JSON.stringify({
              contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
              outcome: 'CONNECTED',
              reasonCode: null,
              bindingKeychainAccount: 'binding-account',
              sessionGeneration: 1,
              preference: 'enabled',
            }),
          );
        } else if (request.url === '/internal/v2/connector/preflight') {
          response.end(
            JSON.stringify({
              contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
              outcome: 'ELIGIBLE',
              captureEligible: true,
              contextEligible: true,
              captureGeneration: 1,
              contextGeneration: 1,
              deletionGeneration: 0,
              userAction: null,
            }),
          );
        } else if (request.url === '/internal/v2/connector/run-boundary') {
          response.end(JSON.stringify({ contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION, outcome: 'RECORDED', runId: 'run-1', state: 'OPEN' }));
        } else if (request.url === '/internal/v2/connector/context') {
          response.end(
            failingPath === 'context'
              ? '{}'
              : JSON.stringify({
                  contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
                  outcome: 'PREPARED',
                  contextText: 'frozen Hermes Context',
                  contextPackIdentity: 'pack-1',
                  runId: 'run-1',
                  exposureId: 'exposure-1',
                  explanationSummary: { includedCount: 1, excludedCount: 0, truncated: false, reasonCodes: ['INCLUDED'] },
                }),
          );
        } else if (request.url === '/internal/v2/connector/events') {
          response.end(
            failingPath === 'events'
              ? '{}'
              : JSON.stringify({
                  contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
                  outcome: 'ACCEPTED',
                  inboxId: 'inbox-1',
                  stopCycle: null,
                }),
          );
        } else response.writeHead(404).end();
      });
    });
    servers.push(server);
    await new Promise<void>((resolveListen, rejectListen) => {
      if (process.platform === 'win32') server.once('error', rejectListen);
      server.listen(0, '127.0.0.1', () => {
        if (process.platform === 'win32') server.off('error', rejectListen);
        resolveListen();
      });
    });
    const port = (server.address() as AddressInfo).port;
    writeFileSync(
      join(dataDir, 'control-center.runtime.json'),
      JSON.stringify({
        schemaVersion: 2,
        runtimeId: 'runtime-1',
        installationId: 'installation-1',
        bootstrapCredentialAccount: 'bootstrap-account',
        pid: process.pid,
        port,
        canonicalUrl: `http://sapilume-test.localhost:${port}/`,
        startedAtMs: Date.now(),
      }),
    );
    const markers: unknown[] = [];

    const result = await executeHermesBridgeRequest(
      {
        action: 'user-turn',
        data_dir: dataDir,
        installation_id_path: installationIdPath,
        native_session_id: 'native-session-1',
        native_turn_id: 'native-turn-1',
        payload: 'private Hermes prompt',
      },
      {
        credentialReader: (service) =>
          Promise.resolve(service === AGENT_BINDING_CREDENTIAL_SERVICE ? 'binding-secret-long-enough' : 'bootstrap-credential-long-enough'),
        bridgeRequestId: () => 'bridge-request-1',
        gapWriter: (_path, marker) => {
          markers.push(marker);
          return true;
        },
      },
    );

    expect(paths).toContain(failingPath === 'context' ? '/internal/v2/connector/events' : '/internal/v2/connector/context');
    expect(result.response).toEqual({ ok: true, context_text: failingPath === 'events' ? 'frozen Hermes Context' : null });
    expect(result.handoff).toEqual(
      failingPath === 'events'
        ? expect.objectContaining({ nativeSessionId: 'native-session-1', nativeTurnId: 'native-turn-1', runId: 'run-1', exposureId: 'exposure-1' })
        : null,
    );
    expect(markers).toEqual([expect.objectContaining({ eventKind: 'USER_PROMPT_SUBMITTED', errorCode: 'CORE_RESPONSE_INVALID' })]);
    expect(JSON.stringify(markers)).not.toContain('private Hermes prompt');
  });

  it('rejects a conflicting connector installation identity before content ingress and records one content-free binding gap', async () => {
    const dataDir = root();
    const installationIdPath = join(dataDir, HERMES_INSTALLATION_ID_FILENAME);
    writeFileSync(installationIdPath, '8a5827d6-d759-43c5-93be-6e833ed0edbd\n');
    const paths: string[] = [];
    const server = createServer((request, response) => {
      paths.push(request.url ?? '');
      request.resume();
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          request.url === '/health/live'
            ? JSON.stringify({ status: 'ok', runtimeId: 'runtime-1' })
            : JSON.stringify({
                contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
                outcome: 'REBIND_REQUIRED',
                reasonCode: 'BINDING_CONFLICT',
                bindingKeychainAccount: null,
                sessionGeneration: null,
                preference: 'enabled',
              }),
        );
      });
    });
    servers.push(server);
    await new Promise<void>((resolveListen, rejectListen) => {
      if (process.platform === 'win32') server.once('error', rejectListen);
      server.listen(0, '127.0.0.1', () => {
        if (process.platform === 'win32') server.off('error', rejectListen);
        resolveListen();
      });
    });
    const port = (server.address() as AddressInfo).port;
    writeFileSync(
      join(dataDir, 'control-center.runtime.json'),
      JSON.stringify({
        schemaVersion: 2,
        runtimeId: 'runtime-1',
        installationId: 'installation-1',
        bootstrapCredentialAccount: 'bootstrap-account',
        pid: process.pid,
        port,
        canonicalUrl: `http://sapilume-test.localhost:${port}/`,
        startedAtMs: Date.now(),
      }),
    );
    const markers: unknown[] = [];

    const result = await bridgeResponse(
      {
        action: 'user-turn',
        data_dir: dataDir,
        installation_id_path: installationIdPath,
        native_session_id: 'native-session-conflict',
        native_turn_id: 'native-turn-conflict',
        payload: 'private conflicting Hermes prompt',
      },
      {
        credentialReader: () => Promise.resolve('bootstrap-credential-long-enough'),
        bridgeRequestId: () => 'unused',
        gapWriter: (_path, marker) => {
          markers.push(marker);
          return true;
        },
      },
    );

    expect(result).toEqual({ ok: false, error_code: 'BINDING_CONFLICT' });
    expect(paths).toEqual(
      process.platform === 'win32'
        ? ['/health/live', '/health/live', '/internal/v2/connector/bootstrap']
        : ['/health/live', '/internal/v2/connector/bootstrap'],
    );
    expect(markers).toEqual([expect.objectContaining({ eventKind: 'user-turn', errorCode: 'BINDING_CONFLICT' })]);
    expect(JSON.stringify({ result, markers })).not.toMatch(/private conflicting Hermes prompt|native-session-conflict|native-turn-conflict/u);
  });
});
