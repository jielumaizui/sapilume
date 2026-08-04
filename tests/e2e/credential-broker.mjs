import { createServer } from 'node:net';

const socketPath = process.argv[2];
if (socketPath === undefined) {
  throw new Error('credential broker requires a socket path');
}

const credentials = new Map();
const key = (service, account) => `${service}\u0000${account}`;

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
  connection.setEncoding('utf8');
  let buffer = '';
  connection.on('data', (chunk) => {
    buffer += chunk;
    const newline = buffer.indexOf('\n');
    if (newline < 0) {
      return;
    }
    const line = buffer.slice(0, newline);
    try {
      const result = handle(JSON.parse(line));
      connection.end(`${JSON.stringify({ ok: true, result })}\n`);
    } catch (error) {
      connection.end(
        `${JSON.stringify({
          ok: false,
          error: {
            code: error?.code,
            message: error instanceof Error ? error.message : String(error),
          },
        })}\n`,
      );
    }
  });
});

server.listen(socketPath, () => {
  process.send?.({ type: 'credential-broker-ready' });
});

process.on('message', (message) => {
  if (message?.type === 'shutdown') {
    server.close(() => process.exit(0));
  }
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.close(() => process.exit(1)));
}
