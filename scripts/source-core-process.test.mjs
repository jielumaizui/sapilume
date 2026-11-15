import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const entry = fileURLToPath(new URL('../apps/core/performance/source-core-process.mjs', import.meta.url));

async function runChild(t, mode, action) {
  const dir = await mkdtemp(join(tmpdir(), 'sapilume-source-child-lifecycle-'));
  const events = join(dir, 'events.jsonl');
  const runtime = join(dir, 'runtime.mjs');
  await writeFile(
    runtime,
    `import { appendFileSync } from 'node:fs';
const mark = value => appendFileSync(${JSON.stringify(events)}, JSON.stringify(value)+'\\n');
export class FakePlatformAdapter {}
export const coreRuntimePlatformPolicyFor = () => ({});
export async function startCore() {
  mark('starting');
  process.send?.({kind:'fixture-starting'});
  if (${JSON.stringify(mode)} === 'starting-disconnect') await new Promise(resolve => setTimeout(resolve, 100));
  if (${JSON.stringify(mode)} === 'start-failure') throw new Error('start failed');
  const timer = setInterval(() => {}, 1000);
  return {close: async () => {
    mark('closed'); clearInterval(timer);
    if (${JSON.stringify(mode)} === 'open-and-close-failure') throw undefined;
  }};
}
export async function openControlCenter() {
  mark('opened');
  if (${JSON.stringify(mode)} === 'open-failure' || ${JSON.stringify(mode)} === 'open-and-close-failure') throw new Error('open failed');
  return {canonicalUrl:'http://127.0.0.1:12345',openUrl:'http://127.0.0.1:12345/#ticket'};
}
`,
  );
  const hook = join(dir, 'hook.mjs');
  await writeFile(
    hook,
    `import { registerHooks } from 'node:module';
registerHooks({resolve(specifier, context, next) {
  if (context.parentURL === ${JSON.stringify(pathToFileURL(entry).href)} && specifier === './build/source-runtime.mjs')
    return {url:${JSON.stringify(pathToFileURL(runtime).href)},shortCircuit:true};
  return next(specifier, context);
}});`,
  );
  const child = spawn(process.execPath, ['--import', hook, entry], {
    env: { ...process.env, SAPILUME_PERFORMANCE_DATA_DIR: dir, SAPILUME_PERFORMANCE_PORT: '12345' },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  let forced = false;
  const messages = [];
  child.stderr.on('data', (data) => {
    stderr += data;
  });
  child.on('message', (message) => {
    messages.push(message);
    action?.(child, message);
  });
  const deadline = setTimeout(() => {
    forced = true;
    child.kill('SIGKILL');
  }, 3000);
  t.after(async () => {
    clearTimeout(deadline);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await rm(dir, { recursive: true, force: true });
  });
  const result = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  clearTimeout(deadline);
  const recorded = (await readFile(events, 'utf8')).trim().split('\n').map(JSON.parse);
  return { ...result, forced, stderr, messages, recorded };
}

test('source measurement child closes once after normal measurement and duplicate close', async (t) => {
  const result = await runChild(t, 'normal', (child, message) => {
    if (message.kind === 'ready') child.send({ kind: 'start-lag', requestId: 'start' });
    if (message.kind === 'lag-started') child.send({ kind: 'read-lag', requestId: 'read' });
    if (message.kind === 'lag-result') {
      child.send('close');
      child.send('close');
    }
  });
  assert.equal(result.forced, false);
  assert.equal(result.code, 0);
  assert.deepEqual(result.recorded, ['starting', 'opened', 'closed']);
  assert.ok(result.messages.some((message) => message.kind === 'lag-result' && message.requestId === 'read' && message.p99Ms >= 0));
});

for (const mode of ['ready-disconnect', 'starting-disconnect']) {
  test(`source measurement child retires Core after ${mode}`, async (t) => {
    const result = await runChild(t, mode, (child, message) => {
      if (message.kind === (mode === 'ready-disconnect' ? 'ready' : 'fixture-starting')) child.disconnect();
    });
    assert.equal(result.forced, false, result.stderr);
    assert.equal(result.code, 1);
    assert.equal(result.recorded.filter((value) => value === 'closed').length, 1);
    if (mode === 'starting-disconnect') assert.equal(result.recorded.includes('opened'), false);
  });
}

for (const mode of ['start-failure', 'open-failure', 'open-and-close-failure']) {
  test(`source measurement child preserves ${mode} and retires owned resources`, async (t) => {
    const result = await runChild(t, mode);
    assert.equal(result.forced, false);
    assert.equal(result.code, 1);
    assert.equal(result.recorded.filter((value) => value === 'closed').length, mode === 'start-failure' ? 0 : 1);
    assert.match(result.stderr, mode === 'start-failure' ? /start failed/ : /open failed/);
    if (mode === 'open-and-close-failure') assert.match(result.stderr, /undefined/);
  });
}

for (const disconnect of [false, true]) {
  test(`built Core measurement lifecycle: ${disconnect ? 'parent disconnect' : 'normal close'}`, async (t) => {
    const { createServer } = await import('node:net');
    const reservation = createServer();
    await new Promise((resolve) => reservation.listen(0, '127.0.0.1', resolve));
    const port = reservation.address().port;
    await new Promise((resolve, reject) => reservation.close((error) => (error ? reject(error) : resolve())));
    const dir = await mkdtemp(join(tmpdir(), 'sapilume-real-source-lifecycle-'));
    const child = spawn(process.execPath, [entry], {
      env: { ...process.env, SAPILUME_PERFORMANCE_DATA_DIR: dir, SAPILUME_PERFORMANCE_PORT: String(port) },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    let stderr = '';
    let measured = false;
    let forced = false;
    child.stderr.on('data', (data) => {
      stderr += data;
    });
    const deadline = setTimeout(() => {
      forced = true;
      child.kill('SIGKILL');
    }, 20000);
    t.after(async () => {
      clearTimeout(deadline);
      await rm(dir, { recursive: true, force: true });
    });
    child.on('message', (message) => {
      if (message.kind === 'ready') child.send({ kind: 'start-lag', requestId: 'start' });
      if (message.kind === 'lag-started') child.send({ kind: 'read-lag', requestId: 'read' });
      if (message.kind === 'lag-result') {
        measured = true;
        if (disconnect) child.disconnect();
        else child.send('close');
      }
    });
    const result = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    clearTimeout(deadline);
    assert.equal(forced, false, stderr);
    assert.equal(measured, true, stderr);
    assert.equal(result.code, disconnect ? 1 : 0, stderr);
    assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
    const reclaimed = createServer();
    await new Promise((resolve, reject) => {
      reclaimed.once('error', reject);
      reclaimed.listen(port, '127.0.0.1', resolve);
    });
    await new Promise((resolve, reject) => reclaimed.close((error) => (error ? reject(error) : resolve())));
  });
}
