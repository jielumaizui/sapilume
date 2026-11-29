import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sourceRoot = join(repoRoot, 'apps', 'core', 'dist', 'development-executable');
const smokeChildTimeoutMs = process.platform === 'win32' ? 60_000 : 25_000;
const smokeTestTimeoutMs = smokeChildTimeoutMs + 10_000;

test('packaged Core doctor does not run the SQLite diagnostic child on its own stdin', () => {
  const home = mkdtempSync(join(tmpdir(), 'sapilume-packaged-doctor-'));
  try {
    const result = spawnSync(process.execPath, [join(sourceRoot, 'core', 'main.mjs'), 'doctor', '--json', '--data-dir', join(home, 'installation')], {
      env: { HOME: home, USERPROFILE: home, LOCALAPPDATA: home, SystemRoot: process.env.SystemRoot, PATH: process.env.PATH },
      input: 'not a diagnostic child request\n',
      encoding: 'utf8',
      timeout: smokeChildTimeoutMs,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.equal(JSON.parse(result.stdout).schema, 'OFFLINE_DIAGNOSTIC_REPORT_V1');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('packaged Windows Office worker is the canonical Core bundle', { skip: process.platform !== 'win32' }, () => {
  assert.deepEqual(
    readFileSync(join(sourceRoot, 'core', 'worker', 'office-worker-entry.js')),
    readFileSync(join(repoRoot, 'apps', 'core', 'dist', 'modules', 'source-evidence', 'worker', 'office-worker-entry.js')),
  );
});

test('packaged worker maps preserve canonical first-party sources after relocation', () => {
  const workers = [
    ['adapters/capability-runtime', 'capability-runtime', 'quickjs-child-entry.cjs'],
    ...(process.platform === 'win32' ? [['modules/source-evidence/worker', 'worker', 'office-worker-entry.js']] : []),
  ];
  for (const [canonicalDirectory, packagedDirectory, name] of workers) {
    const canonical = join(repoRoot, 'apps', 'core', 'dist', canonicalDirectory, name);
    const packaged = join(sourceRoot, 'core', packagedDirectory, name);
    assert.deepEqual(readFileSync(packaged), readFileSync(canonical));
    assert.deepEqual(readFileSync(`${packaged}.map`), readFileSync(`${canonical}.map`));
    assert.ok(readFileSync(packaged, 'utf8').endsWith(`//# sourceMappingURL=${name}.map\n`));
    const map = JSON.parse(readFileSync(`${packaged}.map`, 'utf8'));
    assert.equal(map.version, 3);
    assert.ok(map.mappings.length > 0);
    assert.equal(map.sourcesContent.length, map.sources.length);
    let firstPartySources = 0;
    for (const [index, source] of map.sources.entries()) {
      if (/^[a-z][a-z\d+.-]*:/iu.test(source)) continue;
      const sourcePath = resolve(dirname(canonical), source);
      if (!/^(?:apps|packages)\/[^/]+\/src\//u.test(relative(repoRoot, sourcePath).split(sep).join('/'))) continue;
      assert.equal(map.sourcesContent[index], readFileSync(sourcePath, 'utf8'));
      firstPartySources += 1;
    }
    assert.ok(firstPartySources > 0);
  }
});

async function unusedLoopbackPort() {
  const server = createServer();
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  try {
    const address = server.address();
    assert.notEqual(address, null);
    assert.equal(typeof address, 'object');
    const port = address.port;
    if (process.platform !== 'win32') {
      await new Promise((resolveClose, reject) => server.close((error) => (error === undefined ? resolveClose() : reject(error))));
    }
    return port;
  } finally {
    if (process.platform === 'win32') {
      await new Promise((resolveClose, reject) => server.close((error) => (error === undefined ? resolveClose() : reject(error))));
    }
  }
}

const childSource = `
  const assert = (await import('node:assert/strict')).default;
  const { fork } = await import('node:child_process');
  const { join } = await import('node:path');
  const { request } = await import('node:http');
  const stage = (value) => process.stderr.write('SAPILUME_DEVELOPMENT_SMOKE_STAGE:' + value + '\\n');
  const root = process.env.SAPILUME_SMOKE_ROOT;
  const dataDir = process.env.SAPILUME_SMOKE_DATA;
  const port = Number(process.env.SAPILUME_SMOKE_PORT);
  assert.equal(process.permission.has('fs.write', root), false);
  assert.equal(process.permission.has('fs.write', dataDir), true);
  assert.equal(process.permission.has('fs.read', process.env.SAPILUME_SMOKE_REPO), false);
  stage('core-import-start');
  const module = await import(new URL('core/main.mjs', 'file://' + root + '/'));
  stage('core-import-complete');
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
  stage('core-start');
  const core = await module.executeServeCommand({ dataDir, port, noOpen: true }, platform);
  const smokeErrors = [];
  try {
    stage('core-ready');
    const worker = fork(join(root, 'core', 'worker', 'context-worker-entry.js'), [join(dataDir, 'sapilume.db')], {
      execArgv: ['--permission', '--allow-fs-read=' + root, '--allow-fs-read=' + dataDir, '--allow-addons'],
      env: process.env, serialization: 'json', stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    let workerClosed = false;
    let workerStderr = '';
    let workerMessages = 0;
    worker.stderr.on('data', chunk => { workerStderr += chunk.toString(); });
    worker.on('message', () => { workerMessages++; });
    const closed = new Promise(resolve => worker.once('close', (code, signal) => {
      workerClosed = true; resolve({ code, signal });
    }));
    let workerTimer;
    const deadline = new Promise((_, reject) => {
      workerTimer = setTimeout(() => reject(new Error('packaged Context worker did not retire: ' + workerStderr)), 10000);
    });
    const workerErrors = [];
    const retainWorkerError = error => { if (!workerErrors.includes(error)) workerErrors.push(error); };
    let rejectFirst;
    worker.on('error', error => { retainWorkerError(error); rejectFirst?.(error); });
    try {
      const request = { kind: 'RECHECK', consumer: 'GLOBAL_SEARCH', requestId: 'packaged-request', generation: 1,
        userId: 'synthetic-user', recheckedAtMs: 0, cognitionWatermark: 0, contextWatermark: 0,
        deletionGeneration: 0, candidateRefs: [], exactCutOnly: true };
      const first = new Promise((resolve, reject) => {
        rejectFirst = reject;
        worker.once('message', resolve);
        worker.once('exit', (code, signal) => {
          reject(new Error('packaged Context worker exited before response: ' + code + '/' + signal + ': ' + workerStderr));
        });
        try { worker.send(request); } catch (error) { reject(error); }
      });
      assert.deepEqual(await Promise.race([first, deadline]), {
        kind: 'RESULT', requestId: 'packaged-request', generation: 1, outcome: 'CURRENT',
      });
      const invalid = JSON.parse(JSON.stringify(request).slice(0, -1) + ',"__proto__":{}}');
      assert.equal(Object.hasOwn(invalid, '__proto__'), true);
      worker.send(invalid);
      assert.deepEqual(await Promise.race([closed, deadline]), { code: 65, signal: null });
      assert.equal(workerMessages, 1);
      stage('packaged-context-worker-legal-and-invalid-complete');
    } catch (error) { retainWorkerError(error); }
    finally {
      clearTimeout(workerTimer);
      let cleanupTimer;
      try {
        if (!workerClosed) worker.kill('SIGTERM');
        await Promise.race([closed, new Promise((_, reject) => {
          cleanupTimer = setTimeout(() => reject(new Error('packaged Context worker retirement timeout')), 5000);
        })]);
      } catch (error) {
        retainWorkerError(error);
        try {
          if (!workerClosed) {
            worker.kill('SIGKILL');
            await closed;
          }
        } catch (forcedError) { retainWorkerError(forcedError); }
      } finally {
        clearTimeout(cleanupTimer);
      }
    }
    if (workerErrors.length === 1) throw workerErrors[0];
    if (workerErrors.length > 1) throw new AggregateError(workerErrors, 'packaged worker and retirement failed', { cause: workerErrors[0] });
    const canonical = new URL(core.url);
    const get = (path) => new Promise((resolve, reject) => {
      const outgoing = request({
        hostname: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers: { host: canonical.host, accept: 'text/html' },
      }, (incoming) => {
        const chunks = [];
        incoming.on('data', (chunk) => chunks.push(chunk));
        incoming.on('end', () => resolve({ status: incoming.statusCode, headers: incoming.headers, body: Buffer.concat(chunks).toString('utf8') }));
      });
      outgoing.on('error', reject);
      outgoing.end();
    });
    stage('health-request');
    const health = await get('/health/live');
    stage('health-complete');
    const ui = await get('/');
    stage('ui-complete');
    if (health.status !== 200 || ui.status !== 200 || !ui.body.includes('<div id="root"></div>')) {
      throw new Error(
        'health or UI smoke failed: ' +
          JSON.stringify({
            healthStatus: health.status,
            uiStatus: ui.status,
            uiHeaders: ui.headers,
            uiBody: ui.body.slice(0, 256),
          }),
      );
    }
    process.stdout.write(JSON.stringify({ schema: 'DEVELOPMENT_EXECUTABLE_SMOKE_V1', health: health.status, ui: ui.status }));
  } catch (error) { smokeErrors.push(error); }
  finally {
    try { stage('core-close-start'); }
    catch (error) { if (!smokeErrors.includes(error)) smokeErrors.push(error); }
    try {
      await core.close();
      stage('core-close-complete');
    } catch (error) { if (!smokeErrors.includes(error)) smokeErrors.push(error); }
  }
  if (smokeErrors.length === 1) throw smokeErrors[0];
  if (smokeErrors.length > 1) throw new AggregateError(smokeErrors, 'development smoke and Core cleanup failed', { cause: smokeErrors[0] });
`;

test('relocated generation starts health and UI with repo reads denied', { timeout: smokeTestTimeoutMs }, async () => {
  if (process.platform !== 'win32') {
    assert.equal(Number(lstatSync(join(sourceRoot, 'core', 'main.mjs'), { bigint: true }).mode & 0o777n), 0o700);
    for (const relativePath of [
      'core/database-integrity-entry.js',
      'core/diagnostic-sqlite-child.mjs',
      'core/worker/context-worker-entry.js',
      'core/worker/office-worker-entry.js',
      'agent-assets/codex-connector/main.js',
      'agent-assets/claude-code-connector/main.js',
      'agent-assets/workbuddy-connector/main.js',
      'agent-assets/opencode-connector/plugin.js',
      'agent-assets/hermes-connector/main.js',
      'agent-assets/cline-connector/plugin.js',
      'agent-assets/openclaw-connector/plugin.js',
      'agent-assets/openclaw-connector/build/Release/secure_files.node',
    ]) {
      assert.equal(Number(lstatSync(join(sourceRoot, ...relativePath.split('/')), { bigint: true }).mode & 0o777n), 0o600);
    }
    assert.equal(existsSync(join(sourceRoot, 'core', 'database-backup-entry.js')), false);
    assert.equal(existsSync(join(sourceRoot, 'core', 'database-checkpoint-entry.js')), false);
    assert.equal(Number(lstatSync(join(sourceRoot, 'core', 'database-checkpoint'), { bigint: true }).mode & 0o777n), 0o700);
  }
  let sandbox = mkdtempSync(join(tmpdir(), 'sapilume-development-generation-'));
  try {
    sandbox = realpathSync.native(sandbox);
    const copiedRoot = join(sandbox, 'generation');
    const instanceRoot = join(sandbox, 'instance');
    const dataDir = join(instanceRoot, 'data');
    const profilesRoot = join(sandbox, 'profiles');
    const temporaryRoot = join(dataDir, 'tmp');
    cpSync(sourceRoot, copiedRoot, { recursive: true, dereference: false, verbatimSymlinks: true });
    mkdirSync(instanceRoot, { mode: 0o700 });
    mkdirSync(dataDir, { mode: 0o700 });
    for (const directory of [
      temporaryRoot,
      profilesRoot,
      join(profilesRoot, 'AppData', 'Roaming'),
      join(profilesRoot, 'AppData', 'Local'),
      join(profilesRoot, 'codex'),
      join(profilesRoot, 'claude'),
      join(profilesRoot, 'opencode'),
      join(profilesRoot, 'hermes'),
      join(profilesRoot, 'cline'),
      join(profilesRoot, 'openclaw'),
    ]) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
    }
    const port = await unusedLoopbackPort();
    const networkPermission = process.allowedNodeEnvironmentFlags.has('--allow-net') ? ['--allow-net=127.0.0.1'] : [];
    const childEnvironment = {
      HOME: profilesRoot,
      USERPROFILE: profilesRoot,
      APPDATA: join(profilesRoot, 'AppData', 'Roaming'),
      LOCALAPPDATA: join(profilesRoot, 'AppData', 'Local'),
      CODEX_HOME: join(profilesRoot, 'codex'),
      CLAUDE_CONFIG_DIR: join(profilesRoot, 'claude'),
      OPENCODE_CONFIG_DIR: join(profilesRoot, 'opencode'),
      HERMES_HOME: join(profilesRoot, 'hermes'),
      CLINE_HOME: join(profilesRoot, 'cline'),
      OPENCLAW_STATE_DIR: join(profilesRoot, 'openclaw'),
      OPENCLAW_CONFIG_PATH: join(profilesRoot, 'openclaw', 'openclaw.json'),
      PATH: '',
      NODE_PATH: '',
      TMPDIR: temporaryRoot,
      TEMP: temporaryRoot,
      TMP: temporaryRoot,
      SAPILUME_SMOKE_ROOT: copiedRoot,
      SAPILUME_SMOKE_DATA: dataDir,
      SAPILUME_SMOKE_PORT: String(port),
      SAPILUME_SMOKE_REPO: repoRoot,
    };
    if (process.platform === 'win32') {
      childEnvironment.SystemRoot = process.env.SystemRoot ?? 'C:\\Windows';
      if (process.env.ComSpec !== undefined) childEnvironment.ComSpec = process.env.ComSpec;
    }
    const result = spawnSync(
      process.execPath,
      [
        '--permission',
        `--allow-fs-read=${copiedRoot}`,
        `--allow-fs-read=${instanceRoot}`,
        `--allow-fs-read=${profilesRoot}`,
        `--allow-fs-write=${instanceRoot}`,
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
        timeout: smokeChildTimeoutMs,
        env: childEnvironment,
      },
    );
    const diagnostic = [
      `spawnError=${result.error?.message ?? 'none'}`,
      `signal=${result.signal ?? 'none'}`,
      `status=${String(result.status)}`,
      `stdout=${result.stdout}`,
      `stderr=${result.stderr}`,
    ].join('\n');
    assert.equal(result.error?.code, undefined, diagnostic);
    assert.equal(result.signal, null, diagnostic);
    assert.equal(result.status, 0, diagnostic);
    assert.match(result.stderr, /SAPILUME_DEVELOPMENT_SMOKE_STAGE:core-close-complete/u);
    assert.match(result.stderr, /SAPILUME_DEVELOPMENT_SMOKE_STAGE:packaged-context-worker-legal-and-invalid-complete/u);
    assert.deepEqual(JSON.parse(result.stdout), { schema: 'DEVELOPMENT_EXECUTABLE_SMOKE_V1', health: 200, ui: 200 });
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});
