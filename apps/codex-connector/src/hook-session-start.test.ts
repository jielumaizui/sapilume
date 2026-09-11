import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AGENT_CONNECTOR_CONTRACT_VERSION, agentConnectorCapabilityFingerprint } from '@sapilume/contracts/agent-connector-contract';
import { CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION } from '@sapilume/contracts/codex-connector-extension-contract';
import { CORE_UNINSTALL_MARKER_FILENAME } from '@sapilume/contracts/runtime-descriptor';
import { deferCodexHookContent, parseCodexHookMetadata } from './codex-codec.js';
import { reportSessionEnd, reportSessionStart, watchSessionEndForObservation, type HookBridgeEnvironment } from './hook-main.js';

const TEST_CREDENTIAL = 'test-connector-credential-that-is-long-enough';

interface HandshakeRecord {
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

describe('hook bridge SessionStart handshake', () => {
  let dir: string;
  let codexHome: string;
  let dataDir: string;
  let server: Server;
  let port: number;
  let received: HandshakeRecord[];

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sapilume-hook-handshake-'));
    codexHome = join(dir, 'codex-home');
    dataDir = join(dir, 'data');
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(codexHome, 'installation_id'), 'codex-installation-xyz\n');
    received = [];

    server = createServer((request, response) => {
      if (request.url === '/health/live') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ status: 'ok', runtimeId: 'runtime-1' }));
        return;
      }
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        received.push({
          path: request.url ?? '',
          headers: request.headers,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'),
        });
        const path = request.url ?? '';
        if (path === '/internal/v2/agents/codex/session-end-watch') {
          if (
            request.headers['x-sapilume-connector-bootstrap'] !== TEST_CREDENTIAL ||
            request.headers['x-sapilume-codex-extension-version'] !== String(CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION)
          ) {
            response.writeHead(401).end(JSON.stringify({ error: { code: 'INVALID' } }));
            return;
          }
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              extensionVersion: CODEX_CONNECTOR_EXTENSION_CONTRACT_VERSION,
              outcome: 'WATCHING',
            }),
          );
          return;
        }
        const expectedCredentialHeader =
          path === '/internal/v2/connector/bootstrap' || path === '/internal/v2/connector/session-ended'
            ? 'x-sapilume-connector-bootstrap'
            : 'x-sapilume-agent-binding';
        if (
          request.headers[expectedCredentialHeader] !== TEST_CREDENTIAL ||
          request.headers['x-sapilume-contract-version'] !== String(AGENT_CONNECTOR_CONTRACT_VERSION)
        ) {
          response.writeHead(401).end(JSON.stringify({ error: { code: 'INVALID' } }));
          return;
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        if (path === '/internal/v2/connector/session-ended') {
          response.end(
            JSON.stringify({
              contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
              outcome: 'ENDED',
            }),
          );
          return;
        }
        if (path === '/internal/v2/connector/context/replay') {
          response.end(
            JSON.stringify({
              contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
              outcome: 'PREPARED',
              contextText: 'frozen compact context',
              contextPackIdentity: 'context-pack-1',
              runId: 'run-1',
              explanationSummary: {
                includedCount: 1,
                excludedCount: 0,
                truncated: false,
                reasonCodes: ['INCLUDED_SCOPE_MATCH'],
              },
            }),
          );
          return;
        }
        response.end(
          JSON.stringify({
            contractVersion: AGENT_CONNECTOR_CONTRACT_VERSION,
            outcome: 'CONNECTED',
            reasonCode: null,
            bindingKeychainAccount: 'binding-reg-1',
            sessionGeneration: 1,
            preference: 'enabled',
          }),
        );
      });
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      if (process.platform === 'win32') server.once('error', rejectListen);
      server.listen(0, '127.0.0.1', () => {
        if (process.platform === 'win32') server.off('error', rejectListen);
        resolveListen();
      });
    });
    port = (server.address() as AddressInfo).port;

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
  });

  afterEach(async () => {
    if (process.platform === 'win32') {
      const failures: unknown[] = [];
      try {
        if (server?.listening) {
          await new Promise<void>((resolveClose, rejectClose) => {
            server.close((error) => (error ? rejectClose(error) : resolveClose()));
            server.closeAllConnections();
          });
        }
      } catch (error) {
        failures.push(error);
      }
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch (error) {
        failures.push(error);
      }
      if (failures.length > 0) throw new AggregateError(failures, 'hook SessionStart fixture cleanup failed');
      return;
    }
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    rmSync(dir, { recursive: true, force: true });
  });

  function environment(): HookBridgeEnvironment {
    return {
      dataDir,
      codexHome,
      // Keep kickstart tests off the machine's real LaunchAgent.
      coreServiceDefinitionPath: join(dir, 'no-such-agent.plist'),
      credentialReader: () => Promise.resolve(TEST_CREDENTIAL),
      hostProcessIdentityReader: () => ({
        pid: 300,
        startedAt: 'Wed Aug 6 05:20:00 2026',
      }),
      bridgeRequestId: 'bridge-request-test',
    };
  }

  function sessionStartEvent(source: 'startup' | 'compact' = 'startup') {
    const fixture = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'test-fixtures', 'session-start-startup.json'), 'utf8');
    const payload = JSON.parse(fixture) as Record<string, unknown>;
    payload['source'] = source;
    const event = parseCodexHookMetadata(JSON.stringify(payload));
    if (event.kind !== 'SESSION_STARTED' && event.kind !== 'SESSION_RESUMED' && event.kind !== 'SESSION_COMPACTED') {
      throw new Error('fixture mismatch');
    }
    return event;
  }

  function sessionEndEvent() {
    const fixture = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'test-fixtures', 'session-end.json'), 'utf8');
    const event = parseCodexHookMetadata(fixture);
    if (event.kind !== 'SESSION_ENDED') {
      throw new Error('fixture mismatch');
    }
    return event;
  }

  function stopEvent() {
    const fixture = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'test-fixtures', 'stop.json'), 'utf8');
    const raw = fixture;
    const event = parseCodexHookMetadata(raw);
    if (event.kind !== 'ASSISTANT_STOP_OBSERVED') {
      throw new Error('fixture mismatch');
    }
    return deferCodexHookContent(raw, event);
  }

  it('reports SessionStart through the bootstrap channel with installation identity', async () => {
    await reportSessionStart(sessionStartEvent(), environment());

    expect(received).toHaveLength(1);
    expect(received[0]?.path).toBe('/internal/v2/connector/bootstrap');
    expect(received[0]?.body).toEqual({
      agentType: 'codex',
      surfaceId: 'tui',
      connectorInstallationId: 'codex-installation-xyz',
      capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'codex', surfaceId: 'tui' }),
      nativeSessionId: sessionStartEvent().sessionId,
      lifecycleSource: 'STARTUP',
    });
  });

  it('can register host exit from SessionStart before any Stop exists', async () => {
    const event = sessionStartEvent();

    await expect(watchSessionEndForObservation(event, environment())).resolves.toBe(true);

    expect(received).toHaveLength(1);
    expect(received[0]?.path).toBe('/internal/v2/agents/codex/session-end-watch');
    expect(received[0]?.body).toMatchObject({
      nativeSessionId: event.sessionId,
      hostProcess: { pid: 300, startedAt: 'Wed Aug 6 05:20:00 2026' },
    });
  });

  it('reports SessionEnd through the closing route without opening a new session', async () => {
    await reportSessionEnd(sessionEndEvent(), environment());

    expect(received).toHaveLength(1);
    expect(received[0]?.path).toBe('/internal/v2/connector/session-ended');
    expect(received[0]?.body).toEqual({
      agentType: 'codex',
      surfaceId: 'tui',
      connectorInstallationId: 'codex-installation-xyz',
      capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'codex', surfaceId: 'tui' }),
      nativeSessionId: sessionEndEvent().sessionId,
      reason: sessionEndEvent().reason,
    });
  });

  it('registers the exact Codex host after Stop without synthesizing SessionEnd', async () => {
    const event = stopEvent();

    await expect(watchSessionEndForObservation(event, environment())).resolves.toBe(true);

    expect(received).toHaveLength(1);
    expect(received[0]?.path).toBe('/internal/v2/agents/codex/session-end-watch');
    expect(received[0]?.body).toEqual({
      connectorInstallationId: 'codex-installation-xyz',
      nativeSessionId: event.sessionId,
      hostProcess: {
        pid: 300,
        startedAt: 'Wed Aug 6 05:20:00 2026',
      },
    });
  });

  it('registers repeated Stop continuations but never closes from Stop itself', async () => {
    const event = stopEvent();

    await expect(watchSessionEndForObservation(event, environment())).resolves.toBe(true);
    await expect(watchSessionEndForObservation(event, environment())).resolves.toBe(true);

    expect(received.map((request) => request.path)).toEqual(['/internal/v2/agents/codex/session-end-watch', '/internal/v2/agents/codex/session-end-watch']);
  });

  it('records a gap instead of watching an unidentified process', async () => {
    await expect(
      watchSessionEndForObservation(stopEvent(), {
        ...environment(),
        hostProcessIdentityReader: () => null,
      }),
    ).resolves.toBe(false);

    expect(received).toHaveLength(0);
  });

  it('replays the frozen Context on compact without calling the build route', async () => {
    const contextText = await reportSessionStart(sessionStartEvent('compact'), environment());

    expect(contextText).toBe('frozen compact context');
    expect(received.map((request) => request.path)).toEqual(['/internal/v2/connector/bootstrap', '/internal/v2/connector/context/replay']);
    expect(received[1]?.body).toEqual({
      agentType: 'codex',
      surfaceId: 'tui',
      connectorInstallationId: 'codex-installation-xyz',
      capabilityFingerprint: agentConnectorCapabilityFingerprint({ agentType: 'codex', surfaceId: 'tui' }),
      nativeSessionId: sessionStartEvent('compact').sessionId,
    });
  });

  it('fails with a typed error when the codex installation identity is missing', async () => {
    rmSync(join(codexHome, 'installation_id'));

    await expect(reportSessionStart(sessionStartEvent(), environment())).rejects.toMatchObject({
      code: 'CODEX_INSTALLATION_IDENTITY_MISSING',
    });
    expect(received).toHaveLength(0);
  });

  it('does not disguise an unreadable installation identity as a missing file', async () => {
    rmSync(join(codexHome, 'installation_id'));
    mkdirSync(join(codexHome, 'installation_id'));

    await expect(reportSessionStart(sessionStartEvent(), environment())).rejects.toMatchObject({
      code: 'CODEX_INSTALLATION_IDENTITY_UNREADABLE',
    });
    expect(received).toHaveLength(0);
  });

  it.skipIf(process.platform === 'win32')('kickstarts the managed LaunchAgent once and retries the handshake', async () => {
    // A stub "core" that publishes a fresh runtime descriptor and records
    // handshakes to a file the test can inspect.
    const stubCore = join(dir, 'stub-core.mjs');
    const stubLog = join(dir, 'stub-core-requests.log');
    writeFileSync(
      stubCore,
      `import { createServer } from 'node:http';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const dataDir = process.argv[process.argv.indexOf('--data-dir') + 1];
const server = createServer((req, res) => {
  if (req.url === '/health/live') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', runtimeId: 'fresh-runtime' }));
    return;
  }
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    appendFileSync(${JSON.stringify(stubLog)}, body + '\\n');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      contractVersion: ${AGENT_CONNECTOR_CONTRACT_VERSION}, outcome: 'CONNECTED', reasonCode: null,
      bindingKeychainAccount: 'binding-reg-1', sessionGeneration: 1,
      preference: 'enabled',
    }));
    setTimeout(() => process.exit(0), 100);
  });
});
server.listen(${port}, '127.0.0.1', () => {
  writeFileSync(join(dataDir, 'control-center.runtime.json'), JSON.stringify({
    schemaVersion: 2, runtimeId: 'fresh-runtime', installationId: 'installation-1',
    bootstrapCredentialAccount: 'bootstrap-account-1',
    pid: process.pid, port: ${port},
    canonicalUrl: 'http://sapilume-test.localhost:${port}/', startedAtMs: Date.now(),
  }));
});
`,
    );

    // Start from a state where nothing listens and the descriptor is stale.
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    const binDir = join(dir, 'managed-launchctl-bin');
    mkdirSync(binDir);
    const plistPath = join(dir, 'com.sapilume.core.plist');
    writeFileSync(plistPath, '<plist/>');
    writeFileSync(
      join(binDir, 'launchctl'),
      `#!/bin/sh\n${JSON.stringify(process.execPath)} ${JSON.stringify(stubCore)} --data-dir ${JSON.stringify(dataDir)} --no-open >/dev/null 2>&1 &\n`,
      { mode: 0o755 },
    );
    const originalPath = process.env['PATH'];
    process.env['PATH'] = `${binDir}:${originalPath ?? ''}`;
    try {
      await reportSessionStart(sessionStartEvent(), {
        ...environment(),
        coreServiceDefinitionPath: plistPath,
      });
    } finally {
      process.env['PATH'] = originalPath;
    }

    const stubRequests = readFileSync(stubLog, 'utf8').trim().split('\n');
    expect(stubRequests).toHaveLength(1);
    expect(JSON.parse(stubRequests[0] as string)).toMatchObject({
      agentType: 'codex',
      surfaceId: 'tui',
      connectorInstallationId: 'codex-installation-xyz',
      lifecycleSource: 'STARTUP',
    });
    server = createServer(); // placeholder for afterEach
  });

  it.skipIf(process.platform === 'win32')('refuses to spawn an unmanaged core when the LaunchAgent is absent', async () => {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    server = createServer(); // placeholder for afterEach

    await expect(reportSessionStart(sessionStartEvent(), environment())).rejects.toMatchObject({
      code: 'CORE_LAUNCH_AGENT_MISSING',
    });
  });

  it('does not restart a managed core while uninstall owns shutdown', async () => {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    if (process.platform !== 'win32') server = createServer();
    writeFileSync(join(dataDir, CORE_UNINSTALL_MARKER_FILENAME), 'uninstalling\n');
    const plistPath = join(dir, 'com.sapilume.core.plist');
    writeFileSync(plistPath, '<plist/>');

    await expect(
      reportSessionStart(sessionStartEvent(), {
        ...environment(),
        coreServiceDefinitionPath: plistPath,
      }),
    ).rejects.toMatchObject({ code: 'CORE_UNINSTALL_IN_PROGRESS' });
  });

  it.skipIf(process.platform === 'win32')('surfaces both managed LaunchAgent start failures instead of hiding them as a timeout', async () => {
    // Core unreachable: stop the test server, leaving a stale descriptor.
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    server = createServer(); // placeholder for afterEach
    // A fake launchctl records its invocation; the plist "exists".
    const binDir = join(dir, 'fake-bin');
    mkdirSync(binDir);
    const launchctlLog = join(dir, 'launchctl.log');
    writeFileSync(join(binDir, 'launchctl'), `#!/bin/sh\necho "$@" >> ${launchctlLog}\nexit 1\n`, { mode: 0o755 });
    const plistPath = join(dir, 'com.sapilume.core.plist');
    writeFileSync(plistPath, '<plist/>');
    const originalPath = process.env['PATH'];
    process.env['PATH'] = `${binDir}:${originalPath ?? ''}`;
    try {
      await expect(
        reportSessionStart(sessionStartEvent(), {
          ...environment(),
          coreServiceDefinitionPath: plistPath,
        }),
      ).rejects.toMatchObject({ code: 'CORE_LAUNCH_AGENT_START_FAILED' });
    } finally {
      process.env['PATH'] = originalPath;
    }
    // Both managed recovery operations were attempted; no bare core spawned.
    expect(readFileSync(launchctlLog, 'utf8')).toContain('kickstart -k');
    expect(readFileSync(launchctlLog, 'utf8')).toContain('bootstrap');
  });
});
