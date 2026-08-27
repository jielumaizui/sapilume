import { expect } from 'vitest';
import { percentile, type Metrics } from './read-model-performance-runtime.js';

export * from './read-model-performance-runtime.js';

export function expectLatency(
  label: string,
  metrics: Metrics,
  limits: { p95: number; p99: number; max: number; rss: number; lag: number; response: number },
): void {
  const result = {
    p50: percentile(metrics.samples, 0.5),
    p95: percentile(metrics.samples, 0.95),
    p99: percentile(metrics.samples, 0.99),
    max: Math.max(...metrics.samples),
    rssDeltaBytes: metrics.rssDeltaBytes,
    lagP99Ms: metrics.lagP99Ms,
    maxResponseBytes: metrics.maxResponseBytes,
  };
  console.info(`${label}: ${JSON.stringify(result)}`);
  expect.soft(result.p95, `${label} p95`).toBeLessThanOrEqual(limits.p95);
  expect.soft(result.p99, `${label} p99`).toBeLessThanOrEqual(limits.p99);
  expect.soft(result.max, `${label} max`).toBeLessThanOrEqual(limits.max);
  expect.soft(result.rssDeltaBytes, `${label} RSS delta`).toBeLessThanOrEqual(limits.rss);
  expect.soft(result.lagP99Ms, `${label} event-loop lag p99`).toBeLessThanOrEqual(limits.lag);
  expect.soft(result.maxResponseBytes, `${label} response bytes`).toBeLessThanOrEqual(limits.response);
}

export function reportLatency(label: string, metrics: Metrics): void {
  console.info(
    `${label}: ${JSON.stringify({
      p50: percentile(metrics.samples, 0.5),
      p95: percentile(metrics.samples, 0.95),
      p99: percentile(metrics.samples, 0.99),
      max: Math.max(...metrics.samples),
      rssDeltaBytes: metrics.rssDeltaBytes,
      lagP99Ms: metrics.lagP99Ms,
      maxResponseBytes: metrics.maxResponseBytes,
    })}`,
  );
}
