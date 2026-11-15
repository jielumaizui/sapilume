import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CoreClientError } from '@sapilume/agent-connector-bridge/core-client';
import { CLAUDE_CODE_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/claude-code-connector-extension-contract';
import { runClaudeCodeHookMain } from './hook-main.js';

const state = vi.hoisted(() => ({ connect: vi.fn(), credential: vi.fn(), gap: vi.fn() }));
vi.mock('@sapilume/agent-connector-bridge/core-client', async (original) => ({
  ...(await original<typeof import('@sapilume/agent-connector-bridge/core-client')>()),
  AgentConnectorCoreClient: { connect: state.connect },
  defaultCredentialReader: () => state.credential,
  withDesktopCoreAvailability: async (_options: unknown, operation: () => Promise<unknown>) => operation(),
}));
vi.mock('@sapilume/agent-connector-bridge/gap-diagnostics', () => ({ appendAgentConnectorGapMarker: state.gap }));
const client = {
  bootstrap: vi.fn(),
  preflight: vi.fn(),
  observeRunBoundary: vi.fn(),
  deliverContext: vi.fn(),
  event: vi.fn(),
  sessionEnded: vi.fn(),
  reportContextHandoff: vi.fn(),
};
let root: string;
let output: string[];
let errors: string[];
let failWrite: boolean;
let previousErrorListeners: Set<ReturnType<typeof process.stdout.listeners>[number]>;
beforeEach(() => {
  vi.clearAllMocks();
  root = mkdtempSync(join(tmpdir(), 'sapi-claude-entry-'));
  writeFileSync(join(root, CLAUDE_CODE_INSTALLATION_ID_FILENAME), '939e0c77-e2d2-42b2-a498-d9ab5bdcb59d');
  output = [];
  errors = [];
  failWrite = false;
  previousErrorListeners = new Set(process.stdout.listeners('error'));
  state.connect.mockResolvedValue(client);
  state.credential.mockResolvedValue('synthetic-binding');
  state.gap.mockReturnValue(true);
  client.bootstrap.mockResolvedValue({ outcome: 'CONNECTED', bindingKeychainAccount: 'synthetic-account' });
  client.preflight.mockResolvedValue({ captureEligible: true, contextEligible: true });
  client.observeRunBoundary.mockResolvedValue({ outcome: 'RECORDED' });
  client.deliverContext.mockResolvedValue({ outcome: 'PREPARED', contextText: 'synthetic context', runId: 'run-1', exposureId: 'exposure-1' });
  client.event.mockResolvedValue({ outcome: 'ACCEPTED' });
  client.sessionEnded.mockResolvedValue({ outcome: 'ENDED' });
  client.reportContextHandoff.mockResolvedValue({ outcome: 'RECORDED' });
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk, encodingOrCallback, callback) => {
    output.push(String(chunk));
    const done = typeof encodingOrCallback === 'function' ? encodingOrCallback : callback;
    const error = failWrite ? new Error('synthetic closed stdout') : undefined;
    failWrite = false;
    done?.(error);
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    errors.push(String(chunk));
    return true;
  });
});
afterEach(() => {
  for (const listener of process.stdout.listeners('error')) if (!previousErrorListeners.has(listener)) process.stdout.removeListener('error', listener);
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});
function payload(event = 'UserPromptSubmit') {
  return JSON.stringify({
    hook_event_name: event,
    session_id: 'synthetic-session',
    prompt_id: '8cc57ffe-1847-450d-93cc-480e2424b40c',
    cwd: root,
    prompt: 'synthetic prompt',
    reason: 'synthetic end',
    stop_hook_active: false,
    last_assistant_message: 'synthetic answer',
  });
}
async function launch(input = payload()) {
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(Readable.from([Buffer.from(input)]) as typeof process.stdin);
  await runClaudeCodeHookMain({ dataDir: join(root, 'data'), claudeDir: root, credentialReader: state.credential, bridgeRequestId: 'synthetic-request' });
}
it('reports prepared Context only after the native stdout callback succeeds', async () => {
  await launch();
  expect(output).toEqual(['{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"synthetic context"}}\n']);
  expect(client.reportContextHandoff).toHaveBeenCalledWith(
    expect.objectContaining({ handoff: 'REPORTED', runId: 'run-1', exposureId: 'exposure-1' }),
    'synthetic-binding',
  );
  expect(client.event).toHaveBeenCalledWith(expect.objectContaining({ payload: 'synthetic prompt', nativeEvent: null }), 'synthetic-binding');
  expect(state.gap).not.toHaveBeenCalled();
});
it('records failed stdout as FAILED and returns the fail-open empty response', async () => {
  failWrite = true;
  await launch();
  expect(client.reportContextHandoff).toHaveBeenCalledWith(expect.objectContaining({ handoff: 'FAILED' }), 'synthetic-binding');
  expect(client.reportContextHandoff).toHaveBeenCalledTimes(1);
  expect(output.at(-1)).toBe('{}\n');
  expect(errors.join('')).toContain('synthetic closed stdout');
});
it.each([false, true])('retains an honest diagnostic if the handoff report fails after stdout failure=%s', async (closed) => {
  failWrite = closed;
  client.reportContextHandoff.mockRejectedValue(new CoreClientError('SYNTHETIC_REPORT_REJECTED', 'synthetic'));
  await launch();
  expect(state.gap).toHaveBeenCalledWith(join(root, 'data'), expect.objectContaining({ eventKind: 'CONTEXT_HANDOFF', errorCode: 'SYNTHETIC_REPORT_REJECTED' }));
  expect(client.reportContextHandoff).toHaveBeenCalledWith(expect.objectContaining({ handoff: closed ? 'FAILED' : 'REPORTED' }), 'synthetic-binding');
});
it.each(['SessionStart', 'SessionEnd', 'Stop'])('routes native lifecycle %s without publishing Context', async (event) => {
  await launch(payload(event));
  expect(output).toEqual(['{}\n']);
  expect(client.deliverContext).not.toHaveBeenCalled();
  if (event === 'SessionStart') expect(client.bootstrap).toHaveBeenCalledWith(expect.objectContaining({ lifecycleSource: 'STARTUP' }));
  if (event === 'SessionEnd') expect(client.sessionEnded).toHaveBeenCalledWith(expect.objectContaining({ reason: 'synthetic end' }));
  if (event === 'Stop')
    expect(client.event).toHaveBeenCalledWith(expect.objectContaining({ payload: 'synthetic answer', finality: 'TERMINAL' }), 'synthetic-binding');
});
it('keeps both denied uses content-free and returns no Context', async () => {
  client.preflight.mockResolvedValue({ captureEligible: false, contextEligible: false });
  await launch();
  expect(output).toEqual(['{}\n']);
  expect(client.event).not.toHaveBeenCalled();
  expect(client.deliverContext).not.toHaveBeenCalled();
  expect(client.observeRunBoundary).not.toHaveBeenCalled();
});
it.each(['not json', 'x'.repeat(1024 * 1024 + 1)])('fails open for malformed or oversized native input', async (input) => {
  await launch(input);
  expect(output).toEqual(['{}\n']);
  expect(state.connect).not.toHaveBeenCalled();
  expect(errors).not.toHaveLength(0);
});
it.each(['', 'malformed-identity'])('rejects missing or malformed installation content before Core access', async (identity) => {
  writeFileSync(join(root, CLAUDE_CODE_INSTALLATION_ID_FILENAME), identity);
  await launch();
  expect(output).toEqual(['{}\n']);
  expect(state.connect).not.toHaveBeenCalled();
  expect(state.gap).toHaveBeenCalledWith(
    join(root, 'data'),
    expect.objectContaining({ errorCode: identity ? 'CLAUDE_CODE_INSTALLATION_IDENTITY_INVALID' : 'CLAUDE_CODE_INSTALLATION_IDENTITY_MISSING' }),
  );
});
it('records unknown transport errors without injecting their details as Context', async () => {
  state.connect.mockRejectedValue('synthetic unavailable');
  state.gap.mockReturnValue(false);
  await launch();
  expect(output).toEqual(['{}\n']);
  expect(state.gap).toHaveBeenCalledWith(join(root, 'data'), expect.objectContaining({ errorCode: 'BRIDGE_EVALUATION_FAILED' }));
  expect(errors.join('')).toContain('gap marker could not be persisted');
});
