import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { boundedChildProcessUnconfirmedPids, runBoundedChildProcess, type NodeIpcTransport } from '../../composition/bounded-child-process.js';
import { capabilityRuntimePlatformSupported, readCapabilityChildRss } from './quickjs-runtime.js';

const base = {
  command: process.execPath,
  cwd: '/',
  environment: {},
  stdin: null,
  deadlineMs: 2_000,
  stdoutLimitBytes: 16 * 1024,
  stderrLimitBytes: 16 * 1024,
  terminationConfirmationMs: 500,
} as const;
const nonce = randomUUID();
const transport: NodeIpcTransport = {
  kind: 'NODE_IPC',
  request: { nonce },
  cumulativeLimitBytes: 2048,
  acceptResponse: (value) => value !== null && typeof value === 'object' && 'nonce' in value && value.nonce === nonce,
};

describe('bounded NODE_IPC transport', () => {
  it('accepts one response only after a clean child exit and preserves diagnostic streams', async () => {
    const result = await runBoundedChildProcess({
      ...base,
      arguments: ['-e', 'process.on("message",m=>{process.stdout.write("diagnostic");process.send(m,()=>process.exit(0));})'],
      transport,
    });
    expect(result).toMatchObject({ status: 'COMPLETED', exitCode: 0, signal: null, ipcResponse: transport.request });
    if (result.status === 'COMPLETED') expect(result.stdout.toString()).toBe('diagnostic');
  });

  it.each([
    ['duplicate', 'process.send(m);process.send(m);setInterval(()=>{},1000);'],
    ['wrong identity', 'process.send({nonce:"wrong"});setInterval(()=>{},1000);'],
    ['oversize', 'process.send({nonce:m.nonce,body:"x".repeat(4096)});setInterval(()=>{},1000);'],
    ['absent response', 'process.exit(0);'],
  ])('terminates a real child with %s IPC', async (_name, action) => {
    expect(await runBoundedChildProcess({ ...base, arguments: ['-e', `process.on("message",m=>{${action}});`], transport })).toMatchObject({
      status: 'IPC_FAILED',
      terminationConfirmed: true,
    });
    expect(boundedChildProcessUnconfirmedPids()).toEqual([]);
  });

  it('does not settle on a response when the child remains alive', async () => {
    const result = await runBoundedChildProcess({
      ...base,
      deadlineMs: 200,
      arguments: ['-e', 'process.on("message",m=>{process.send(m);setInterval(()=>{},1000);});'],
      transport,
    });
    expect(result).toMatchObject({ status: 'TIMEOUT_TERMINATED', terminationConfirmed: true });
  });

  it('counts outbound and inbound frames together', async () => {
    const result = await runBoundedChildProcess({
      ...base,
      arguments: ['-e', 'process.on("message",m=>process.send(m));'],
      transport: { ...transport, request: { nonce: 'x'.repeat(1000) }, cumulativeLimitBytes: 1500, acceptResponse: () => true },
    });
    expect(result).toMatchObject({ status: 'IPC_FAILED', terminationConfirmed: true });
  });

  it('keeps diagnostics bounded independently from business IPC', async () => {
    expect(
      await runBoundedChildProcess({ ...base, arguments: ['-e', 'process.on("message",()=>process.stderr.write(Buffer.alloc(17000)));'], transport }),
    ).toMatchObject({ status: 'OUTPUT_LIMIT_TERMINATED', stream: 'stderr', terminationConfirmed: true });
  });
});

describe.runIf(capabilityRuntimePlatformSupported)('platform resource observation on real child', () => {
  it.runIf(process.platform === 'win32')('reads native working-set bytes and rejects invalid Windows PIDs without truncation', async () => {
    const signal = new AbortController().signal;
    expect(await readCapabilityChildRss(process.pid, signal)).toBeGreaterThan(0);
    for (const pid of [0, -1, 1.5, NaN, Infinity, 0x1_0000_0000]) {
      await expect(readCapabilityChildRss(pid, signal)).rejects.toMatchObject({ code: 'CONNECTOR_PATH_INVALID' });
    }
    expect(await readCapabilityChildRss(process.pid, AbortSignal.abort())).toBeNull();
  });

  it('samples actual RSS, kills after crossing 256MiB within 500ms and leaves no live child', async () => {
    let observedPid: number | undefined;
    const result = await runBoundedChildProcess({
      ...base,
      deadlineMs: 5_000,
      arguments: ['-e', 'const memory=Buffer.alloc(300*1024*1024,1);setInterval(()=>{memory[0]++},1000);'],
      resourceObserver: {
        sampleIntervalMs: 100,
        probeDeadlineMs: 200,
        rssLimitBytes: 256 * 1024 * 1024,
        maxConsecutiveFailures: 2,
        probe: (pid, signal) => {
          observedPid = pid;
          return readCapabilityChildRss(pid, signal);
        },
      },
    });
    expect(result).toMatchObject({ status: 'RESOURCE_LIMIT', terminationConfirmed: true });
    if (result.status !== 'RESOURCE_LIMIT' || result.resources === undefined) throw new Error('resource threshold was not crossed');
    expect(result.resources.peakRssBytes).toBeGreaterThan(256 * 1024 * 1024);
    expect(result.resources.terminationLatencyMs).toBeLessThanOrEqual(500);
    expect(result.resources.samples).toBeGreaterThan(0);
    expect(observedPid).toBeDefined();
    expect(() => process.kill(observedPid!, 0)).toThrow();
    expect(await readCapabilityChildRss(observedPid!, new AbortController().signal)).toBeNull();
    expect(boundedChildProcessUnconfirmedPids()).toEqual([]);
  }, 10_000);

  it('kills after two consecutive probe failures and aborts probes during quiescence', async () => {
    let probes = 0;
    const result = await runBoundedChildProcess({
      ...base,
      arguments: ['-e', 'setInterval(()=>{},1000)'],
      resourceObserver: {
        sampleIntervalMs: 100,
        probeDeadlineMs: 200,
        rssLimitBytes: 256 * 1024 * 1024,
        maxConsecutiveFailures: 2,
        probe: async () => {
          probes += 1;
          return null;
        },
      },
    });
    expect(result).toMatchObject({ status: 'RESOURCE_OBSERVATION_FAILED', terminationConfirmed: true });
    expect(probes).toBe(2);
    expect(boundedChildProcessUnconfirmedPids()).toEqual([]);
  });
});
