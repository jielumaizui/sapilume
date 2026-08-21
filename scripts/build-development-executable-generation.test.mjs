import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sourceRoot = join(repoRoot, 'apps', 'core', 'dist', 'development-executable');

async function unusedLoopbackPort() {
  const server = createServer();
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  const address = server.address();
  assert.notEqual(address, null);
  assert.equal(typeof address, 'object');
  const port = address.port;
  await new Promise((resolveClose, reject) => server.close((error) => (error === undefined ? resolveClose() : reject(error))));
  return port;
}

const childSource = `
  const { request } = await import('node:http');
  const root = process.env.SAPILUME_SMOKE_ROOT;
  const dataDir = process.env.SAPILUME_SMOKE_DATA;
  const port = Number(process.env.SAPILUME_SMOKE_PORT);
  const module = await import(new URL('core/main.mjs', 'file://' + root + '/'));
  const values = new Map();
  const credentials = {
    read: async (service, account) => values.get(service + '\\0' + account) ?? null,
    create: async (service, account, value) => { values.set(service + '\\0' + account, value); },
    delete: async (service, account) => { values.delete(service + '\\0' + account); },
  };
  const platform = {
    kind: 'isolated-development-smoke',
    credentialStoreLabel: 'isolated memory',
    credentials,
    defaultDataDir: () => dataDir,
    openBrowser: async () => { throw new Error('browser must remain closed'); },
  };
  const core = await module.executeServeCommand({ dataDir, port, noOpen: true }, platform);
  try {
    const canonical = new URL(core.url);
    const get = (path) => new Promise((resolve, reject) => {
      const outgoing = request({
        hostname: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers: { host: canonical.host },
      }, (incoming) => {
        const chunks = [];
        incoming.on('data', (chunk) => chunks.push(chunk));
        incoming.on('end', () => resolve({ status: incoming.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      });
      outgoing.on('error', reject);
      outgoing.end();
    });
    const health = await get('/health/live');
    const ui = await get('/');
    if (health.status !== 200 || ui.status !== 200 || !ui.body.includes('<div id="root"></div>')) throw new Error('health or UI smoke failed');
    process.stdout.write(JSON.stringify({ schema: 'DEVELOPMENT_EXECUTABLE_SMOKE_V1', health: health.status, ui: ui.status }));
  } finally {
    await core.close();
  }
`;

test('relocated generation starts health and UI with repo reads denied', { timeout: 30_000 }, async () => {
  if (process.platform !== 'win32') {
    assert.equal(Number(lstatSync(join(sourceRoot, 'core', 'main.mjs'), { bigint: true }).mode & 0o777n), 0o700);
    for (const relativePath of [
      'core/database-integrity-entry.js',
      'core/diagnostic-sqlite-child.mjs',
      'core/worker/context-worker-entry.js',
      'core/worker/office-worker-entry.js',
      'agent-assets/codex-connector/main.js',
      'agent-assets/claude-code-connector/main.js',
      'agent-assets/opencode-connector/plugin.js',
      'agent-assets/hermes-connector/main.js',
      'agent-assets/cline-connector/plugin.js',
      'agent-assets/openclaw-connector/plugin.js',
    ]) {
      assert.equal(Number(lstatSync(join(sourceRoot, ...relativePath.split('/')), { bigint: true }).mode & 0o777n), 0o600);
    }
  }
  const sandbox = realpathSync.native(mkdtempSync(join(tmpdir(), 'sapilume-development-generation-')));
  try {
    const copiedRoot = join(sandbox, 'generation');
    const dataDir = join(sandbox, 'data');
    cpSync(sourceRoot, copiedRoot, { recursive: true, dereference: false, verbatimSymlinks: true });
    mkdirSync(dataDir, { mode: 0o700 });
    const port = await unusedLoopbackPort();
    const networkPermission = process.allowedNodeEnvironmentFlags.has('--allow-net') ? ['--allow-net=127.0.0.1'] : [];
    const result = spawnSync(
      process.execPath,
      [
        '--permission',
        `--allow-fs-read=${copiedRoot}`,
        `--allow-fs-read=${dataDir}`,
        `--allow-fs-write=${dataDir}`,
        '--allow-child-process',
        '--allow-addons',
        ...networkPermission,
        '--input-type=module',
        '-e',
        childSource,
      ],
      {
        cwd: sandbox,
        encoding: 'utf8',
        timeout: 25_000,
        env: {
          HOME: sandbox,
          PATH: '',
          NODE_PATH: '',
          TMPDIR: sandbox,
          SAPILUME_SMOKE_ROOT: copiedRoot,
          SAPILUME_SMOKE_DATA: dataDir,
          SAPILUME_SMOKE_PORT: String(port),
        },
      },
    );
    assert.equal(result.signal, null, result.stderr);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { schema: 'DEVELOPMENT_EXECUTABLE_SMOKE_V1', health: 200, ui: 200 });
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});
