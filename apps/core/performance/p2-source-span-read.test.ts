import { it } from 'vitest';
import { createPerformanceCore, seedPerformanceCorpus } from './core-chain-performance-fixture.js';
import { measureRetrievalSegment, segmentInput } from './core-chain-metrics.js';

const { cell } = segmentInput();
if (!/^S(0[1-9]|1[0-4])$/.test(cell)) throw new Error('Source benchmark requires S01–S14');
it(cell, async () => {
  const fixture = await createPerformanceCore();
  try {
    const { size } = await seedPerformanceCorpus(fixture, cell);
    await measureRetrievalSegment(fixture, size);
  } finally {
    await fixture.close();
  }
}, 900_000);
