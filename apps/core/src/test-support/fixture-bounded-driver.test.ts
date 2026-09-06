import { describe, expect, it } from 'vitest';
import { createFixtureBoundedDriver } from './fixture-bounded-driver.js';

describe('fixture-bounded test driver', () => {
  it('fails a repeated cursor finitely and aborts during teardown', () => {
    const driver = createFixtureBoundedDriver({ label: 'repeated cursor fixture', fixtureItemCount: 3, batchSize: 1 });
    let teardownCompleted = false;

    const run = () => {
      try {
        driver.recordPage({ itemCount: 1, nextCursor: 'c1' });
        driver.recordPage({ itemCount: 1, nextCursor: 'c1' });
      } finally {
        driver.dispose();
        teardownCompleted = true;
      }
    };

    expect(run).toThrow('cursor repeated: c1');
    expect(driver.signal.aborted).toBe(true);
    expect(teardownCompleted).toBe(true);
  });

  it('fails constant work finitely and aborts during teardown', () => {
    const driver = createFixtureBoundedDriver({ label: 'constant work fixture', fixtureItemCount: 2, batchSize: 1 });
    let teardownCompleted = false;

    const run = () => {
      try {
        driver.recordRemainingWork(1);
        driver.recordRemainingWork(1);
      } finally {
        driver.dispose();
        teardownCompleted = true;
      }
    };

    expect(run).toThrow('remaining work did not decrease: 1');
    expect(driver.signal.aborted).toBe(true);
    expect(teardownCompleted).toBe(true);
  });
});
