import { rmSync } from 'node:fs';
import { afterAll, expect, it, vi } from 'vitest';
import { observeContext } from './core-chain-metrics.js';
import { createPerformanceCore, seedPerformanceCorpus, settlePerformanceMaintenance } from './core-chain-performance-fixture.js';

const { outputRoot } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const outputRoot = mkdtempSync(join(tmpdir(), 'sapilume-context-observer-contract-'));
  // This functional regression has its own isolated input and is not a timed segment.
  process.env['SAPILUME_S08_PAGE_SIZE'] = '4096';
  process.env['SAPILUME_PERF_CELL'] = 'S04';
  process.env['SAPILUME_PERF_OUTPUT'] = join(outputRoot, 'observer.json');
  process.env['SAPILUME_PERF_SEGMENT'] = 'A1';
  process.env['SAPILUME_PERF_SAMPLES'] = '2';
  process.env['SAPILUME_PERF_WARMUPS'] = '0';
  process.env['SAPILUME_PERF_BLOCK'] = '0';
  delete process.env['SAPILUME_PERF_IDENTITY'];
  return { outputRoot };
});
afterAll(() => rmSync(outputRoot, { recursive: true, force: true }));

it('releases settled request history on observer reset while retaining the complete current oracle', async () => {
  const fixture = await createPerformanceCore();
  const { ContextWorkerPool } = await import('../dist/modules/context/context-worker-pool.js');
  const originalSelect = ContextWorkerPool.prototype.select;
  const originalPrepare = fixture.core.stack.context.prepare;
  const originalCommit = fixture.core.stack.context.commit;
  let observer: ReturnType<typeof observeContext> | undefined;
  try {
    const { size } = await seedPerformanceCorpus(fixture, 'S04');
    await settlePerformanceMaintenance(fixture);
    observer = observeContext(fixture, size);
    const receiver = fixture.agents.find((agent) => agent.agentType === 'codex')!;
    for (let ordinal = 0; ordinal < 2; ordinal++) {
      const delivery = await receiver.connector.deliverContext(
        { ...receiver.native, nativeTurnId: `observer-reset-${ordinal}`, taskText: 'Orchard irrigation policy', cwdHint: null },
        receiver.secret,
        new AbortController().signal,
      );
      expect(delivery.outcome).toBe('PREPARED');
      const observation = observer.read();
      expect(observation.selectionCalls).toBe(1);
      expect(observation.oracle.frame.candidates).toHaveLength(40);
      const prepared = vi.mocked(fixture.core.stack.context.prepare).mock.settledResults.at(-1);
      if (prepared?.type !== 'fulfilled') throw new Error('Expected a completed real prepare');
      const trace = prepared.value.retrievalTrace;
      const digest = trace.eligibilityDigest;
      try {
        Object.defineProperty(trace, 'eligibilityDigest', { value: 'corrupt-digest', configurable: true });
        expect(() => observer!.read()).toThrow();
      } finally {
        Object.defineProperty(trace, 'eligibilityDigest', { value: digest, configurable: true });
      }
      expect(observer.read()).toEqual(observation);
      const spies = [ContextWorkerPool.prototype.select, fixture.core.stack.context.prepare, fixture.core.stack.context.commit];
      for (const spy of spies) expect(vi.mocked(spy).mock.calls.length).toBeGreaterThan(0);
      observer.reset();
      for (const spy of spies) {
        // A previous select input and prepare promise must not stay reachable
        // through the observer after their sample has been consumed.
        expect(vi.mocked(spy).mock.calls).toHaveLength(0);
        expect(vi.mocked(spy).mock.results).toHaveLength(0);
        expect(vi.mocked(spy).mock.settledResults).toHaveLength(0);
      }
      expect(() => observer!.read()).toThrow('Real Context prepare did not finish');
    }
  } finally {
    observer?.close();
    expect(ContextWorkerPool.prototype.select).toBe(originalSelect);
    expect(fixture.core.stack.context.prepare).toBe(originalPrepare);
    expect(fixture.core.stack.context.commit).toBe(originalCommit);
    await fixture.close();
  }
}, 30_000);
