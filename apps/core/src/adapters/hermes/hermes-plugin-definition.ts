import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES, AGENT_CONNECTOR_NATIVE_IDENTIFIER_MAX_LENGTH } from '@sapilume/contracts/agent-connector-contract';
import { HERMES_SAPILUME_PLUGIN_NAME } from './hermes-paths.js';

export const HERMES_PLUGIN_MANIFEST_FILENAME = 'plugin.yaml';
export const HERMES_PLUGIN_ENTRY_FILENAME = '__init__.py';
export const SAPILUME_HERMES_PLUGIN_HEADER = '# Sapilume-owned Hermes native plugin entry';
export const HERMES_CONTEXT_NOTICE = '[Sapilume context applied]';

export interface HermesPluginExpectation {
  readonly nodePath: string;
  readonly bridgeMainPath: string;
  readonly dataDir: string;
  readonly installationIdPath: string;
  readonly installationId: string;
}

function quoted(value: string): string {
  return JSON.stringify(value);
}

/** Hermes discovers this exact native-plugin manifest in <HERMES_HOME>/plugins/sapilume. */
export function hermesPluginManifestSource(): string {
  return [
    `name: ${HERMES_SAPILUME_PLUGIN_NAME}`,
    'version: 1.0.0',
    'description: Sapilume native Context and conversation connector',
    'provides_hooks:',
    '  - on_session_start',
    '  - on_session_end',
    '  - pre_llm_call',
    '  - transform_llm_output',
    '',
  ].join('\n');
}

/**
 * The Python file is the one official Hermes plugin entry. It contains no
 * durable business state: the bounded pending-turn map only joins Hermes'
 * two lifecycle callbacks, while Node/Core retain all permissions and data.
 */
export function hermesPluginEntrySource(expectation: HermesPluginExpectation): string {
  return [
    SAPILUME_HERMES_PLUGIN_HEADER,
    'import json',
    'import subprocess',
    'import threading',
    'from collections import OrderedDict',
    '',
    `NODE_PATH = ${quoted(expectation.nodePath)}`,
    `BRIDGE_MAIN_PATH = ${quoted(expectation.bridgeMainPath)}`,
    `DATA_DIR = ${quoted(expectation.dataDir)}`,
    `INSTALLATION_ID_PATH = ${quoted(expectation.installationIdPath)}`,
    `INSTALLATION_ID = ${quoted(expectation.installationId)}`,
    `CONTEXT_NOTICE = ${quoted(HERMES_CONTEXT_NOTICE)}`,
    'MAX_PENDING_SESSIONS = 128',
    'MAX_PENDING_TURNS_PER_SESSION = 8',
    `MAX_IDENTIFIER_BYTES = ${AGENT_CONNECTOR_NATIVE_IDENTIFIER_MAX_LENGTH}`,
    `MAX_PAYLOAD_BYTES = ${AGENT_CONNECTOR_EVENT_PAYLOAD_MAX_BYTES}`,
    'BRIDGE_TIMEOUT_SECONDS = 10',
    '_lock = threading.RLock()',
    '_sessions = OrderedDict()',
    '',
    'class _SessionState:',
    '    def __init__(self):',
    '        self.lock = threading.RLock()',
    '        self.turns = OrderedDict()',
    '        self.inflight = 0',
    '',
    'def _valid_identifier(value):',
    '    return isinstance(value, str) and 0 < len(value.encode("utf-8")) <= MAX_IDENTIFIER_BYTES',
    '',
    'def _valid_payload(value):',
    '    return isinstance(value, str) and len(value.encode("utf-8")) <= MAX_PAYLOAD_BYTES',
    '',
    'def _request(action, **fields):',
    '    request = {"action": action, "data_dir": DATA_DIR, "installation_id_path": INSTALLATION_ID_PATH, **fields}',
    '    try:',
    '        completed = subprocess.run(',
    '            [NODE_PATH, BRIDGE_MAIN_PATH],',
    '            input=json.dumps(request, separators=(",", ":")),',
    '            text=True,',
    '            encoding="utf-8",',
    '            capture_output=True,',
    '            timeout=BRIDGE_TIMEOUT_SECONDS,',
    '            check=False,',
    '        )',
    '        if completed.returncode != 0 or len(completed.stdout.encode("utf-8")) > MAX_PAYLOAD_BYTES:',
    '            return None',
    '        response = json.loads(completed.stdout)',
    '        return response if isinstance(response, dict) and response.get("ok") is True else None',
    '    except (OSError, subprocess.TimeoutExpired, ValueError):',
    '        return None',
    '',
    'def _gap(session_id, code):',
    '    if _valid_identifier(session_id):',
    '        _request("gap", native_session_id=session_id, error_code=code)',
    '',
    'def _acquire_session_state(session_id, create):',
    '    with _lock:',
    '        state = _sessions.get(session_id)',
    '        evicted_session_id = None',
    '        if state is None:',
    '            if not create:',
    '                return None, None',
    '            if len(_sessions) >= MAX_PENDING_SESSIONS:',
    '                evicted_session_id = next((candidate_id for candidate_id, candidate in _sessions.items() if candidate.inflight == 0), None)',
    '                if evicted_session_id is not None:',
    '                    del _sessions[evicted_session_id]',
    '                if evicted_session_id is None:',
    '                    return None, None',
    '            state = _SessionState()',
    '            _sessions[session_id] = state',
    '        _sessions.move_to_end(session_id)',
    '        state.inflight += 1',
    '        return state, evicted_session_id',
    '',
    'def _release_session_state(session_id, state):',
    '    with _lock:',
    '        state.inflight -= 1',
    '        if _sessions.get(session_id) is state and state.inflight == 0 and not state.turns:',
    '            _sessions.pop(session_id, None)',
    '',
    'def _remember(state, turn_id, context_applied):',
    '    overflowed = turn_id not in state.turns and len(state.turns) >= MAX_PENDING_TURNS_PER_SESSION',
    '    if overflowed:',
    '        state.turns.popitem(last=False)',
    '    state.turns[turn_id] = context_applied',
    '    state.turns.move_to_end(turn_id)',
    '    return overflowed',
    '',
    'def on_session_start(session_id=None, **kwargs):',
    '    if not _valid_identifier(session_id):',
    '        return None',
    '    if _request("session-start", native_session_id=session_id) is None:',
    '        _gap(session_id, "HERMES_SESSION_START_BRIDGE_FAILED")',
    '    return None',
    '',
    'def on_session_end(session_id=None, completed=None, interrupted=None, **kwargs):',
    '    if not _valid_identifier(session_id):',
    '        return None',
    '    state, evicted_session_id = _acquire_session_state(session_id, False)',
    '    if evicted_session_id is not None:',
    '        _gap(evicted_session_id, "HERMES_PENDING_SESSION_CAPACITY_REACHED")',
    '    pending_turns = 0',
    '    if state is not None:',
    '        try:',
    '            with state.lock:',
    '                pending_turns = len(state.turns)',
    '                state.turns.clear()',
    '        finally:',
    '            _release_session_state(session_id, state)',
    '    if pending_turns > 0:',
    '        _gap(session_id, "HERMES_SESSION_END_WITH_PENDING_TURNS")',
    '    reason = "hermes_session_completed" if completed is True else "hermes_session_interrupted" if interrupted is True else "hermes_session_ended"',
    '    if _request("session-end", native_session_id=session_id, reason=reason) is None:',
    '        _gap(session_id, "HERMES_SESSION_END_BRIDGE_FAILED")',
    '    return None',
    '',
    'def pre_llm_call(session_id=None, turn_id=None, user_message=None, **kwargs):',
    '    if not _valid_identifier(session_id) or not _valid_identifier(turn_id) or not _valid_payload(user_message):',
    '        _gap(session_id, "HERMES_USER_TURN_INVALID")',
    '        return None',
    '    state, evicted_session_id = _acquire_session_state(session_id, True)',
    '    if evicted_session_id is not None:',
    '        _gap(evicted_session_id, "HERMES_PENDING_SESSION_CAPACITY_REACHED")',
    '    if state is None:',
    '        _gap(session_id, "HERMES_PENDING_SESSION_CAPACITY_REACHED")',
    '        return None',
    '    try:',
    '        with state.lock:',
    '            response = _request("user-turn", native_session_id=session_id, native_turn_id=turn_id, payload=user_message)',
    '            if response is None:',
    '                _gap(session_id, "HERMES_USER_TURN_BRIDGE_FAILED")',
    '                return None',
    '            context_text = response.get("context_text")',
    '            context_applied = isinstance(context_text, str) and len(context_text) > 0',
    '            overflowed = _remember(state, turn_id, context_applied)',
    '        if overflowed:',
    '            _gap(session_id, "HERMES_PENDING_TURN_CAPACITY_REACHED")',
    '        return {"context": context_text} if context_applied else None',
    '    finally:',
    '        _release_session_state(session_id, state)',
    '',
    'def transform_llm_output(response_text=None, session_id=None, turn_id=None, **kwargs):',
    '    if not _valid_identifier(session_id) or not _valid_identifier(turn_id) or not _valid_payload(response_text):',
    '        _gap(session_id, "HERMES_ASSISTANT_TURN_INVALID")',
    '        return response_text',
    '    state, evicted_session_id = _acquire_session_state(session_id, False)',
    '    if evicted_session_id is not None:',
    '        _gap(evicted_session_id, "HERMES_PENDING_SESSION_CAPACITY_REACHED")',
    '    if state is None:',
    '        _gap(session_id, "HERMES_ASSISTANT_TURN_UNMATCHED")',
    '        return response_text',
    '    try:',
    '        with state.lock:',
    '            if turn_id not in state.turns:',
    '                _gap(session_id, "HERMES_ASSISTANT_TURN_UNMATCHED")',
    '                return response_text',
    '            context_applied = state.turns.pop(turn_id)',
    '            captured = _request("assistant-turn", native_session_id=session_id, native_turn_id=turn_id, payload=response_text)',
    '        if captured is None:',
    '            _gap(session_id, "HERMES_ASSISTANT_TURN_BRIDGE_FAILED")',
    '        return f"{CONTEXT_NOTICE}\\n\\n{response_text}" if context_applied else response_text',
    '    finally:',
    '        _release_session_state(session_id, state)',
    '',
    'def register(ctx):',
    '    ctx.register_hook("on_session_start", on_session_start)',
    '    ctx.register_hook("on_session_end", on_session_end)',
    '    ctx.register_hook("pre_llm_call", pre_llm_call)',
    '    ctx.register_hook("transform_llm_output", transform_llm_output)',
    '',
  ].join('\n');
}

export function isHermesPluginExpectationAbsolute(expectation: HermesPluginExpectation): boolean {
  return (
    isAbsolute(expectation.nodePath) &&
    isAbsolute(expectation.bridgeMainPath) &&
    isAbsolute(expectation.dataDir) &&
    isAbsolute(expectation.installationIdPath) &&
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(expectation.installationId)
  );
}

/** A data-dir scoped, non-secret installation identity; it is written once by the installer. */
export function hermesInstallationIdForDataDir(dataDir: string): string {
  const digest = createHash('sha256').update('sapilume-hermes-installation-v1\0').update(dataDir, 'utf8').digest('hex');
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

export function hermesPluginDefinitionDigest(expectation: HermesPluginExpectation): string {
  const source = `${hermesPluginManifestSource()}\0${hermesPluginEntrySource(expectation)}\0${expectation.installationId}\n`;
  return `sha256:${createHash('sha256').update(source, 'utf8').digest('hex')}`;
}
