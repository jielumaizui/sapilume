import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AGENT_BINDING_CREDENTIAL_SERVICE } from '@sapilume/contracts/agent-connector-contract';
import type { WorkBuddyHookPort } from './hook.js';
import type { WorkBuddyMcpPort } from './mcp.js';

const state = vi.hoisted(() => ({
  connect: vi.fn(),
  credential: vi.fn(),
  gap: vi.fn(),
  hook: vi.fn(),
  serverConnect: vi.fn(),
  withPort: undefined as undefined | (<T>(operation: (port: WorkBuddyMcpPort) => Promise<T>) => Promise<T>),
}));
vi.mock('@sapilume/agent-connector-bridge/core-client', () => ({
  AgentConnectorCoreClient: { connect: state.connect },
  defaultCredentialReader: () => state.credential,
  withDesktopCoreAvailability: async (_options: unknown, operation: () => Promise<unknown>) => operation(),
}));
vi.mock('@sapilume/agent-connector-bridge/gap-diagnostics', () => ({ appendAgentConnectorGapMarker: state.gap }));
vi.mock('./hook.js', () => ({ handleWorkBuddyHook: state.hook }));
vi.mock('./mcp.js', () => ({
  createWorkBuddyMcpServer: (withPort: typeof state.withPort) => {
    state.withPort = withPort;
    return { connect: state.serverConnect };
  },
}));
vi.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({ StdioServerTransport: class {} }));

const installationId = '939e0c77-e2d2-42b2-a498-d9ab5bdcb59d';
let root: string;
let savedArgv: string[];
let savedExitCode: typeof process.exitCode;
let output: string[];
let errors: string[];
let writeFailure: boolean;
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  root = mkdtempSync(join(tmpdir(), 'sapi-workbuddy-entry-'));
  writeFileSync(join(root, 'sapilume-installation-id'), installationId);
  savedArgv = process.argv;
  savedExitCode = process.exitCode;
  process.exitCode = 0;
  output = [];
  errors = [];
  writeFailure = false;
  state.withPort = undefined;
  state.connect.mockResolvedValue({ syntheticClient: true });
  state.credential.mockResolvedValue('synthetic-secret');
  state.serverConnect.mockResolvedValue(undefined);
  state.hook.mockImplementation(async (_hook: unknown, port: WorkBuddyHookPort) => {
    await port.bindingSecret('synthetic-account');
    await port.writeResponse({ synthetic: 'delivered' });
  });
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk, encodingOrCallback, callback) => {
    output.push(String(chunk));
    const done = typeof encodingOrCallback === 'function' ? encodingOrCallback : callback;
    const error = writeFailure ? new Error('synthetic closed pipe') : undefined;
    writeFailure = false;
    done?.(error);
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    errors.push(String(chunk));
    return true;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  process.argv = savedArgv;
  process.exitCode = savedExitCode;
  rmSync(root, { recursive: true, force: true });
});

function payload() {
  return JSON.stringify({
    hook_event_name: 'UserPromptSubmit',
    session_id: 'synthetic-session',
    generation_id: 'synthetic-turn',
    cwd: root,
    transcript_path: join(root, 'synthetic.jsonl'),
    is_internal_continuation: false,
    prompt: 'synthetic',
  });
}
async function launch(args: string[], input = payload()) {
  process.argv = [process.execPath, 'synthetic-entry', ...args];
  vi.spyOn(process, 'stdin', 'get').mockReturnValue(Readable.from([Buffer.from(input)]) as typeof process.stdin);
  await import('./main.js');
  await vi.waitFor(() => expect(output.length + errors.length + state.serverConnect.mock.calls.length).toBeGreaterThan(0));
  await new Promise<void>((resolve) => setImmediate(resolve));
}
function args(mode = '--hook') {
  return ['--profile', root, '--data-dir', join(root, 'data'), mode];
}

it.each([[], ['--profile', '--hook'], ['--profile', 'synthetic'], ['--profile', 'synthetic', '--data-dir', 'synthetic']].map((input) => ({ input })))(
  'requires explicit profile, data directory and mode before accessing native state: %j',
  async ({ input }) => {
    await launch(input);
    expect(process.exitCode).toBe(1);
    expect(errors).toEqual(['sapilume-workbuddy: startup failed\n']);
    expect(state.connect).not.toHaveBeenCalled();
    expect(state.credential).not.toHaveBeenCalled();
  },
);
it('wires the Hook through the exact installation and credential service and writes once', async () => {
  await launch(args());
  expect(state.hook).toHaveBeenCalledWith(
    expect.objectContaining({ sessionId: 'synthetic-session' }),
    expect.objectContaining({ profileRoot: root, installationId }),
  );
  expect(state.credential).toHaveBeenCalledWith(AGENT_BINDING_CREDENTIAL_SERVICE, 'synthetic-account');
  expect(state.connect).toHaveBeenCalledWith({ dataDir: join(root, 'data'), credentialReader: state.credential });
  expect(output).toEqual(['{"synthetic":"delivered"}\n']);
  expect(state.gap).not.toHaveBeenCalled();
});
it.each([
  { label: 'malformed', input: 'not json' },
  { label: 'oversized', input: 'x'.repeat(1024 * 1024 + 1) },
])('rejects $label input without connecting', async ({ input }) => {
  await launch(args(), input);
  expect(state.connect).not.toHaveBeenCalled();
  expect(state.gap).toHaveBeenCalledWith(
    join(root, 'data'),
    expect.objectContaining({ agentType: 'workbuddy', errorCode: expect.stringMatching(/^WORKBUDDY_/) }),
  );
  expect(output).toEqual(['{}\n']);
});
it('reports an invalid installation identity without contacting Core', async () => {
  writeFileSync(join(root, 'sapilume-installation-id'), 'not-an-installation');
  await launch(args());
  expect(state.connect).not.toHaveBeenCalled();
  expect(state.gap).toHaveBeenCalledWith(join(root, 'data'), expect.objectContaining({ errorCode: 'WORKBUDDY_INSTALLATION_ID_INVALID' }));
  expect(output).toEqual(['{}\n']);
});
it('reports a missing binding secret and returns an empty Hook response', async () => {
  state.credential.mockResolvedValue(null);
  await launch(args());
  expect(state.gap).toHaveBeenCalledWith(join(root, 'data'), expect.objectContaining({ errorCode: 'WORKBUDDY_BINDING_SECRET_MISSING' }));
  expect(output).toEqual(['{}\n']);
});
it('records transport failure without leaking its details into the native response', async () => {
  state.connect.mockRejectedValue(new Error('synthetic private transport detail'));
  await launch(args());
  expect(state.gap).toHaveBeenCalledWith(join(root, 'data'), expect.objectContaining({ errorCode: 'WORKBUDDY_BRIDGE_FAILED' }));
  expect(output).toEqual(['{}\n']);
});
it('does not treat a failed stdout write as delivered', async () => {
  writeFailure = true;
  await launch(args());
  expect(state.gap).toHaveBeenCalledWith(join(root, 'data'), expect.objectContaining({ errorCode: 'WORKBUDDY_BRIDGE_FAILED' }));
  expect(output).toEqual(['{"synthetic":"delivered"}\n', '{}\n']);
});
it('connects MCP with the same explicit installation and credential owner', async () => {
  await launch(args('--mcp'));
  expect(state.serverConnect).toHaveBeenCalledTimes(1);
  const result = await state.withPort!(async (port) => ({ installationId: port.installationId, secret: await port.bindingSecret('synthetic-account') }));
  expect(result).toEqual({ installationId, secret: 'synthetic-secret' });
  expect(state.credential).toHaveBeenCalledWith(AGENT_BINDING_CREDENTIAL_SERVICE, 'synthetic-account');
  expect(state.hook).not.toHaveBeenCalled();
  expect(output).toEqual([]);
});
