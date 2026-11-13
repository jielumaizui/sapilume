import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { isolatedCoreResidentBytes, measureConcurrentHttp, startIsolatedCore } from './read-model-performance-runtime.js';

it.skipIf(process.platform !== 'darwin')('reads the real isolated Core and retires its reader with the child', { timeout: 30_000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'sapilume-native-rss-integration-'));
  const failures: unknown[] = [];
  let core: Awaited<ReturnType<typeof startIsolatedCore>> | undefined;
  let retired = false;
  try {
    core = await startIsolatedCore(directory);
    const closed = new Promise<void>((resolve) => core!.child.once('close', () => resolve()));
    const health = await fetch(`${core.origin}/health/live`);
    expect(health.status).toBe(200);
    await health.arrayBuffer();
    const search = await fetch(`${core.origin}/api/v1/search?q=private%20runtime%20worker&limit=1`, {
      headers: { origin: core.origin, 'x-sapilume-web-session': core.sessionToken },
    });
    const searchBody = await search.json();
    expect(search.status).toBe(200);
    expect(searchBody).toMatchObject({
      query: 'private runtime worker',
      groups: { cognitions: [], sources: [], workshopArtifacts: [] },
      cognitionRetrieval: { state: 'CURRENT' },
    });
    for (let index = 0; index < 4; index += 1) {
      const bytes = await isolatedCoreResidentBytes(core);
      expect(Number.isSafeInteger(bytes)).toBe(true);
      expect(bytes).toBeGreaterThan(0);
      if (index < 3) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    let sampledReads = 0;
    const startupFailure = new Error('injected lag startup rejection with real native RSS');
    await expect(
      measureConcurrentHttp(
        {
          ...core,
          readResidentBytes: async (scope) => {
            sampledReads += 1;
            return core!.readResidentBytes(scope);
          },
          startLagMeasurement: async () => {
            throw startupFailure;
          },
        },
        0,
        0,
        1,
        async () => {
          throw new Error('operation must not run after lag startup rejection');
        },
      ),
    ).rejects.toBe(startupFailure);
    expect(sampledReads).toBeGreaterThanOrEqual(2);
    const readsAtFailure = sampledReads;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sampledReads).toBe(readsAtFailure);
    const measured = await measureConcurrentHttp(core, 0, 1, 2, async () => {
      const response = await fetch(`${core!.origin}/health/live`);
      expect(response.status).toBe(200);
      return (await response.arrayBuffer()).byteLength;
    });
    expect(measured.samples).toHaveLength(2);
    expect(measured.maxResponseBytes).toBeGreaterThan(0);
    expect(measured.rssDeltaBytes).toBeGreaterThanOrEqual(0);
    expect(Number.isFinite(measured.lagP99Ms)).toBe(true);
    const closing = core.close();
    expect(core.close()).toBe(closing);
    await closing;
    await closed;
    expect(() => process.kill(core!.child.pid!, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
    retired = true;
    await expect(isolatedCoreResidentBytes(core)).rejects.toThrow('disposed');
  } catch (error) {
    failures.push(error);
  } finally {
    if (core !== undefined && !retired) {
      try {
        await core.close();
        if (core.child.pid !== undefined) {
          expect(() => process.kill(core!.child.pid!, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
        }
        retired = true;
      } catch (error) {
        failures.push(error);
      }
    }
    if (retired) {
      try {
        rmSync(directory, { recursive: true, force: true });
      } catch (error) {
        failures.push(error);
      }
    }
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, 'real Core RSS verification and cleanup failed');
});
