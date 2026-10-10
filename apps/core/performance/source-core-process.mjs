import { monitorEventLoopDelay, PerformanceObserver, performance } from 'node:perf_hooks';
import { openControlCenter } from '../dist/composition/control-center-launcher.js';
import { coreRuntimePlatformPolicyFor } from '../dist/composition/core-runtime-platform-policy.js';
import { startCore } from '../dist/composition/root.js';
import { FakePlatformAdapter } from '../dist/platform/platform-adapter.js';
import { ISOLATED_AGENT_PROBES } from '../src/test-support/isolated-agent-probes.mjs';

const dataDir = process.env.SAPILUME_PERFORMANCE_DATA_DIR;
const port = Number(process.env.SAPILUME_PERFORMANCE_PORT);
if (!dataDir || !Number.isInteger(port) || port < 1) {
  throw new Error('source performance child requires an exact data directory and port');
}

const platform = new FakePlatformAdapter(dataDir);
process.send?.({ kind: 'startup-phase', phase: 'start-core' });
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
await new Promise((resolve) => setImmediate(resolve));
const core = await startCore({ dataDir, port, platform, runtimePlatformPolicy, autoOpen: false, ...ISOLATED_AGENT_PROBES });
process.send?.({ kind: 'startup-phase', phase: 'open-control-center' });
const opened = await openControlCenter({ runtimeRoot: dataDir }, platform);
process.send?.({
  kind: 'ready',
  canonicalUrl: opened.canonicalUrl,
  openUrl: opened.openUrl,
});

let closing = false;
const close = async () => {
  if (closing) return;
  closing = true;
  gcObserver.disconnect();
  await core.close();
  process.exit(0);
};
process.on('message', (message) => {
  if (typeof message === 'object' && message !== null && message.kind === 'start-lag') {
    gcObserver.takeRecords();
    measurementStart = performance.now();
    measurementCpu = process.cpuUsage();
    gc = { count: 0, totalMs: 0, maxMs: 0 };
    eventLoopLag.disable();
    eventLoopLag.reset();
    eventLoopLag.enable();
    process.send?.({ kind: 'lag-started', requestId: message.requestId });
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
    process.send?.({
      kind: 'lag-result',
      requestId: message.requestId,
      p99Ms: Math.max(0, eventLoopLag.percentile(99) / 1_000_000 - EVENT_LOOP_DELAY_RESOLUTION_MS),
      diagnostics,
    });
    return;
  }
  if (typeof message === 'object' && message !== null && message.kind === 'read-rss') {
    process.send?.({ kind: 'rss-result', requestId: message.requestId, rssBytes: process.memoryUsage.rss() });
    return;
  }
  if (message === 'close') void close();
});
process.on('SIGINT', () => void close());
process.on('SIGTERM', () => void close());
