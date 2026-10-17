import { it } from 'vitest';
import { createPerformanceCore, seedPerformanceCorpus } from './core-chain-performance-fixture.js';
import { measureRetrievalSegment, segmentInput } from './core-chain-metrics.js';

const { cell } = segmentInput();
if (!/^R0[1-6]$/.test(cell)) throw new Error('Retrieval benchmark requires R01–R06');
it(cell, async () => {
  const fixture = await createPerformanceCore();
  try {
    const { size } = await seedPerformanceCorpus(fixture, cell);
    await measureRetrievalSegment(fixture, size);
  } finally {
    await fixture.close();
  }
}, 900_000);
