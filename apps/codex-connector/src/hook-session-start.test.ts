import { createServer, type Server } from 'node:http';
import { mkdirSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CONNECTOR_CONTRACT_VERSION } from '@sapilume/contracts/connector-contract';
import { parseCodexHookPayload } from './codex-codec.js';
import { reportSessionStart, type HookBridgeEnvironment } from './hook-main.js';

const TEST_CREDENTIAL = 'test-connector-credential-that-is-long-enough';

interface HandshakeRecord {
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
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        received.push({
          headers: request.headers,
          body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'),
        });
        if (
          request.headers['x-sapilume-connector-bootstrap'] !== TEST_CREDENTIAL ||
          request.headers['x-sapilume-contract-version'] !== String(CONNECTOR_CONTRACT_VERSION)
        ) {
          response.writeHead(401).end(JSON.stringify({ error: { code: 'INVALID' } }));
          return;
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            contractVersion: 5,
            outcome: 'CONNECTED',
            reasonCode: null,
            bindingKeychainAccount: 'binding-reg-1',
            sessionGeneration: 1,
            preference: 'enabled',
            dataUses: [],
          }),
        );
      });
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    port = (server.address() as AddressInfo).port;

    writeFileSync(
      join(dataDir, 'control-center.runtime.json'),
      JSON.stringify({
        schemaVersion: 1,
        runtimeId: 'runtime-1',
        installationId: 'installation-1',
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

  function environment(): HookBridgeEnvironment {
    return {
      dataDir,
      codexHome,
      coreMainPath: join(dir, 'unused-core-main.js'),
      // Keep kickstart tests off the machine's real LaunchAgent.
      launchAgentPlistPath: join(dir, 'no-such-agent.plist'),
      credentialReader: () => Promise.resolve(TEST_CREDENTIAL),
      bridgeRequestId: 'bridge-request-test',
    };
  }

  function sessionStartEvent() {
    const fixture = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), '..', 'test-fixtures', 'session-start-startup.json'),
      'utf8',
    );
    const event = parseCodexHookPayload(fixture);
    if (event.kind !== 'SESSION_STARTED') {
      throw new Error('fixture mismatch');
    }
    return event;
  }

  it('reports SessionStart through the bootstrap channel with installation identity', async () => {
    await reportSessionStart(sessionStartEvent(), environment());

    expect(received).toHaveLength(1);
    expect(received[0]?.body).toEqual({
      agentType: 'codex',
      codexInstallationId: 'codex-installation-xyz',
      nativeSessionId: sessionStartEvent().sessionId,
      sessionStartSource: 'startup',
    });
  });

  it('fails with a typed error when the codex installation identity is unreadable', async () => {
    rmSync(join(codexHome, 'installation_id'));

    await expect(reportSessionStart(sessionStartEvent(), environment())).rejects.toThrow(
      /installation identity/,
    );
    expect(received).toHaveLength(0);
  });

  it('kickstarts a missing core once and retries the handshake', async () => {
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
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    appendFileSync(${JSON.stringify(stubLog)}, body + '\\n');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      contractVersion: 5, outcome: 'CONNECTED', reasonCode: null,
      bindingKeychainAccount: 'binding-reg-1', sessionGeneration: 1,
      preference: 'enabled', dataUses: [],
    }));
    setTimeout(() => process.exit(0), 100);
  });
});
server.listen(${port}, '127.0.0.1', () => {
  writeFileSync(join(dataDir, 'control-center.runtime.json'), JSON.stringify({
    schemaVersion: 1, runtimeId: 'fresh-runtime', installationId: 'installation-1',
    pid: process.pid, port: ${port},
    canonicalUrl: 'http://sapilume-test.localhost:${port}/', startedAtMs: Date.now(),
  }));
});
`,
    );

    // Start from a state where nothing listens and the descriptor is stale.
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));

    await reportSessionStart(sessionStartEvent(), {
      ...environment(),
      coreMainPath: stubCore,
    });

    const stubRequests = readFileSync(stubLog, 'utf8').trim().split('\n');
    expect(stubRequests).toHaveLength(1);
    expect(JSON.parse(stubRequests[0] as string)).toMatchObject({
      agentType: 'codex',
      codexInstallationId: 'codex-installation-xyz',
      sessionStartSource: 'startup',
    });
    server = createServer(); // placeholder for afterEach
  });

  it('restarts through the installed LaunchAgent instead of spawning an unmanaged core', async () => {
    // Core unreachable: stop the test server, leaving a stale descriptor.
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    server = createServer(); // placeholder for afterEach
    // A fake launchctl records its invocation; the plist "exists".
    const binDir = join(dir, 'fake-bin');
    mkdirSync(binDir);
    const launchctlLog = join(dir, 'launchctl.log');
    writeFileSync(
      join(binDir, 'launchctl'),
      `#!/bin/sh\necho "$@" >> ${launchctlLog}\nexit 1\n`,
      { mode: 0o755 },
    );
    const plistPath = join(dir, 'com.sapilume.core.plist');
    writeFileSync(plistPath, '<plist/>');
    const originalPath = process.env['PATH'];
    process.env['PATH'] = `${binDir}:${originalPath ?? ''}`;
    try {
      await expect(
        reportSessionStart(sessionStartEvent(), {
          ...environment(),
          launchAgentPlistPath: plistPath,
        }),
      ).rejects.toThrow(/did not come up/);
    } finally {
      process.env['PATH'] = originalPath;
    }
    // launchctl kickstart was used (and failed here), so no bare core spawn.
    expect(readFileSync(launchctlLog, 'utf8')).toContain('kickstart -k');
  }, 15_000);
});
