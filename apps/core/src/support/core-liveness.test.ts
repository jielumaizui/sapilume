import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { isCoreLivenessPayload, verifyCoreLiveness } from './core-liveness.js';

describe('core liveness payload', () => {
  it('accepts only the exact Sapilume liveness document', () => {
    expect(isCoreLivenessPayload({ status: 'ok', runtimeId: 'runtime-1' }, 'runtime-1')).toBe(true);
    expect(isCoreLivenessPayload({ status: 'ok', runtimeId: 'other' }, 'runtime-1')).toBe(false);
    expect(
      isCoreLivenessPayload(
        { status: 'ok', runtimeId: 'runtime-1', service: 'someone-else' },
        'runtime-1',
      ),
    ).toBe(false);
    expect(isCoreLivenessPayload({ status: 'healthy' }, 'runtime-1')).toBe(false);
    expect(isCoreLivenessPayload('ok', 'runtime-1')).toBe(false);
  });

  it('bounds the liveness response before parsing it', async () => {
    const server = createServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'ok', runtimeId: 'x'.repeat(32 * 1024) }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      await expect(
        verifyCoreLiveness({ port, runtimeId: 'runtime-1', timeoutMs: 1_000 }),
      ).rejects.toThrow('response exceeded 16384 bytes');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});
