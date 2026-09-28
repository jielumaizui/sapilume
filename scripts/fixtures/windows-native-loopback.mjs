import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { windowsVerifiedLoopbackJson } from '../../packages/agent-connector-bridge/dist/core-client.js';

assert.equal(process.platform, 'win32');
assert.ok(process.versions.bun, 'This fixture must execute in the actual native Agent Bun runtime');
for (const scenario of ['same-connection', 'wrong-runtime', 'closed-health', 'oversize']) {
  let connections = 0;
  let prepared = false;
  const paths = [];
  const server = createServer((request, response) => {
    request.resume();
    paths.push(request.url);
    response.writeHead(200, { 'content-type': 'application/json', ...(scenario === 'closed-health' ? { connection: 'close' } : {}) });
    response.end(
      JSON.stringify(
        request.url !== '/health/live'
          ? { accepted: true }
          : scenario === 'oversize'
            ? 'x'.repeat(1024)
            : { status: 'ok', runtimeId: scenario === 'wrong-runtime' ? 'foreign' : 'native-runtime' },
      ),
    );
  });
  server.on('connection', () => {
    connections += 1;
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const request = windowsVerifiedLoopbackJson({
      port: server.address().port,
      runtimeId: 'native-runtime',
      maxResponseBytes: 256,
      prepare: async () => {
        prepared = true;
        return { method: 'POST', path: '/sensitive', headers: { 'x-test-secret': 'synthetic-only' }, body: 'synthetic-only' };
      },
    });
    if (scenario === 'same-connection') {
      assert.equal((await request).body.accepted, true);
      assert.equal(prepared, true);
      assert.deepEqual(paths, ['/health/live', '/sensitive']);
    } else {
      await assert.rejects(request, { code: scenario === 'oversize' ? 'CORE_RESPONSE_TOO_LARGE' : 'CORE_RUNTIME_IDENTITY_MISMATCH' });
      assert.equal(prepared, false);
      assert.deepEqual(paths, ['/health/live']);
    }
    assert.equal(connections, 1);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
console.log('WINDOWS_NATIVE_BUN_LOOPBACK_PASS');
