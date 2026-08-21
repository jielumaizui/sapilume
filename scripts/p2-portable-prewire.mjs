import { createHash, scrypt } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, constants, fsyncSync, openSync, writeSync } from 'node:fs';
import { cpus, release, totalmem, type } from 'node:os';
import { isAbsolute, resolve } from 'node:path';

import { PNPM_VERSION } from './node-toolchain-contract.mjs';
import { EIGHT_GIB, MEBIBYTE, ONE_GIB, PORTABLE_SCRYPT_CANDIDATE } from './p2-portable-prewire-contract.mjs';
import { requirePublishedNodeRuntime } from './node-toolchain-runtime.mjs';

const NODE_VERSION = 'v24.19.0';
const WARMUP_RUNS = 3;
const MEASURED_RUNS = 30;
const CANDIDATE = PORTABLE_SCRYPT_CANDIDATE;
const repositoryRoot = resolve(import.meta.dirname, '..');
const fixtureDescriptor = Buffer.from(
  [
    '{"kdf":{"N":131072,"dkLen":32,"maxmem":268435456,"p":1,"r":8},"measuredRuns":30',
    ',"schema":"PORTABLE_PREWIRE_FIXTURE_V1","streamBytes":[1073741824,8589934592],"warmupRuns":3}',
  ].join(''),
  'utf8',
);

function fail(message) {
  throw new Error(`PORTABLE_PREWIRE_FAILED: ${message}`);
}

function receiptPath(argv) {
  if (argv.length === 0) return undefined;
  if (argv.length !== 2 || argv[0] !== '--receipt' || !isAbsolute(argv[1])) {
    fail('usage: [--receipt <new-absolute-receipt-path>]');
  }
  return resolve(argv[1]);
}

function writeReceipt(path, receipt) {
  const descriptor = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(descriptor, `${JSON.stringify(receipt)}\n`);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

async function withPeakRss(operation) {
  let peakRssBytes = process.memoryUsage.rss();
  const monitor = setInterval(() => {
    peakRssBytes = Math.max(peakRssBytes, process.memoryUsage.rss());
  }, 5);
  monitor.unref();
  const startedAt = process.hrtime.bigint();
  const cpuStarted = process.cpuUsage();
  try {
    const result = await operation();
    peakRssBytes = Math.max(peakRssBytes, process.memoryUsage.rss());
    const cpuUsed = process.cpuUsage(cpuStarted);
    return {
      result,
      elapsedMs: Number(process.hrtime.bigint() - startedAt) / 1_000_000,
      cpuMs: (cpuUsed.user + cpuUsed.system) / 1_000,
      peakRssBytes,
    };
  } finally {
    clearInterval(monitor);
  }
}

async function scryptMeasurement() {
  const passphrase = Buffer.from('Sapilume portable archive benchmark passphrase', 'utf8');
  const salt = Buffer.alloc(32, 0x53);
  const measured = await withPeakRss(
    async () =>
      new Promise((resolve, reject) => {
        scrypt(passphrase, salt, CANDIDATE.dkLen, CANDIDATE, (error, derived) => {
          if (error !== null) reject(error);
          else resolve(derived);
        });
      }),
  );
  Buffer.from(measured.result).fill(0);
  return { elapsedMs: measured.elapsedMs, cpuMs: measured.cpuMs, peakRssBytes: measured.peakRssBytes };
}

async function syntheticStreamingMeasurement(totalBytes) {
  const chunk = Buffer.alloc(MEBIBYTE, 0x5a);
  const measured = await withPeakRss(async () => {
    const digest = createHash('sha256');
    let processedBytes = 0;
    while (processedBytes < totalBytes) {
      const bytes = Math.min(chunk.length, totalBytes - processedBytes);
      digest.update(chunk.subarray(0, bytes));
      processedBytes += bytes;
    }
    return digest.digest('hex');
  });
  return {
    bytes: totalBytes,
    elapsedMs: measured.elapsedMs,
    cpuMs: measured.cpuMs,
    peakRssBytes: measured.peakRssBytes,
    digest: measured.result,
  };
}

function percentile95(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.ceil(sorted.length * 0.95) - 1];
}

function percentile99(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.ceil(sorted.length * 0.99) - 1];
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)];
}

function receiptCommit() {
  try {
    const commit = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: repositoryRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (!/^[0-9a-f]{40}$/u.test(commit)) fail('Git did not return an exact commit');
    return commit;
  } catch {
    fail('the pre-wire receipt requires an exact Git commit');
  }
}

function hardware() {
  const cpu = cpus()[0];
  return {
    os: `${type()} ${release()}`,
    cpuModel: cpu?.model ?? 'unavailable',
    logicalCpuCount: cpus().length,
    memoryBytes: totalmem(),
  };
}

async function main() {
  requirePublishedNodeRuntime();
  const outputPath = receiptPath(process.argv.slice(2));
  if (process.version !== NODE_VERSION) fail(`requires Node ${NODE_VERSION}`);
  for (let run = 0; run < WARMUP_RUNS; run += 1) await scryptMeasurement();
  const measurements = [];
  for (let run = 0; run < MEASURED_RUNS; run += 1) measurements.push(await scryptMeasurement());
  const scryptP95Ms = percentile95(measurements.map((measurement) => measurement.elapsedMs));
  const scryptP99Ms = percentile99(measurements.map((measurement) => measurement.elapsedMs));
  const scryptMedianMs = median(measurements.map((measurement) => measurement.elapsedMs));
  const scryptPeakRssBytes = Math.max(...measurements.map((measurement) => measurement.peakRssBytes));
  const streaming = [await syntheticStreamingMeasurement(ONE_GIB), await syntheticStreamingMeasurement(EIGHT_GIB)];
  const passed = scryptP95Ms <= 2000 && scryptPeakRssBytes <= 256 * MEBIBYTE && streaming[1].peakRssBytes <= 512 * MEBIBYTE;
  const receipt = {
    schema: 'PORTABLE_PREWIRE_RECEIPT_V1',
    result: passed ? 'PASSED' : 'FAILED',
    nodeVersion: process.version,
    pnpmVersion: PNPM_VERSION,
    platform: process.platform,
    arch: process.arch,
    commit: receiptCommit(),
    hardware: hardware(),
    fixtureSha256: createHash('sha256').update(fixtureDescriptor).digest('hex'),
    kdf: CANDIDATE,
    warmupRuns: WARMUP_RUNS,
    measuredRuns: MEASURED_RUNS,
    measurements,
    scryptMedianMs,
    scryptP95Ms,
    scryptP99Ms,
    scryptPeakRssBytes,
    streaming,
    thresholds: {
      scryptP95Ms: 2_000,
      scryptPeakRssBytes: 256 * MEBIBYTE,
      eightGiBStreamPeakRssBytes: 512 * MEBIBYTE,
    },
    thresholdRationale:
      'Frozen C pre-wire limits: all 30 scrypt measurements and both exact synthetic streams must pass without buffering the archive or inventory.',
  };
  if (outputPath !== undefined) writeReceipt(outputPath, receipt);
  process.stdout.write(`${JSON.stringify(receipt)}\n`);
  if (!passed) fail('candidate exceeded a frozen scrypt or streaming resource limit');
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
