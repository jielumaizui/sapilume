/**
 * Samples a long backup/restore operation through settlement. The explicit
 * terminal sample closes the interval after the last timer callback, so a
 * synchronous tail stall cannot disappear from lag or progress evidence.
 */
export async function observeResponsiveOperation(tracker, operation, run, environment = {}) {
  const now = environment.now ?? (() => performance.now());
  const memoryUsage = environment.memoryUsage ?? (() => process.memoryUsage());
  const scheduleInterval = environment.setInterval ?? ((callback, delayMs) => setInterval(callback, delayMs));
  const cancelInterval = environment.clearInterval ?? ((timer) => clearInterval(timer));
  const mainRssBaselineBytes = memoryUsage().rss;
  let mainRssPeakBytes = mainRssBaselineBytes;
  let workerRssPeak = 0;
  const started = now();
  const maxProgressIntervalByPhase = {};
  const lagSamples = [];
  const progressTimes = [];
  let expectedTick = started + 10;
  const sampleMainRss = () => {
    mainRssPeakBytes = Math.max(mainRssPeakBytes, memoryUsage().rss);
  };
  const sample = () => {
    sampleMainRss();
    const sampledAt = now();
    lagSamples.push(Math.max(0, sampledAt - expectedTick));
    expectedTick = sampledAt + 10;
    const state = tracker.status();
    const phase = state.state === 'RUNNING' ? state.phase : state.state;
    const interval = sampledAt - progressTimes.at(-1);
    maxProgressIntervalByPhase[phase] = Math.max(maxProgressIntervalByPhase[phase] ?? 0, interval);
    progressTimes.push(sampledAt);
    void tracker.status();
  };

  tracker.begin(operation);
  progressTimes.push(now());
  const timer = scheduleInterval(sample, 10);
  try {
    await run((residentBytes) => {
      workerRssPeak = Math.max(workerRssPeak, residentBytes);
      sampleMainRss();
    });
  } finally {
    sample();
    cancelInterval(timer);
    tracker.end();
  }
  const ended = now();
  sampleMainRss();
  const mainRssPeakDeltaBytes = Math.max(0, mainRssPeakBytes - mainRssBaselineBytes);
  return {
    elapsedMs: ended - started,
    // The child is absent at baseline, so its absolute operation peak is
    // added to this operation's main-process peak above the current baseline.
    rssDeltaBytes: mainRssPeakDeltaBytes + workerRssPeak,
    mainRssBaselineBytes,
    mainRssPeakBytes,
    mainRssPeakDeltaBytes,
    workerRssPeakBytes: workerRssPeak,
    rssAggregation: 'MAIN_PEAK_DELTA_PLUS_WORKER_PEAK',
    maxProgressIntervalByPhase,
    lagSamples,
    progressFirstMs: progressTimes[0] - started,
    progressIntervalsMs: progressTimes.slice(1).map((time, index) => time - progressTimes[index]),
  };
}
