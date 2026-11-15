import { monitorEventLoopDelay, PerformanceObserver, performance } from 'node:perf_hooks';
import { reportBenchmarkError } from '../../../scripts/core-chain-process-lifecycle.mjs';
import { ISOLATED_AGENT_PROBES } from '../src/test-support/isolated-agent-probes.mjs';
import { coreRuntimePlatformPolicyFor, FakePlatformAdapter, openControlCenter, startCore } from './build/source-runtime.mjs';

const dataDir = process.env.SAPILUME_PERFORMANCE_DATA_DIR;
const port = Number(process.env.SAPILUME_PERFORMANCE_PORT);
if (!dataDir || !Number.isInteger(port) || port < 1) {
  throw new Error('source performance child requires an exact data directory and port');
}

const platform = new FakePlatformAdapter(dataDir);
const runtimePlatformPolicy = coreRuntimePlatformPolicyFor(process.platform === 'win32' ? 'windows' : process.platform);

const EVENT_LOOP_DELAY_RESOLUTION_MS = 10;
const eventLoopLag = monitorEventLoopDelay({ resolution: EVENT_LOOP_DELAY_RESOLUTION_MS });
let measurementStart = null;
let measurementCpu = process.cpuUsage();
let gc = { count: 0, totalMs: 0, maxMs: 0 };
const recordGc = (entries) => {
  for (const entry of entries) {
    if (measurementStart === null || entry.startTime < measurementStart) continue;
    gc.count += 1;
    gc.totalMs += entry.duration;
    gc.maxMs = Math.max(gc.maxMs, entry.duration);
  }
};
const gcObserver = new PerformanceObserver((list) => recordGc(list.getEntries()));
gcObserver.observe({ entryTypes: ['gc'] });
eventLoopLag.enable();
let core;
let settleStartup;
const startupSettled = new Promise((resolve) => {
  settleStartup = resolve;
});
let closing;
const errors = [];
const close = (primaryErrors = []) => {
  errors.push(...primaryErrors);
  if (closing !== undefined) return closing;
  closing = (async () => {
    // A disconnect can precede startCore returning its resource owner.
    await startupSettled;
    try {
      eventLoopLag.disable();
    } catch (error) {
      errors.push(error);
    }
    try {
      gcObserver.disconnect();
    } catch (error) {
      errors.push(error);
    }
    try {
      await core?.close();
    } catch (error) {
      errors.push(error);
    }
    if (errors.length > 0) {
      reportBenchmarkError(errors.length === 1 ? errors[0] : new AggregateError(errors, 'Source measurement startup and cleanup failed'));
    }
    process.exit(errors.length === 0 ? 0 : 1);
  })();
  return closing;
};
const interrupted = (reason) => {
  process.exitCode = 1;
  void close([new Error(reason)]);
};
process.on('SIGINT', () => interrupted('Source measurement interrupted by SIGINT'));
process.on('SIGTERM', () => interrupted('Source measurement interrupted by SIGTERM'));
process.on('disconnect', () => interrupted('Source measurement parent disconnected'));
const send = (message) => {
  if (closing !== undefined) return;
  if (!process.connected) {
    interrupted('Source measurement parent disconnected');
    return;
  }
  try {
    process.send(message, (error) => {
      if (error) void close([error]);
    });
  } catch (error) {
    void close([error]);
  }
};
const startupErrors = [];
try {
  send({ kind: 'startup-phase', phase: 'start-core', childElapsedMs: performance.now() });
  await new Promise((resolve) => setImmediate(resolve));
  core = await startCore({ dataDir, port, platform, runtimePlatformPolicy, autoOpen: false, ...ISOLATED_AGENT_PROBES });
  if (closing === undefined) {
    send({ kind: 'startup-phase', phase: 'open-control-center', childElapsedMs: performance.now() });
    const opened = await openControlCenter({ runtimeRoot: dataDir }, platform);
    if (closing === undefined)
      send({
        kind: 'ready',
        childElapsedMs: performance.now(),
        canonicalUrl: opened.canonicalUrl,
        openUrl: opened.openUrl,
      });
  }
} catch (error) {
  startupErrors.push(error);
} finally {
  settleStartup();
}
if (startupErrors.length > 0) await close(startupErrors);

process.on('message', (message) => {
  if (typeof message === 'object' && message !== null && message.kind === 'start-lag') {
    gcObserver.takeRecords();
    measurementStart = performance.now();
    measurementCpu = process.cpuUsage();
    gc = { count: 0, totalMs: 0, maxMs: 0 };
    eventLoopLag.disable();
    eventLoopLag.reset();
    eventLoopLag.enable();
    send({ kind: 'lag-started', requestId: message.requestId });
    return;
  }
  if (typeof message === 'object' && message !== null && message.kind === 'read-lag') {
    eventLoopLag.disable();
    recordGc(gcObserver.takeRecords());
    const cpu = process.cpuUsage(measurementCpu);
    const diagnostics = {
      windowMs: measurementStart === null ? null : performance.now() - measurementStart,
      cpuMs: (cpu.user + cpu.system) / 1_000,
      histogramCount: eventLoopLag.count,
      maxLagMs: Math.max(0, eventLoopLag.max / 1_000_000 - EVENT_LOOP_DELAY_RESOLUTION_MS),
      rssBytes: process.memoryUsage.rss(),
      gc,
    };
    measurementStart = null;
    send({
      kind: 'lag-result',
      requestId: message.requestId,
      p99Ms: Math.max(0, eventLoopLag.percentile(99) / 1_000_000 - EVENT_LOOP_DELAY_RESOLUTION_MS),
      diagnostics,
    });
    return;
  }
  if (message === 'close') void close();
});
