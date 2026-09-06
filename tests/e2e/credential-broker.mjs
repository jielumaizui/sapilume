import { Buffer } from 'node:buffer';
import { createServer } from 'node:net';
import {
  CREDENTIAL_BROKER_FRAME_MAX_BYTES,
  CREDENTIAL_BROKER_REQUEST_DEADLINE_MS,
  credentialBrokerError,
  encodeCredentialBrokerFrame,
} from './credential-broker-protocol.mjs';

const socketPath = process.argv[2];
if (socketPath === undefined) {
  throw new Error('credential broker requires a socket path');
}

const credentials = new Map();
const key = (service, account) => `${service}\u0000${account}`;
const activeConnections = new Set();

function handle(request) {
  const credentialKey = key(request.service, request.account);
  switch (request.operation) {
    case 'read':
      return { value: credentials.get(credentialKey) ?? null };
    case 'create':
      if (credentials.has(credentialKey)) {
        const error = new Error('SECURE_CREDENTIAL_ALREADY_EXISTS');
        error.code = 'SECURE_CREDENTIAL_ALREADY_EXISTS';
        throw error;
      }
      credentials.set(credentialKey, request.secret);
      return {};
    case 'delete':
      credentials.delete(credentialKey);
      return {};
    default:
      throw new Error(`unknown credential operation: ${String(request.operation)}`);
  }
}

const server = createServer((connection) => {
  activeConnections.add(connection);
  let buffer = Buffer.alloc(0);
  let receivedBytes = 0;
  let completed = false;
  const deadline = setTimeout(() => {
    respondWithError(credentialBrokerError('CREDENTIAL_BROKER_DEADLINE_EXCEEDED', 'credential broker request did not complete before its deadline'));
  }, CREDENTIAL_BROKER_REQUEST_DEADLINE_MS);
  const cleanup = () => {
    clearTimeout(deadline);
    activeConnections.delete(connection);
  };
  const respond = (payload) => {
    if (completed) return;
    let frame;
    try {
      frame = encodeCredentialBrokerFrame(payload);
    } catch (error) {
      const frameTooLarge = error?.code === 'CREDENTIAL_BROKER_FRAME_TOO_LARGE';
      frame = encodeCredentialBrokerFrame({
        ok: false,
        error: {
          code: frameTooLarge ? error.code : 'CREDENTIAL_BROKER_RESPONSE_INVALID',
          message: frameTooLarge ? 'credential broker response exceeds its bounded protocol limit' : 'credential broker could not encode its response',
        },
      });
    }
    completed = true;
    clearTimeout(deadline);
    connection.off('data', onData);
    connection.end(frame);
  };
  const respondWithError = (error) => {
    respond({
      ok: false,
      error: {
        code: error?.code,
        message: error instanceof Error ? error.message : String(error),
      },
    });
  };
  const onData = (chunk) => {
    receivedBytes += chunk.byteLength;
    if (receivedBytes > CREDENTIAL_BROKER_FRAME_MAX_BYTES) {
      respondWithError(credentialBrokerError('CREDENTIAL_BROKER_FRAME_TOO_LARGE', 'credential broker request exceeds its bounded protocol limit'));
      return;
    }
    buffer = Buffer.concat([buffer, chunk], receivedBytes);
    const newline = buffer.indexOf(0x0a);
    if (newline < 0) return;
    if (buffer.byteLength !== newline + 1) {
      respondWithError(credentialBrokerError('CREDENTIAL_BROKER_REQUEST_INVALID', 'credential broker received trailing data after its request frame'));
      return;
    }
    const line = buffer.subarray(0, newline).toString('utf8');
    try {
      const result = handle(JSON.parse(line));
      respond({ ok: true, result });
    } catch (error) {
      respondWithError(error);
    }
  };
  connection.on('data', onData);
  connection.on('error', () => undefined);
  connection.once('close', cleanup);
});

server.listen(socketPath, () => {
  process.send?.({ type: 'credential-broker-ready' });
});

let closing = false;
function close(exitCode) {
  if (closing) return;
  closing = true;
  for (const connection of activeConnections) connection.destroy();
  const deadline = setTimeout(() => process.exit(1), CREDENTIAL_BROKER_REQUEST_DEADLINE_MS);
  server.close(() => {
    clearTimeout(deadline);
    process.exit(exitCode);
  });
}

process.on('message', (message) => {
  if (message?.type === 'shutdown') {
    close(0);
  }
});
process.on('disconnect', () => close(1));

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => close(1));
}
