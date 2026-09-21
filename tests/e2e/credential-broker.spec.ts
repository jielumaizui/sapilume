import { Buffer } from 'node:buffer';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { BrokerSecureCredentialStore } from './credential-broker-client.mjs';
import { CREDENTIAL_BROKER_FRAME_MAX_BYTES, CREDENTIAL_BROKER_REQUEST_DEADLINE_MS } from './credential-broker-protocol.mjs';
import { credentialSocketPathFor } from './credential-socket-path';
import { runE2EWithCleanup, shutdownCredentialBroker, spawnOwnedE2EProcess, TestProcessResourceOwner, waitForProcessMessage } from './process-message';

const credentialBrokerScript = fileURLToPath(new URL('./credential-broker.mjs', import.meta.url));

function listen(server: Server, socketPath: string): Promise<void> {
  return new Promise((resolveListen, rejectListen) => {
    const onError = (error: Error) => {
      server.off('listening', onListening);
      rejectListen(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolveListen();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(socketPath);
  });
}

function closeServer(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolveClose, rejectClose) => {
    server.close((error) => (error === undefined ? resolveClose() : rejectClose(error)));
  });
}

async function withResponseServer(reply: (socket: Socket) => void, operation: (socketPath: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-e2e-credential-client-'));
  const socketPath = credentialSocketPathFor(root);
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    reply(socket);
  });
  await runE2EWithCleanup('credential client protocol fixture', async () => {
    await listen(server, socketPath);
    await operation(socketPath);
  }, [
    () => {
      for (const socket of sockets) socket.destroy();
    },
    () => closeServer(server),
    () => rmSync(root, { recursive: true, force: true }),
  ]);
}

async function expectReadFailure(reply: (socket: Socket) => void, code: string): Promise<void> {
  await withResponseServer(reply, async (socketPath) => {
    const failure = await new BrokerSecureCredentialStore(socketPath).read('service', 'account').catch((error: unknown) => error);
    expect(failure).toMatchObject({ code });
  });
}

async function withCredentialBroker(operation: (socketPath: string, broker: ChildProcess) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'sapilume-e2e-credential-broker-'));
  const socketPath = credentialSocketPathFor(root);
  const owner = new TestProcessResourceOwner();
  let broker: ChildProcess | null = null;
  await runE2EWithCleanup('credential broker protocol fixture', async () => {
    broker = spawnOwnedE2EProcess(owner, [credentialBrokerScript, socketPath], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    await waitForProcessMessage(broker, 'credential-broker-ready');
    await operation(socketPath, broker);
  }, [() => shutdownCredentialBroker(broker), () => owner.close(), () => rmSync(root, { recursive: true, force: true })]);
}

function connectedSocket(socketPath: string): Promise<Socket> {
  return new Promise((resolveConnection, rejectConnection) => {
    const socket = createConnection(socketPath);
    const onConnect = () => {
      socket.off('error', onError);
      resolveConnection(socket);
    };
    const onError = (error: Error) => {
      socket.off('connect', onConnect);
      rejectConnection(error);
    };
    socket.once('connect', onConnect);
    socket.once('error', onError);
  });
}

function readFrame(socket: Socket, deadlineMilliseconds = CREDENTIAL_BROKER_REQUEST_DEADLINE_MS + 1_000): Promise<unknown> {
  return new Promise((resolveFrame, rejectFrame) => {
    let buffer = '';
    const deadline = setTimeout(() => finish(new Error('raw credential broker response deadline exceeded')), deadlineMilliseconds);
    const finish = (error?: Error, frame?: unknown) => {
      clearTimeout(deadline);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
      if (error === undefined) resolveFrame(frame);
      else rejectFrame(error);
    };
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const newline = buffer.indexOf('\n');
      if (newline >= 0) finish(undefined, JSON.parse(buffer.slice(0, newline)));
    };
    const onError = (error: Error) => finish(error);
    const onClose = () => finish(new Error('raw credential broker socket closed before a frame'));
    socket.on('data', onData);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}

function waitForSocketSettlement(socket: Socket, deadlineMilliseconds = 2_000): Promise<void> {
  if (socket.destroyed) return Promise.resolve();
  return new Promise((resolveSettlement, rejectSettlement) => {
    const deadline = setTimeout(() => finish(new Error('credential broker socket did not settle')), deadlineMilliseconds);
    const finish = (error?: Error) => {
      clearTimeout(deadline);
      socket.off('close', onClose);
      socket.off('error', onError);
      if (error === undefined) resolveSettlement();
      else rejectSettlement(error);
    };
    const onClose = () => finish();
    const onError = () => undefined;
    socket.once('close', onClose);
    socket.once('error', onError);
  });
}

test('credential client rejects EOF before a complete response frame', async () => {
  await expectReadFailure((socket) => socket.end(), 'CREDENTIAL_BROKER_EOF_BEFORE_FRAME');
});

test('credential client rejects malformed JSON inside a complete frame', async () => {
  await expectReadFailure((socket) => socket.end('{not-json}\n'), 'CREDENTIAL_BROKER_RESPONSE_INVALID');
});

test('credential client bounds a response that never reaches a newline', async () => {
  const startedAt = Date.now();
  await expectReadFailure((socket) => socket.write('{"ok":true'), 'CREDENTIAL_BROKER_DEADLINE_EXCEEDED');
  expect(Date.now() - startedAt).toBeLessThan(CREDENTIAL_BROKER_REQUEST_DEADLINE_MS + 2_000);
});

test('credential client rejects an oversized response before its request deadline', async () => {
  await expectReadFailure((socket) => socket.write('x'.repeat(CREDENTIAL_BROKER_FRAME_MAX_BYTES + 1)), 'CREDENTIAL_BROKER_FRAME_TOO_LARGE');
});

test('credential client rejects an oversized request before opening a socket', async () => {
  let connections = 0;
  await withResponseServer(
    () => {
      connections += 1;
    },
    async (socketPath) => {
      const failure = await new BrokerSecureCredentialStore(socketPath)
        .create('service', 'account', '界'.repeat(CREDENTIAL_BROKER_FRAME_MAX_BYTES))
        .catch((error: unknown) => error);
      expect(failure).toMatchObject({ code: 'CREDENTIAL_BROKER_FRAME_TOO_LARGE' });
    },
  );
  expect(connections).toBe(0);
});

test('credential client reports an unknown create result without replaying it after response EOF', async () => {
  let applied = false;
  let attempts = 0;
  await withResponseServer(
    (socket) => {
      let request = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => {
        request += chunk;
        const newline = request.indexOf('\n');
        if (newline < 0) return;
        attempts += 1;
        expect(JSON.parse(request.slice(0, newline))).toMatchObject({ operation: 'create', service: 'service', account: 'account' });
        applied = true;
        socket.end();
      });
    },
    async (socketPath) => {
      const failure = await new BrokerSecureCredentialStore(socketPath).create('service', 'account', 'synthetic-secret').catch((error: unknown) => error);
      expect(failure).toMatchObject({ code: 'CREDENTIAL_BROKER_EOF_BEFORE_FRAME' });
    },
  );
  expect(applied).toBe(true);
  expect(attempts).toBe(1);
});

test('credential broker preserves normal create, read and delete semantics', async () => {
  await withCredentialBroker(async (socketPath) => {
    const store = new BrokerSecureCredentialStore(socketPath);
    expect(store.isPresent('service', 'account')).toBe(false);
    await store.create('service', 'account', 'synthetic-secret');
    expect(store.isPresent('service', 'account')).toBe(true);
    await expect(store.read('service', 'account')).resolves.toBe('synthetic-secret');
    expect(store.isPresent('service', 'account')).toBe(true);
    await store.delete('service', 'account');
    expect(store.isPresent('service', 'account')).toBe(false);
    await expect(store.read('service', 'account')).resolves.toBeNull();
    expect(store.isPresent('service', 'account')).toBe(false);
  });
});

test('credential broker caps oversized requests and settles the socket', async () => {
  await withCredentialBroker(async (socketPath) => {
    const socket = await connectedSocket(socketPath);
    try {
      const response = readFrame(socket);
      socket.write('x'.repeat(CREDENTIAL_BROKER_FRAME_MAX_BYTES + 1));
      await expect(response).resolves.toMatchObject({ ok: false, error: { code: 'CREDENTIAL_BROKER_FRAME_TOO_LARGE' } });
      await waitForSocketSettlement(socket);
    } finally {
      socket.destroy();
    }
  });
});

test('credential broker falls back to a bounded error when the generated response is oversized', async () => {
  await withCredentialBroker(async (socketPath) => {
    const socket = await connectedSocket(socketPath);
    try {
      const response = readFrame(socket);
      const envelopeBytes = Buffer.byteLength('{"operation":""}\n', 'utf8');
      socket.write(`${JSON.stringify({ operation: 'x'.repeat(CREDENTIAL_BROKER_FRAME_MAX_BYTES - envelopeBytes) })}\n`);
      await expect(response).resolves.toMatchObject({ ok: false, error: { code: 'CREDENTIAL_BROKER_FRAME_TOO_LARGE' } });
      await waitForSocketSettlement(socket);
    } finally {
      socket.destroy();
    }
  });
});

test('credential broker applies an absolute deadline to a partial request', async () => {
  await withCredentialBroker(async (socketPath) => {
    const socket = await connectedSocket(socketPath);
    try {
      const response = readFrame(socket);
      socket.write('{"operation":"read"');
      await expect(response).resolves.toMatchObject({ ok: false, error: { code: 'CREDENTIAL_BROKER_DEADLINE_EXCEEDED' } });
      await waitForSocketSettlement(socket);
    } finally {
      socket.destroy();
    }
  });
});

test('credential broker shutdown destroys an active partial-frame client', async () => {
  await withCredentialBroker(async (socketPath, broker) => {
    const socket = await connectedSocket(socketPath);
    try {
      socket.write('{"operation":"read"');
      const settled = waitForSocketSettlement(socket);
      await shutdownCredentialBroker(broker);
      await settled;
    } finally {
      socket.destroy();
    }
  });
});
