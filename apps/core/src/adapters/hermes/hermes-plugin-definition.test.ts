import { execFileSync, spawnSync } from 'node:child_process';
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
// hosts with python3 run it exactly as before.
const python3Available = spawnSync('python3', ['--version'], { stdio: 'ignore' }).status === 0;

describe.skipIf(!python3Available)('hermes native plugin definition', () => {
  it('defines one native plugin with bounded callback state, host notice, and no optional dependency path', () => {
    const source = hermesPluginEntrySource(expectation);
    expect(hermesPluginManifestSource()).toContain('name: sapilume');
    expect(source).toContain('ctx.register_hook("pre_llm_call", pre_llm_call)');
    expect(source).toContain('ctx.register_hook("transform_llm_output", transform_llm_output)');
    expect(source).toContain(JSON.stringify(HERMES_CONTEXT_NOTICE));
    expect(source).toContain('MAX_PENDING_SESSIONS = 128');
    expect(source).not.toMatch(/(?:stt|wake|pip install|subprocess\.check_call|state\.db|api_content)/iu);
    expect(() => execFileSync('python3', ['-c', `compile(${JSON.stringify(source)}, 'sapilume-hermes-plugin', 'exec')`])).not.toThrow();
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
def fake_run(argv, input, text, capture_output, timeout, check):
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
if not first_started.wait(1):
    raise AssertionError('first pre_llm_call did not reach the bridge')
second.start()
if second_finished.wait(0.05):
    raise AssertionError('same-session pre_llm_call was not serialized')
allow_first.set()
first.join(1)
second.join(1)
if first.is_alive() or second.is_alive():
    raise AssertionError('serialized pre_llm_call did not complete')
if results != {'turn-1': {'context': 'context/turn-1'}, 'turn-2': {'context': 'context/turn-2'}}:
    raise AssertionError(results)
first_output = namespace['transform_llm_output'](response_text='assistant/turn-1', session_id='session-1')
second_output = namespace['transform_llm_output'](response_text='assistant/turn-2', session_id='session-1')
if first_output != '[Sapilume context applied]\\n\\nassistant/turn-1' or second_output != '[Sapilume context applied]\\n\\nassistant/turn-2':
    raise AssertionError((first_output, second_output))
assistant_calls = [(request['native_turn_id'], request['payload']) for request in calls if request['action'] == 'assistant-turn']
if assistant_calls != [('turn-1', 'assistant/turn-1'), ('turn-2', 'assistant/turn-2')]:
    raise AssertionError(assistant_calls)
`;
    expect(() => execFileSync('python3', ['-c', harness], { stdio: 'pipe' })).not.toThrow();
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
def fake_run(argv, input, text, capture_output, timeout, check):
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
    expect(() => execFileSync('python3', ['-c', harness], { stdio: 'pipe' })).not.toThrow();
  });
});
