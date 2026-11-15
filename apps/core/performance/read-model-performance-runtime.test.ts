import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  bind: vi.fn(),
  children: [] as { child: ChildProcess; closed: Promise<void>; kill: ChildProcess['kill'] }[],
  killError: undefined as Error | undefined,
  exitCode: 0,
}));

// Exercise the real startup/bootstrap/reader/close owner with an ordinary HTTP
// child. This fixture is not a Core business or performance acceptance run.
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      const [executable, argumentsList, options] = args;
      if (!Array.isArray(argumentsList) || !argumentsList.some((value) => value.endsWith('/source-core-process.mjs'))) return actual.spawn(...args);
      const source = `
        const http = require('node:http');
        const port = Number(process.env.SAPILUME_PERFORMANCE_PORT);
        const server = http.createServer((request, response) => {
          request.resume(); request.on('end', () => {
            response.setHeader('Content-Type','application/json');
            response.end(JSON.stringify({sessionToken:'test-session',csrfToken:'test-csrf'}));
          });
        });
        server.listen(port,'127.0.0.1',() => process.send({
          kind:'ready',canonicalUrl:'http://127.0.0.1:'+port,
          openUrl:'http://127.0.0.1:'+port+'/#sapilume-bootstrap=test'
        }));
        process.on('message', message => { if (message === 'close') server.close(() => process.exit(${state.exitCode})); });
      `;
      const child = actual.spawn(executable, ['-e', source], options);
      const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
      const kill = child.kill.bind(child);
      child.kill = (signal) => {
        if (signal === 'SIGTERM' && state.killError !== undefined) throw state.killError;
        return kill(signal);
      };
      state.children.push({ child, closed, kill });
      return child;
    },
  };
});

vi.mock('./native/resident-reader.js', async (original) => ({
  ...(await original<typeof import('./native/resident-reader.js')>()),
  bindResidentReader: state.bind,
}));

import { isolatedCoreResidentBytes, measureConcurrentHttp, startIsolatedCore } from './read-model-performance-runtime.js';

beforeEach(async () => {
  state.killError = undefined;
  state.exitCode = 0;
  state.bind.mockReset();
  const actual = await vi.importActual<typeof import('./native/resident-reader.js')>('./native/resident-reader.js');
  state.bind.mockImplementation(actual.bindResidentReader);
});

afterEach(async () => {
  state.killError = undefined;
  const failures: unknown[] = [];
  for (const { child, closed, kill } of state.children.splice(0)) {
    let force: NodeJS.Timeout | undefined;
    try {
      if (child.exitCode === null && child.signalCode === null) {
        kill('SIGTERM');
        force = setTimeout(() => kill('SIGKILL'), 1_000);
      }
      await closed;
      if (child.pid !== undefined) expect(() => process.kill(child.pid!, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    } catch (error) {
      failures.push(error);
    } finally {
      if (force !== undefined) clearTimeout(force);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'runtime fixture cleanup failed');
});

describe.skipIf(process.platform !== 'darwin')('isolated Core Darwin RSS lifecycle', () => {
  it('binds once, reads the same reader, and closes it once with the real child', async () => {
    const actual = await vi.importActual<typeof import('./native/resident-reader.js')>('./native/resident-reader.js');
    const dispose = vi.fn();
    state.bind.mockImplementation((child: ChildProcess) => {
      const reader = actual.bindResidentReader(child);
      dispose.mockImplementation(() => reader.dispose());
      return { ...reader, dispose };
    });
    const core = await startIsolatedCore('/nonexistent-test-only-rss-fixture');
    await expect(isolatedCoreResidentBytes(core)).resolves.toBeGreaterThan(0);
    await expect(core.readResidentBytes()).resolves.toBeGreaterThan(0);
    expect(state.bind).toHaveBeenCalledTimes(1);
    const closing = core.close();
    expect(core.close()).toBe(closing);
    await closing;
    await expect(core.readResidentBytes()).rejects.toThrow('disposed');
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: 'unchanged existing child', before: 160, peak: 160, delta: 0 },
    { label: 'new child after baseline', before: 100, peak: 160, delta: 60 },
    { label: 'existing child grows', before: 160, peak: 180, delta: 20 },
  ])('measures the same owned-tree population: $label', async ({ before, peak, delta }) => {
    const core = await startIsolatedCore('/nonexistent-test-only-rss-fixture');
    const scopes: string[] = [];
    try {
      const metrics = await measureConcurrentHttp(
        {
          ...core,
          readResidentBytes: async (scope = 'core') => {
            scopes.push(scope);
            return scope === 'core' ? 100 : scopes.length === 1 ? before : peak;
          },
          startLagMeasurement: async () => undefined,
          readLagP99Ms: async () => 0,
        },
        0,
        1,
        1,
        async () => 7,
      );
      expect(metrics.rssDeltaBytes).toBe(delta);
      expect(scopes.length).toBeGreaterThan(1);
      expect(scopes.every((scope) => scope === 'tree')).toBe(true);
      expect(metrics.samples).toHaveLength(1);
    } finally {
      await core.close();
    }
  });

  it.each([undefined, null])('preserves a falsy bind failure (%s) and still retires the real child', async (failure) => {
    state.bind.mockImplementation(() => {
      throw failure;
    });
    await expect(startIsolatedCore('/nonexistent-test-only-rss-fixture')).rejects.toBe(failure);
    expect(state.children).toHaveLength(1);
    await state.children[0]!.closed;
    expect(state.children[0]!.child.signalCode).toBe('SIGTERM');
  });

  it('preserves bind and existing startup cleanup failures in their original order', async () => {
    const first = new Error('native birth read failed');
    const cleanup = new Error('injected TERM failure');
    state.bind.mockImplementation(() => {
      throw first;
    });
    state.killError = cleanup;
    await expect(startIsolatedCore('/nonexistent-test-only-rss-fixture')).rejects.toMatchObject({ errors: [first, cleanup] });
  });

  it('still closes the real child after disposal fails and retains both errors', async () => {
    const actual = await vi.importActual<typeof import('./native/resident-reader.js')>('./native/resident-reader.js');
    state.exitCode = 1;
    state.bind.mockImplementation((child: ChildProcess) => {
      const reader = actual.bindResidentReader(child);
      return {
        ...reader,
        dispose: () => {
          reader.dispose();
          throw undefined;
        },
      };
    });
    const core = await startIsolatedCore('/nonexistent-test-only-rss-fixture');
    const closing = core.close();
    expect(core.close()).toBe(closing);
    await expect(closing).rejects.toMatchObject({ errors: [undefined, expect.objectContaining({ message: expect.stringContaining('shutdown failed (1)') })] });
  });
});
