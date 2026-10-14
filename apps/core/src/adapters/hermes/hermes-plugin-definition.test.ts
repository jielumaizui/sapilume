import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  HERMES_CONTEXT_NOTICE,
  hermesInstallationIdForDataDir,
  hermesPluginDefinitionDigest,
  hermesPluginEntrySource,
  hermesPluginManifestSource,
} from './hermes-plugin-definition.js';

const expectation = {
  nodePath: '/opt/Sapilume/node',
  bridgeMainPath: '/opt/Sapilume/apps/hermes-connector/dist/main.js',
  dataDir: '/var/tmp/sapilume-data',
  installationIdPath: '/var/tmp/hermes/plugins/sapilume/.sapilume-installation-id',
  installationId: '8a5827d6-d759-43c5-93be-6e833ed0edbd',
};

// These suites really execute the generated plugin under python3. Hosts
// without a python3 interpreter cannot carry this denominator, so the suite
// gates on an availability probe instead of dropping the assertions; macOS
// hosts with Python run it exactly as before.
const pythonExecutable = process.platform === 'win32' ? 'python' : 'python3';
const python3Probe = spawnSync(pythonExecutable, ['--version'], {
  stdio: 'ignore',
  ...(process.platform === 'win32' ? { timeout: 10_000, windowsHide: true } : {}),
});
if (process.platform === 'win32' && python3Probe.error !== undefined && (python3Probe.error as NodeJS.ErrnoException).code !== 'ENOENT')
  throw python3Probe.error;
const python3Available = python3Probe.status === 0;

describe.skipIf(!python3Available)('hermes native plugin definition', () => {
  it.skipIf(process.platform !== 'win32')('round-trips Chinese and emoji through real Python and Node with an ASCII locale fallback', () => {
    const root = mkdtempSync(join(tmpdir(), 'sapilume-hermes-utf8-'));
    try {
      const bridge = join(root, 'bridge.cjs');
      writeFileSync(
        bridge,
        `const chunks = [];
process.stdin.on('data', (chunk) => chunks.push(chunk));
process.stdin.on('end', () => {
  const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  process.stdout.write(JSON.stringify({ok: true, payload: request.payload, context_text: '中文上下文😀'}));
});
`,
        'utf8',
      );
      const source = hermesPluginEntrySource({
        ...expectation,
        nodePath: process.execPath,
        bridgeMainPath: bridge,
        dataDir: root,
        installationIdPath: join(root, 'installation-id'),
      });
      const script = `
import locale
import subprocess
locale.getencoding = lambda: 'ascii'
if subprocess._text_encoding() != 'ascii':
    raise AssertionError('non-UTF-8 fallback was not established')
namespace = {}
exec(compile(${JSON.stringify(source)}, 'isolated-hermes-plugin', 'exec'), namespace)
payload = '\\u4e2d\\u6587\\U0001f600'
result = namespace['_request']('user-turn', payload=payload)
if result != {'ok': True, 'payload': payload, 'context_text': '\\u4e2d\\u6587\\u4e0a\\u4e0b\\u6587\\U0001f600'}:
    raise AssertionError(repr(result))
`;
      execFileSync(pythonExecutable, ['-X', 'utf8=0', '-c', script], {
        timeout: 15_000,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, HOME: root, USERPROFILE: root, TMP: root, TEMP: root, PYTHONUTF8: '0', PYTHONIOENCODING: 'ascii' },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('defines one native plugin with bounded callback state, host notice, and no optional dependency path', () => {
    const source = hermesPluginEntrySource(expectation);
    expect(hermesPluginManifestSource()).toContain('name: sapilume');
    expect(source).toContain('ctx.register_hook("pre_llm_call", pre_llm_call)');
    expect(source).toContain('ctx.register_hook("transform_llm_output", transform_llm_output)');
    expect(source).toContain(JSON.stringify(HERMES_CONTEXT_NOTICE));
    expect(source).toContain('MAX_PENDING_SESSIONS = 128');
    expect(source).not.toMatch(/(?:stt|wake|pip install|subprocess\.check_call|state\.db|api_content)/iu);
    expect(() =>
      execFileSync(pythonExecutable, ['-c', `compile(${JSON.stringify(source)}, 'sapilume-hermes-plugin', 'exec')`], {
        ...(process.platform === 'win32' ? { timeout: 15_000, windowsHide: true } : {}),
      }),
    ).not.toThrow();
  });

  it('pairs exact native turn IDs after a missing, duplicate or out-of-order final callback', () => {
    const source = hermesPluginEntrySource(expectation);
    const harness = `
namespace = {}
exec(compile(${JSON.stringify(source)}, 'sapilume-hermes-plugin', 'exec'), namespace)
calls = []
def request(action, **fields):
    calls.append((action, fields))
    return {"ok": True, "context_text": None}
namespace['_request'] = request
for turn in ['failed-turn', 'second', 'third']:
    namespace['pre_llm_call'](session_id='s', turn_id=turn, user_message=turn)
for turn in ['third', 'second', 'second', 'unknown']:
    namespace['transform_llm_output'](session_id='s', turn_id=turn, response_text='reply/' + turn)
namespace['transform_llm_output'](session_id='s', response_text='no identity')
actual = [(fields['native_turn_id'], fields['payload']) for action, fields in calls if action == 'assistant-turn']
assert actual == [('third', 'reply/third'), ('second', 'reply/second')], actual
assert any(action == 'gap' for action, fields in calls), calls
# Pending capacity remains bounded and a different session cannot consume this turn.
for index in range(namespace['MAX_PENDING_TURNS_PER_SESSION'] + 1):
    namespace['pre_llm_call'](session_id='bounded', turn_id='t' + str(index), user_message='bounded prompt')
assert len(namespace['_sessions']['bounded'].turns) == namespace['MAX_PENDING_TURNS_PER_SESSION']
namespace['transform_llm_output'](session_id='other', turn_id='t1', response_text='wrong session')
assert not any(action == 'assistant-turn' and fields['payload'] == 'wrong session' for action, fields in calls)
namespace['on_session_end'](session_id='bounded', completed=True)
assert 'bounded' not in namespace['_sessions']

`;
    execFileSync(pythonExecutable, ['-c', harness], { timeout: 15_000 });
  });

  it('keeps a deterministic data-dir scoped identity and exact definition digest', () => {
    expect(hermesInstallationIdForDataDir('/var/tmp/sapilume-data')).toMatch(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u);
    expect(hermesInstallationIdForDataDir('/var/tmp/sapilume-data')).toBe(hermesInstallationIdForDataDir('/var/tmp/sapilume-data'));
    expect(hermesInstallationIdForDataDir('/var/tmp/other-data')).not.toBe(hermesInstallationIdForDataDir('/var/tmp/sapilume-data'));
    expect(hermesPluginDefinitionDigest(expectation)).toMatch(/^sha256:[0-9a-f]{64}$/u);
  });

  it('serializes same-session Core requests so delayed Context never pairs an assistant reply with another turn', () => {
    const source = hermesPluginEntrySource(expectation);
    const harness = `
import json
import threading
source = ${JSON.stringify(source)}
namespace = {}
exec(compile(source, 'sapilume-hermes-plugin', 'exec'), namespace)
calls = []
first_started = threading.Event()
allow_first = threading.Event()
second_finished = threading.Event()
class Completed:
    def __init__(self, stdout):
        self.returncode = 0
        self.stdout = stdout
def fake_run(argv, input, text, encoding, capture_output, timeout, check):
    assert encoding == 'utf-8'
    request = json.loads(input)
    calls.append(request)
    if request['action'] == 'user-turn':
        if request['native_turn_id'] == 'turn-1':
            first_started.set()
            if not allow_first.wait(1):
                raise RuntimeError('first request was not released')
        return Completed(json.dumps({'ok': True, 'context_text': 'context/' + request['native_turn_id']}))
    return Completed(json.dumps({'ok': True}))
namespace['subprocess'].run = fake_run
results = {}
def pre(turn_id):
    results[turn_id] = namespace['pre_llm_call'](session_id='session-1', turn_id=turn_id, user_message='prompt/' + turn_id)
    if turn_id == 'turn-2':
        second_finished.set()
first = threading.Thread(target=pre, args=('turn-1',))
second = threading.Thread(target=pre, args=('turn-2',))
first.start()
second_started = False
try:
    if not first_started.wait(1):
        raise AssertionError('first pre_llm_call did not reach the bridge')
    second.start()
    second_started = True
    if second_finished.wait(0.05):
        raise AssertionError('same-session pre_llm_call was not serialized')
finally:
    allow_first.set()
    first.join(1)
    if second_started:
        second.join(1)
if first.is_alive() or (second_started and second.is_alive()):
    raise AssertionError('serialized pre_llm_call did not complete')
if results != {'turn-1': {'context': 'context/turn-1'}, 'turn-2': {'context': 'context/turn-2'}}:
    raise AssertionError(results)
first_output = namespace['transform_llm_output'](response_text='assistant/turn-1', session_id='session-1', turn_id='turn-1')
second_output = namespace['transform_llm_output'](response_text='assistant/turn-2', session_id='session-1', turn_id='turn-2')
if first_output != '[Sapilume context applied]\\n\\nassistant/turn-1' or second_output != '[Sapilume context applied]\\n\\nassistant/turn-2':
    raise AssertionError((first_output, second_output))
assistant_calls = [(request['native_turn_id'], request['payload']) for request in calls if request['action'] == 'assistant-turn']
if assistant_calls != [('turn-1', 'assistant/turn-1'), ('turn-2', 'assistant/turn-2')]:
    raise AssertionError(assistant_calls)
`;
    expect(() =>
      execFileSync(pythonExecutable, ['-c', harness], {
        stdio: 'pipe',
        ...(process.platform === 'win32' ? { timeout: 15_000, windowsHide: true } : {}),
      }),
    ).not.toThrow();
  });

  it('records a gap instead of silently dropping a queued turn when Hermes ends its session', () => {
    const source = hermesPluginEntrySource(expectation);
    const harness = `
import json
source = ${JSON.stringify(source)}
namespace = {}
exec(compile(source, 'sapilume-hermes-plugin', 'exec'), namespace)
calls = []
class Completed:
    def __init__(self, stdout):
        self.returncode = 0
        self.stdout = stdout
def fake_run(argv, input, text, encoding, capture_output, timeout, check):
    assert encoding == 'utf-8'
    request = json.loads(input)
    calls.append(request)
    if request['action'] == 'user-turn':
        return Completed(json.dumps({'ok': True, 'context_text': None}))
    return Completed(json.dumps({'ok': True}))
namespace['subprocess'].run = fake_run
namespace['pre_llm_call'](session_id='session-1', turn_id='turn-1', user_message='prompt')
namespace['on_session_end'](session_id='session-1', completed=True)
gaps = [request['error_code'] for request in calls if request['action'] == 'gap']
if gaps != ['HERMES_SESSION_END_WITH_PENDING_TURNS']:
    raise AssertionError(gaps)
`;
    expect(() =>
      execFileSync(pythonExecutable, ['-c', harness], {
        stdio: 'pipe',
        ...(process.platform === 'win32' ? { timeout: 15_000, windowsHide: true } : {}),
      }),
    ).not.toThrow();
  });
});
