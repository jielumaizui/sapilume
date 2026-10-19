import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { observeContext } from './core-chain-metrics.js';
import { createPerformanceCore, seedPerformanceCorpus, settlePerformanceMaintenance } from './core-chain-performance-fixture.js';

const { outputRoot } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const outputRoot = mkdtempSync(join(tmpdir(), 'sapilume-context-checkpoint-contract-'));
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

it('keeps a real pack decision cognition-index write bounded as the audit history grows', async () => {
  const fixture = await createPerformanceCore();
  let observer: ReturnType<typeof observeContext> | undefined;
  try {
    const { size } = await seedPerformanceCorpus(fixture, 'S04');
    await settlePerformanceMaintenance(fixture);
    const db = fixture.core.stack.db;
    const receiver = fixture.agents.find((agent) => agent.agentType === 'codex')!;
    observer = observeContext(fixture, size);
    let expectedText: string | null = null;
    let expectedOracle: unknown;
    for (let ordinal = 0; ordinal < 81; ordinal++) {
      // Functional mechanism test only: isolate the final WAL extent so its
      // page membership is exact. Performance runs never do this truncation.
      if (ordinal === 80) db.checkpointWriteAheadLog();
      observer.reset();
      const delivery = await receiver.connector.deliverContext(
        { ...receiver.native, nativeTurnId: `checkpoint-contract-${ordinal}`, taskText: 'Orchard irrigation policy', cwdHint: null },
        receiver.secret,
        new AbortController().signal,
      );
      expect(delivery.outcome).toBe('PREPARED');
      const observed = observer.read();
      expect(observed.selectionCalls).toBe(1);
      if (ordinal === 0) {
        expectedText = delivery.contextText;
        expectedOracle = observed.oracle;
      }
      expect(delivery.contextText).toBe(expectedText);
      expect(observed.oracle).toEqual(expectedOracle);
    }
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM ct_context_packs')!.n).toBe(81);
    const decisionIndex = new Set(
      db
        .all<{ pageno: number }>("SELECT pageno FROM dbstat WHERE name IN ('ct_context_decisions_cognition', 'ct_context_decisions_pack_cognition')")
        .map((row) => row.pageno),
    );
    const primaryIndex = new Set(
      db.all<{ pageno: number }>("SELECT pageno FROM dbstat WHERE name='sqlite_autoindex_ct_context_decisions_1'").map((row) => row.pageno),
    );
    const primaryTouched = new Set<number>();
    const wal = readFileSync(join(fixture.options.dataDir, 'sapilume.db-wal'));
    const pageSize = wal.readUInt32BE(8);
    expect(pageSize).toBe(4096);
    const stride = pageSize + 24;
    expect((wal.length - 32) % stride).toBe(0);
    const touched = new Set<number>();
    for (let offset = 32; offset < wal.length; offset += stride) {
      const page = wal.readUInt32BE(offset);
      if (decisionIndex.has(page)) touched.add(page);
      if (primaryIndex.has(page)) primaryTouched.add(page);
    }
    console.info(
      JSON.stringify({
        decisionPrimaryIndexPagesWritten: primaryTouched.size,
        decisionCognitionIndexPagesWritten: touched.size,
        walFrames: (wal.length - 32) / stride,
      }),
    );
    // A bounded pack should write its local leaf range plus splits/ancestors,
    // not dozens of unrelated leaves from historical packs.
    expect(primaryTouched.size).toBeGreaterThan(0);
    expect(primaryTouched.size).toBeLessThanOrEqual(8);
    expect(touched.size).toBeGreaterThan(0);
    expect(touched.size).toBeLessThanOrEqual(8);
  } finally {
    observer?.close();
    await fixture.close();
  }
}, 30_000);
