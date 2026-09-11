import { createServer } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { ControlCenterPortConflict, selectAvailableControlCenterPort } from './control-center-port-selection.js';

const servers: ReturnType<typeof createServer>[] = [];
function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  if (process.platform === 'win32' && !server.listening) return Promise.resolve();
  return new Promise<void>((resolve, reject) =>
    server.close((error) => {
      if (process.platform === 'win32' && error !== undefined) reject(error);
      else resolve();
    }),
  );
}

afterEach(async () => {
  const closing = servers.splice(0).map(closeServer);
  if (process.platform !== 'win32') {
    await Promise.all(closing);
    return;
  }
  const results = await Promise.allSettled(closing);
  const failures = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
  if (failures.length > 0) throw new AggregateError(failures, 'port fixture cleanup failed');
});

async function occupiedPort(): Promise<number> {
  const server = createServer();
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, resolve);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('test TCP address is absent');
  return address.port;
}

describe('fresh Control Center port selection', () => {
  it('skips an occupied loopback port and fails when the complete candidate set is occupied', async () => {
    const first = await occupiedPort();
    const second = await occupiedPort();
    await expect(selectAvailableControlCenterPort([first, second])).rejects.toEqual(new ControlCenterPortConflict([first, second]));
    await closeServer(servers.at(-1)!);
    servers.pop();
    await expect(selectAvailableControlCenterPort([first, second])).resolves.toBe(second);
  });
});
