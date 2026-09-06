import { describe, expect, it, vi } from 'vitest';
import { observeResponsiveOperation } from '../../performance/backup-responsive-observation.mjs';

function observationFixture(ticks: readonly number[], terminalAt: number) {
  let nowMs = 0;
  let scheduled: (() => void) | null = null;
  const tracker = {
    begin: () => undefined,
    status: () => ({ state: 'RUNNING', phase: 'COPY' }),
    end: () => undefined,
  };
  return observeResponsiveOperation(
    tracker,
    'CREATE',
    async () => {
      for (const tick of ticks) {
        nowMs = tick;
        scheduled?.();
      }
      nowMs = terminalAt;
    },
    {
      now: () => nowMs,
      memoryUsage: () => ({ rss: 0 }),
      setInterval: (callback) => {
        scheduled = callback;
        return 1;
      },
      clearInterval: () => {
        scheduled = null;
      },
    },
  );
}

describe('backup responsiveness terminal sampling', () => {
  it('exposes a blocking tail after normal timer ticks to both existing responsiveness budgets', async () => {
    const result = await observationFixture([10, 20], 620);

    expect(Math.max(...result.lagSamples)).toBe(590);
    expect(Math.max(...result.progressIntervalsMs)).toBe(600);
    expect(Math.max(...result.lagSamples) <= 50 && Math.max(...result.progressIntervalsMs) <= 500).toBe(false);
  });

  it('keeps uniformly sampled progress within the existing budgets', async () => {
    const result = await observationFixture([10, 20, 30, 40], 45);

    expect(Math.max(...result.lagSamples)).toBe(0);
    expect(Math.max(...result.progressIntervalsMs)).toBe(10);
    expect(Math.max(...result.lagSamples) <= 50 && Math.max(...result.progressIntervalsMs) <= 500).toBe(true);
  });

  it('measures this operation current-RSS peak instead of the process lifetime high-water mark', async () => {
    let nowMs = 0;
    let currentRss = 100 * 1024 * 1024;
    let scheduled: (() => void) | null = null;
    const historicalResourceUsage = vi.fn(() => ({ maxRSS: 500 * 1024 }));
    const environment = {
      now: () => nowMs,
      memoryUsage: () => ({ rss: currentRss }),
      setInterval: (callback: () => void) => {
        scheduled = callback;
        return 1;
      },
      clearInterval: () => {
        scheduled = null;
      },
      // A pre-existing lifetime maxRSS is deliberately available but is
      // not part of the current-operation measurement contract.
      resourceUsage: historicalResourceUsage,
    };
    const result = await observeResponsiveOperation(
      {
        begin: () => undefined,
        status: () => ({ state: 'RUNNING', phase: 'COPY' }),
        end: () => undefined,
      },
      'CREATE',
      async (observeWorker) => {
        currentRss = 400 * 1024 * 1024;
        nowMs = 10;
        scheduled?.();
        observeWorker(200 * 1024 * 1024);
        currentRss = 250 * 1024 * 1024;
        nowMs = 20;
      },
      environment,
    );

    expect(result).toMatchObject({
      mainRssBaselineBytes: 100 * 1024 * 1024,
      mainRssPeakBytes: 400 * 1024 * 1024,
      mainRssPeakDeltaBytes: 300 * 1024 * 1024,
      workerRssPeakBytes: 200 * 1024 * 1024,
      rssDeltaBytes: 500 * 1024 * 1024,
      rssAggregation: 'MAIN_PEAK_DELTA_PLUS_WORKER_PEAK',
    });
    expect(historicalResourceUsage).not.toHaveBeenCalled();
  });
});
