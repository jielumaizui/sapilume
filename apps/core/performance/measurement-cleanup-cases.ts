import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as databaseModule from '../src/adapters/sqlite/database.js';
import * as harness from './read-model-performance-harness.js';
import { type IsolatedCore, measureConcurrentHttp } from './read-model-performance-runtime.js';

// These are lifecycle counterexamples, not Core, span-integrity or performance
// evidence. The formal Source suite supplies the actual private functions.
export function registerMeasurementCleanupCases(owners: {
  waitForSourceDerivation: (core: IsolatedCore, derivation: 'sources', run: number) => Promise<unknown>;
  measureIsolatedImportSample: (payload: Buffer, payloadFile: File, ordinal: number, warmups: number) => Promise<unknown>;
}): void {
  for (const owner of ['concurrent HTTP', 'Source derivation', 'Source import'] as const) {
    describe(`M-SUR-01 ${owner} cleanup`, () => {
      beforeEach(() => {
        vi.useFakeTimers();
        vi.spyOn(console, 'info').mockImplementation(() => undefined);
      });
      afterEach(() => {
        vi.clearAllTimers();
        vi.useRealTimers();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
      });

      it.each([
        'lag',
        'RSS',
        'operation',
        'lag and RSS',
        'operation and RSS',
        'undefined operation',
        'null RSS',
        'delayed RSS',
        'success',
        ...(owner === 'Source import' ? ['Core close', 'operation and Core close', 'RSS and Core close', 'operation RSS and Core close'] : []),
      ])('settles %s without residual sampling and preserves error identity', async (scenario) => {
        const lagFails = scenario === 'lag' || scenario === 'lag and RSS';
        const operationFails = [
          'operation',
          'operation and RSS',
          'undefined operation',
          'delayed RSS',
          'operation and Core close',
          'operation RSS and Core close',
        ].includes(scenario);
        const rssFails = ['RSS', 'lag and RSS', 'operation and RSS', 'null RSS', 'RSS and Core close', 'operation RSS and Core close'].includes(scenario);
        const closeFails = scenario.endsWith('Core close');
        const primaryFailure = scenario === 'undefined operation' ? undefined : new Error('original measurement failure');
        const samplingFailure = scenario === 'null RSS' ? null : new Error('original RSS failure');
        const closeFailure = new Error('original Core close failure after child retirement');
        const readsAt: number[] = [];
        let pendingRss = 0;
        let pendingOperations = 0;
        let sourceReads = 0;
        let closed = false;
        const payload = Buffer.from('synthetic measurement fixture');
        const wait = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
        const operation = vi.fn(async () => {
          pendingOperations += 1;
          try {
            await wait(40);
            if (operationFails) throw primaryFailure;
            return 7;
          } finally {
            pendingOperations -= 1;
          }
        });
        const core: IsolatedCore = {
          child: {
            get exitCode() {
              return closed ? 0 : null;
            },
          } as ChildProcess,
          dataDir: '/synthetic-not-opened',
          origin: 'http://synthetic.invalid',
          sessionToken: 'synthetic-session',
          csrfToken: 'synthetic-csrf',
          startedAtMs: performance.now(),
          bindMs: 7,
          startLagMeasurement: vi.fn(async () => {
            if (lagFails) throw primaryFailure;
          }),
          readLagP99Ms: vi.fn(async () => 3),
          readResidentBytes: vi.fn(async () => {
            expect(closed).toBe(false);
            readsAt.push(performance.now());
            if (readsAt.length === 1) return 1024;
            pendingRss += 1;
            try {
              if (scenario === 'delayed RSS') await wait(200);
              if (rssFails) throw samplingFailure;
              return 2048;
            } finally {
              pendingRss -= 1;
            }
          }),
          close: vi.fn(async () => {
            closed = true;
            if (closeFails) throw closeFailure;
          }),
        };
        vi.spyOn(harness, 'startIsolatedCore').mockResolvedValue(core);
        // The existing span assertion remains active. Its fixture is unrelated
        // to this test's sampler lifecycle and makes no span-integrity claim.
        vi.spyOn(databaseModule, 'openDatabase').mockReturnValue({
          all: () =>
            Array.from({ length: 5120 }, () => ({
              start_utf8_byte: 0,
              end_utf8_byte: 1,
              quote_sha256: createHash('sha256').update(payload.subarray(0, 1)).digest('hex'),
            })),
          close: vi.fn(),
        } as unknown as ReturnType<typeof databaseModule.openDatabase>);
        vi.stubGlobal(
          'fetch',
          vi.fn(async (url: string) => {
            if (url.endsWith('/api/v1/sources?limit=1')) {
              sourceReads += 1;
              if (owner === 'Source derivation') {
                await operation();
                if (sourceReads === 1) {
                  return Response.json({ exactQuoteReadiness: 'CURRENT', readModel: { readiness: 'UPDATING' } });
                }
              }
              return Response.json({ exactQuoteReadiness: 'CURRENT', readModel: { readiness: 'CURRENT' } });
            }
            if (url.endsWith('/health/live')) return Response.json({ status: 'ok' });
            expect(url).toBe(`${core.origin}/api/v1/sources/files`);
            await operation();
            return Response.json({ sourceId: 'synthetic-source', sourceRevisionId: 'synthetic-revision' });
          }),
        );
        let settled = false;
        const measurement =
          owner === 'concurrent HTTP'
            ? measureConcurrentHttp(core, 0, 2, 2, operation)
            : owner === 'Source derivation'
              ? owners.waitForSourceDerivation(core, 'sources', 1)
              : owners.measureIsolatedImportSample(payload, new File([new Uint8Array(payload)], 'synthetic.txt'), 0, 0);
        const outcome = measurement
          .then(
            (value) => ({ ok: true as const, value }),
            (error: unknown) => ({ ok: false as const, error }),
          )
          .finally(() => {
            settled = true;
          });
        if (scenario === 'delayed RSS') {
          await vi.advanceTimersByTimeAsync(owner === 'concurrent HTTP' ? 1100 : 150);
          expect(settled).toBe(false);
          expect(pendingRss).toBe(1);
        }
        await vi.advanceTimersByTimeAsync(1600);
        const result = await outcome;
        const failures: unknown[] = [];
        if (lagFails || operationFails) failures.push(primaryFailure);
        if (rssFails && !(owner === 'Source import' && lagFails)) failures.push(samplingFailure);
        if (failures.length === 0 && !closeFails) {
          expect(result.ok).toBe(true);
          if (!result.ok) throw result.error;
          if (owner === 'concurrent HTTP') {
            expect(result.value).toMatchObject({ samples: [40, 40, 40, 40], rssDeltaBytes: 1024, lagP99Ms: 3, maxResponseBytes: 7 });
            expect(readsAt[1]).toBe(1000);
          } else if (owner === 'Source derivation') {
            expect(result.value).toMatchObject({ elapsedMs: 180, peakRssBytes: 2048, lagP99Ms: 3, bindMs: 7 });
            expect(sourceReads).toBe(2);
          } else {
            expect(result.value).toMatchObject({ elapsedMs: 40, rssDeltaBytes: 1024, lagMs: 3 });
            expect(operation).toHaveBeenCalledOnce();
          }
          const interval = owner === 'Source import' ? 50 : 10;
          for (let index = 2; index < readsAt.length; index += 1) {
            expect(readsAt[index]! - readsAt[index - 1]!).toBe(interval);
          }
          expect(core.readLagP99Ms).toHaveBeenCalledOnce();
        } else {
          expect(result.ok).toBe(false);
          if (result.ok) throw new Error('failed measurement returned valid metrics');
          let measurementError = result.error;
          if (closeFails) {
            if (failures.length === 0) expect(result.error).toBe(closeFailure);
            else {
              expect(result.error).toBeInstanceOf(AggregateError);
              const errors = (result.error as AggregateError).errors;
              expect(errors).toHaveLength(2);
              expect(errors[1]).toBe(closeFailure);
              measurementError = errors[0];
            }
          }
          if (failures.length === 1) expect(measurementError).toBe(failures[0]);
          else if (failures.length > 1) {
            expect(measurementError).toBeInstanceOf(AggregateError);
            const errors = (measurementError as AggregateError).errors;
            expect(errors).toHaveLength(2);
            expect(errors[0]).toBe(failures[0]);
            expect(errors[1]).toBe(failures[1]);
          }
          expect(core.readLagP99Ms).toHaveBeenCalledTimes(failures.length === 0 ? 1 : 0);
        }
        if (lagFails) expect(operation).not.toHaveBeenCalled();
        const readsAtSettlement = readsAt.length;
        const operationsAtSettlement = operation.mock.calls.length;
        expect(pendingRss).toBe(0);
        expect(pendingOperations).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
        await vi.advanceTimersByTimeAsync(500);
        expect(readsAt).toHaveLength(readsAtSettlement);
        expect(operation).toHaveBeenCalledTimes(operationsAtSettlement);
        expect(vi.getTimerCount()).toBe(0);
        expect(core.close).toHaveBeenCalledTimes(owner === 'Source import' ? 1 : 0);
      });
    });
  }
}
