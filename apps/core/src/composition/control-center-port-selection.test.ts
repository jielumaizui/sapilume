import { createServer } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { ControlCenterPortConflict, selectAvailableControlCenterPort } from './control-center-port-selection.js';

const servers: ReturnType<typeof createServer>[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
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
    await new Promise<void>((resolve) => servers.pop()!.close(() => resolve()));
    await expect(selectAvailableControlCenterPort([first, second])).resolves.toBe(second);
  });
});
