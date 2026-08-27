import { createConnection } from 'node:net';

export class BrokerSecureCredentialStore {
  constructor(socketPath) {
    this.socketPath = socketPath;
  }

  request(payload) {
    return new Promise((resolveRequest, rejectRequest) => {
      const connection = createConnection(this.socketPath);
      connection.setEncoding('utf8');
      let buffer = '';
      connection.once('connect', () => connection.write(`${JSON.stringify(payload)}\n`));
      connection.on('data', (chunk) => {
        buffer += chunk;
        const newline = buffer.indexOf('\n');
        if (newline < 0) return;
        const response = JSON.parse(buffer.slice(0, newline));
        connection.end();
        if (response.ok) {
          resolveRequest(response.result);
          return;
        }
        const error = new Error(response.error?.message ?? 'credential broker failed');
        error.code = response.error?.code;
        rejectRequest(error);
      });
      connection.once('error', rejectRequest);
    });
  }

  async read(service, account) {
    const result = await this.request({ operation: 'read', service, account });
    return result.value;
  }

  async create(service, account, secret) {
    await this.request({ operation: 'create', service, account, secret });
  }

  async delete(service, account) {
    await this.request({ operation: 'delete', service, account });
  }

  // The broker has no OS access-policy surface; the isolated store reports the
  // exact presence and never drifts, matching the in-memory test store.
  async inspect(service, account) {
    const value = await this.read(service, account);
    return { presence: value === null ? 'ABSENT' : 'PRESENT', accessPolicy: 'CURRENT' };
  }

  async repairAccess(_service, _account) {}
}

export function brokerCredentialReader(socketPath) {
  const store = new BrokerSecureCredentialStore(socketPath);
  return (service, account) => store.read(service, account);
}
