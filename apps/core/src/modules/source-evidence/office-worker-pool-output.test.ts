import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { OfficeParseWorkerPool } from './office-worker-pool.js';
import { SourceFileParserUnavailable } from './source-evidence-values.js';
import { OFFICE_CANONICAL_MAX_BYTES, OFFICE_LOCATOR_MAX_BYTES } from './worker/office-worker-protocol.js';

const directories: string[] = [];
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function stagedOutput() {
  const tempDir = mkdtempSync(join(tmpdir(), 'sapilume-office-generic-output-'));
  directories.push(tempDir);
  const pool = new OfficeParseWorkerPool({ tempDir, defaultSize: 1, maxSize: 1 });
  const paths = { inputPath: join(tempDir, 'input'), outputPath: join(tempDir, 'output'), locatorPath: join(tempDir, 'locators') };
  const canonical = Buffer.from('canonical', 'utf8');
  const locators = Buffer.from('{"format":"docx","paragraph":1}', 'utf8');
  writeFileSync(paths.outputPath, canonical);
  writeFileSync(paths.locatorPath, locators);
  const result = {
    kind: 'RESULT',
    requestId: 'staged-result',
    generation: 1,
    outcome: 'PARSED',
    canonicalByteLength: canonical.byteLength,
    canonicalSha256: createHash('sha256').update(canonical).digest('hex'),
    locatorCount: 1,
    locatorSha256: createHash('sha256').update(locators).digest('hex'),
    warnings: [],
  };
  return { pool, tempDir, paths, canonical, locators, result };
}

it('keeps the exact generic staged output and locator read caps', async () => {
  const { pool, paths, canonical, result } = stagedOutput();
  const readBack = (pool as unknown as { readBack: (result: object, paths: object) => Promise<unknown> }).readBack.bind(pool);
  await expect(readBack(result, paths)).resolves.toMatchObject({ canonicalBytes: canonical, nativeLocators: [{ format: 'docx', paragraph: 1 }] });

  writeFileSync(paths.outputPath, '');
  truncateSync(paths.outputPath, OFFICE_CANONICAL_MAX_BYTES + 1);
  await expect(readBack(result, paths)).rejects.toMatchObject({ code: 'CONNECTOR_PATH_TOO_LARGE' });

  writeFileSync(paths.outputPath, canonical);
  writeFileSync(paths.locatorPath, '');
  truncateSync(paths.locatorPath, OFFICE_LOCATOR_MAX_BYTES + 1);
  await expect(readBack(result, paths)).rejects.toMatchObject({ code: 'CONNECTOR_PATH_TOO_LARGE' });
});

it('retires the exact generic child after staged output corruption', async () => {
  vi.useFakeTimers();
  const { pool, tempDir, paths, result } = stagedOutput();
  writeFileSync(paths.outputPath, 'tampered');
  const child = { exitCode: null, signalCode: null, kill: vi.fn(() => true) };
  const rejected = vi.fn();
  const resolved = vi.fn();
  const slot = {
    child,
    generation: 1,
    stagingDir: tempDir,
    pending: {
      requestId: result.requestId,
      generation: 1,
      resolve: resolved,
      reject: rejected,
      timer: setTimeout(() => undefined, 10_000),
      paths,
    },
    reserved: true,
    retiring: false,
    faulted: false,
  };
  const receive = (pool as unknown as { receive: (target: object, message: object) => Promise<void> }).receive.bind(pool);
  await receive(slot, { ...result, canonicalByteLength: 8, canonicalSha256: '0'.repeat(64) });

  expect(resolved).not.toHaveBeenCalled();
  expect(rejected).toHaveBeenCalledExactlyOnceWith(expect.any(SourceFileParserUnavailable));
  expect(slot).toMatchObject({ pending: null, reserved: false, faulted: true, retiring: true });
  expect(child.kill.mock.calls).toEqual([['SIGTERM']]);
  await vi.advanceTimersByTimeAsync(100);
  expect(child.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
  expect(vi.getTimerCount()).toBe(0);
});
