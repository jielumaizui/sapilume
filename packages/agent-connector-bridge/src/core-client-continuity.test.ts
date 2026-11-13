import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RUNTIME_DESCRIPTOR_FILENAME } from '@sapilume/contracts/runtime-descriptor';
import { afterEach, expect, it, vi } from 'vitest';
import { AgentConnectorCoreClient, verifiedLoopbackJson } from './core-client.js';

const clientSockets = vi.hoisted(() => [] as Socket[]);
vi.mock('node:net', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:net')>();
  return {
    ...actual,
    createConnection: (...args: Parameters<typeof actual.createConnection>) => {
      const socket = actual.createConnection(...args);
      clientSockets.push(socket);
      return socket;
    },
  };
});

const roots: string[] = [];
const servers: Server[] = [];
const secret = 'synthetic-continuity-credential-'.repeat(2);
async function listen(server: Server, port = 0): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return (server.address() as AddressInfo).port;
}
async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}
afterEach(async () => {
  for (const socket of clientSockets.splice(0)) socket.destroy();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    if (server.listening) await close(server);
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it.each(['darwin', 'win32'] as const)('retained %s client rejects a replacement before sending bootstrap, binding or body', async (platform) => {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-continuity-'));
  roots.push(root);
  const original = createServer((request, response) => {
    request.resume();
    response.writeHead(200, { connection: 'close' }).end(JSON.stringify({ status: 'ok', runtimeId: 'original' }));
  });
  const port = await listen(original);
  writeFileSync(
    join(root, RUNTIME_DESCRIPTOR_FILENAME),
    JSON.stringify({
      schemaVersion: 2,
      runtimeId: 'original',
      installationId: 'synthetic',
      bootstrapCredentialAccount: 'synthetic',
      pid: process.pid,
      port,
      canonicalUrl: `http://127.0.0.1:${port}/`,
      startedAtMs: 1,
    }),
  );
  const client = await AgentConnectorCoreClient.connect({ dataDir: root, credentialReader: async () => secret, platform });
  await close(original);
  const received: { path: string; sensitive: string[]; body: string }[] = [];
  const replacement = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
    });
    request.on('end', () => {
      received.push({ path: request.url!, sensitive: Object.keys(request.headers).filter((name) => name.startsWith('x-sapilume-')), body });
      response
        .writeHead(request.url === '/health/live' ? 200 : 401)
        .end(JSON.stringify(request.url === '/health/live' ? { status: 'ok', runtimeId: 'replacement' } : { error: { code: 'SYNTHETIC_REPLACEMENT' } }));
    });
  });
  await listen(replacement, port);
  await expect(client.status('codex')).rejects.toMatchObject({ code: 'CORE_RUNTIME_IDENTITY_MISMATCH' });
  await expect(
    client.extensionPost(
      '/synthetic',
      { text: 'private synthetic body' },
      { kind: 'binding', bindingSecret: secret },
      { name: 'x-sapilume-extension', version: 1 },
    ),
  ).rejects.toMatchObject({ code: 'CORE_RUNTIME_IDENTITY_MISMATCH' });
  expect(received).toEqual([
    { path: '/health/live', sensitive: [], body: '' },
    { path: '/health/live', sensitive: [], body: '' },
  ]);
});

it('does not write sensitive bytes after synchronous preparation exhausts the original deadline', async () => {
  const paths: string[] = [];
  let accepted: Socket | undefined;
  const server = createServer((request, response) => {
    paths.push(request.url!);
    request.resume();
    response.end(JSON.stringify(request.url === '/health/live' ? { status: 'ok', runtimeId: 'deadline' } : { accepted: true }));
  });
  server.on('connection', (socket) => {
    accepted = socket;
  });
  const port = await listen(server);
  await expect(
    verifiedLoopbackJson({
      port,
      runtimeId: 'deadline',
      timeoutMs: 80,
      prepare: async () => {
        const until = performance.now() + 120;
        while (performance.now() < until) {
          /* Bounded synthetic blocking call; no OS credential access. */
        }
        return { method: 'POST', path: '/sensitive', headers: { 'x-test-secret': secret }, body: 'synthetic body' };
      },
    }),
  ).rejects.toMatchObject({ code: 'CORE_UNREACHABLE' });
  await expect.poll(() => accepted?.destroyed).toBe(true);
  expect(paths).toEqual(['/health/live']);
});

it.each(['resolve', 'reject'] as const)(
  'does not reconnect when preparation settles late (%s) after the verified peer closes and its port is replaced',
  async (settlement) => {
    let verifiedSocket: Socket | undefined;
    const original = createServer((request, response) => {
      request.resume();
      response.end(JSON.stringify({ status: 'ok', runtimeId: 'prepared' }));
    });
    original.on('connection', (socket) => {
      verifiedSocket = socket;
    });
    const port = await listen(original);
    let replacementConnections = 0;
    let replacementRequests = 0;
    const replacement = createServer((request, response) => {
      replacementRequests += 1;
      request.resume();
      response.end('{}');
    });
    replacement.on('connection', () => {
      replacementConnections += 1;
    });
    const lateError = new Error('synthetic late preparation failure');
    const operation = verifiedLoopbackJson({
      port,
      runtimeId: 'prepared',
      prepare: async () => {
        expect(verifiedSocket).toBeDefined();
        const clientClosed = new Promise<void>((resolve) => clientSockets.at(-1)!.once('close', resolve));
        verifiedSocket!.destroy();
        await close(original);
        await listen(replacement, port);
        await clientClosed;
        if (settlement === 'reject') throw lateError;
        return { method: 'POST', path: '/sensitive', headers: { 'x-test-secret': secret }, body: 'synthetic' };
      },
    });
    if (settlement === 'reject') await expect(operation).rejects.toBe(lateError);
    else await expect(operation).rejects.toMatchObject({ code: 'CORE_UNREACHABLE' });
    expect(verifiedSocket!.destroyed).toBe(true);
    expect(replacementConnections).toBe(0);
    expect(replacementRequests).toBe(0);
  },
);

it('treats a copied public epoch only as equality, without claiming server authentication', async () => {
  const paths: string[] = [];
  const copiedPublicEpoch = 'public-descriptor-epoch';
  const server = createServer((request, response) => {
    paths.push(request.url!);
    request.resume();
    response.end(JSON.stringify(request.url === '/health/live' ? { status: 'ok', runtimeId: copiedPublicEpoch } : { accepted: true }));
  });
  const port = await listen(server);
  await expect(
    verifiedLoopbackJson({
      port,
      runtimeId: copiedPublicEpoch,
      prepare: async () => ({ method: 'POST', path: '/synthetic', headers: { 'x-test-secret': secret } }),
    }),
  ).resolves.toMatchObject({ body: { accepted: true } });
  expect(paths).toEqual(['/health/live', '/synthetic']);
});

it('observes late preparation rejection after its deadline without another request or unhandled rejection', async () => {
  const paths: string[] = [];
  const server = createServer((request, response) => {
    paths.push(request.url!);
    request.resume();
    response.end(JSON.stringify({ status: 'ok', runtimeId: 'late-reject' }));
  });
  const port = await listen(server);
  let rejectPreparation!: (error: Error) => void;
  let prepared = false;
  const pending = new Promise<never>((_resolve, reject) => {
    rejectPreparation = reject;
  });
  await expect(
    verifiedLoopbackJson({
      port,
      runtimeId: 'late-reject',
      timeoutMs: 80,
      prepare: () => {
        prepared = true;
        return pending;
      },
    }),
  ).rejects.toMatchObject({ code: 'CORE_UNREACHABLE' });
  expect(prepared).toBe(true);
  const lateError = new Error('synthetic rejected after deadline');
  rejectPreparation(lateError);
  await expect(pending).rejects.toBe(lateError);
  await Promise.resolve();
  expect(paths).toEqual(['/health/live']);
});
