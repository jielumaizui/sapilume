import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { artifactMaterializationRetirements } from './artifact-materialization-retirement.js';
import { type BoundedChildProcessResult, runBoundedChildProcess } from './bounded-child-process.js';
import { inspectMacosRuntimeDependencies } from './runtime-dependency-inspector.js';
import { attestStableRuntime } from './stable-runtime-materializer.js';

vi.mock('./bounded-child-process.js', () => ({ runBoundedChildProcess: vi.fn() }));
vi.mock('./runtime-dependency-inspector.js', () => ({ inspectMacosRuntimeDependencies: vi.fn() }));
afterEach(() => vi.resetAllMocks());
const input = {
  root: '/isolated/runtime',
  entrypointRelative: 'bin/node',
  nodeVersion: '24.19.0',
  platform: 'darwin' as const,
  inventoryPaths: new Set(['bin/node', 'license']),
};
const completed = (stdout: string): BoundedChildProcessResult => ({
  status: 'COMPLETED',
  exitCode: 0,
  signal: null,
  stdout: Buffer.from(stdout),
  stderr: Buffer.alloc(0),
});

describe('stable runtime original probes through the bounded child owner', () => {
  it('preserves both exact probes and their isolation and budgets', async () => {
    vi.mocked(runBoundedChildProcess).mockResolvedValueOnce(completed('v24.19.0\n')).mockResolvedValueOnce(completed('SAPILUME_RUNTIME_CHILD_V1'));
    await attestStableRuntime(input);
    expect(inspectMacosRuntimeDependencies).toHaveBeenCalledExactlyOnceWith({
      runtimeRoot: input.root,
      executablePath: join(input.root, input.entrypointRelative),
      inventoryPaths: input.inventoryPaths,
    });
    expect(runBoundedChildProcess).toHaveBeenCalledTimes(2);
    for (const call of vi.mocked(runBoundedChildProcess).mock.calls)
      expect(call[0]).toMatchObject({
        command: join(input.root, input.entrypointRelative),
        cwd: input.root,
        environment: { HOME: input.root, PATH: '', NODE_PATH: '', TMPDIR: input.root },
        stdin: null,
        deadlineMs: 10_000,
        stdoutLimitBytes: 1024 * 1024,
        stderrLimitBytes: 1024 * 1024,
        terminationConfirmationMs: 5_000,
        retainOnUnconfirmedTermination: true,
      });
    expect(vi.mocked(runBoundedChildProcess).mock.calls.map(([call]) => call.arguments)).toEqual([
      ['--version'],
      ['-e', 'process.stdout.write("SAPILUME_RUNTIME_CHILD_V1")'],
    ]);
  });

  it.each<BoundedChildProcessResult>([
    completed('v24.18.0'),
    { status: 'COMPLETED', exitCode: 1, signal: null, stdout: Buffer.from('v24.19.0'), stderr: Buffer.alloc(0) },
    { status: 'TIMEOUT_TERMINATED', terminationConfirmed: true },
    { status: 'OUTPUT_LIMIT_TERMINATED', stream: 'stdout', terminationConfirmed: true },
    { status: 'SPAWN_FAILED', reason: 'ENOENT' },
  ])('rejects a failed version probe without starting the second probe: $status', async (result) => {
    vi.mocked(runBoundedChildProcess).mockResolvedValueOnce(result);
    await expect(attestStableRuntime(input)).rejects.toThrow('RUNTIME_NODE_VERSION_ATTESTATION_FAILED');
    expect(runBoundedChildProcess).toHaveBeenCalledTimes(1);
  });

  it('rejects extra smoke output instead of accepting a prefix', async () => {
    vi.mocked(runBoundedChildProcess).mockResolvedValueOnce(completed('v24.19.0')).mockResolvedValueOnce(completed('SAPILUME_RUNTIME_CHILD_V1extra'));
    await expect(attestStableRuntime(input)).rejects.toThrow('RUNTIME_NODE_CHILD_ATTESTATION_FAILED');
  });

  it('carries the actual unconfirmed child settlement to the artifact owner', async () => {
    let close!: () => void;
    const settlement = new Promise<void>((resolve) => {
      close = resolve;
    });
    vi.mocked(runBoundedChildProcess).mockResolvedValueOnce({ status: 'TERMINATION_UNCONFIRMED', reason: 'TIMEOUT', pid: 123, settlement });
    let failure: unknown;
    try {
      await attestStableRuntime(input);
    } catch (error) {
      failure = error;
    }
    const pending = artifactMaterializationRetirements(failure);
    expect(pending.retirements).toHaveLength(1);
    expect(runBoundedChildProcess).toHaveBeenCalledTimes(1);
    close();
    await pending.retirements[0]!.retirement;
    expect(artifactMaterializationRetirements(failure).retirements).toEqual(pending.retirements);
  });
});
