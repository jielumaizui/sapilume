import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { OfficeParseWorkerPool } from './office-worker-pool.js';
import { officeWorkerLaunch } from './office-worker-sandbox.js';
import { SourceFileImportInvalid, SourceFileImportUnsupported, SourceFileParserUnavailable, SourceFileParseTimeout } from './source-evidence-values.js';

const workerEntryPath = fileURLToPath(new URL('../../../test-fixtures/office-worker-fixture.mjs', import.meta.url));
const pools: OfficeParseWorkerPool[] = [];
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.close()));
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

function createPool(options: { deadlineMs?: number } = {}): { pool: OfficeParseWorkerPool; tempDir: string } {
  const tempDir = mkdtempSync(join(tmpdir(), 'sapilume-office-pool-'));
  directories.push(tempDir);
  const pool = new OfficeParseWorkerPool({
    tempDir,
    workerEntryPath,
    defaultSize: 1,
    maxSize: 1,
    ...options,
  });
  pools.push(pool);
  return { pool, tempDir };
}

function staged(tempDir: string): string[] {
  return readdirSync(tempDir, { recursive: true })
    .map(String)
    .filter((name) => /(?:^|\/)(?:in|out|loc)-/.test(name));
}

describe('Office parse worker pool', () => {
  it('parses through staged temp files and returns digested outputs', async () => {
    const { pool, tempDir } = createPool();
    const result = await pool.parse('docx', Buffer.from('ok', 'utf8'));
    expect(result.canonicalBytes.toString('utf8')).toBe('fixture canonical text');
    expect(result.warnings).toEqual(['EXTERNAL_REFERENCE_SKIPPED']);
    expect(result.nativeLocators).toEqual([{ format: 'docx', paragraph: 1 }]);
    expect(staged(tempDir)).toEqual([]);
  });

  it('maps typed INVALID and UNSUPPORTED outcomes without touching outputs', async () => {
    const { pool, tempDir } = createPool();
    await expect(pool.parse('docx', Buffer.from('invalid', 'utf8'))).rejects.toBeInstanceOf(SourceFileImportInvalid);
    await expect(pool.parse('pdf', Buffer.from('no-text-layer', 'utf8'))).rejects.toMatchObject({
      code: 'SOURCE_FILE_UNSUPPORTED',
      reasonCode: 'SOURCE_FILE_NO_TEXT_LAYER',
    });
    await expect(pool.parse('pdf', Buffer.from('no-text-layer', 'utf8'))).rejects.toBeInstanceOf(SourceFileImportUnsupported);
    expect(staged(tempDir)).toEqual([]);
  });

  it('denies network and every filesystem path outside the child capability root', async () => {
    const { pool, tempDir } = createPool();
    pool.start();
    const outsideSecret = join(tempDir, 'outside-secret');
    const outsideWrite = join(tempDir, 'outside-write');
    writeFileSync(outsideSecret, 'must remain unreadable');
    symlinkSync(outsideSecret, join(tempDir, 'slot-1', 'outside-link'));
    let connections = 0;
    const server = createServer((socket) => {
      connections += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('test listener unavailable');

    const failure = await pool.parse('docx', Buffer.from(`capability-probe:${address.port}`, 'utf8')).catch((error: unknown) => error);
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));

    expect(failure).toBeInstanceOf(SourceFileImportInvalid);
    const launch = officeWorkerLaunch(workerEntryPath, tempDir, 128);
    expect(launch.execArgv.join('\u0000')).not.toContain('--allow-net');
    if (process.platform === 'darwin') expect(launch.execArgv.join('\u0000')).toContain('(deny network*)');
    expect((failure as Error).message).toMatch(/tcp=denied;udp=denied;dns=(?:denied|error:ENOTFOUND);read=denied;write=denied;symlink=denied/u);
    expect(connections).toBe(0);
    expect(existsSync(outsideWrite)).toBe(false);
    expect(readFileSync(outsideSecret, 'utf8')).toBe('must remain unreadable');
    expect(staged(tempDir)).toEqual([]);
  });

  it('terminates a busy child at the deadline and cleans staged files', async () => {
    const { pool, tempDir } = createPool({ deadlineMs: 150 });
    await expect(pool.parse('docx', Buffer.from('slow', 'utf8'))).rejects.toBeInstanceOf(SourceFileParseTimeout);
    expect(staged(tempDir)).toEqual([]);
    await expect(pool.parse('docx', Buffer.from('ok', 'utf8'))).resolves.toMatchObject({
      warnings: ['EXTERNAL_REFERENCE_SKIPPED'],
    });
  });

  it('escalates a SIGSTOPped child to SIGKILL after the deadline', async () => {
    const { pool, tempDir } = createPool({ deadlineMs: 150 });
    // POSIX: SIGSTOP makes the child unresponsive to SIGTERM, forcing the
    // SIGKILL escalation. Windows has no SIGSTOP and every child kill is
    // already a forced TerminateProcess, so the equivalent unresponsive child
    // is the busy-loop fixture that never reads stdin and never exits on its
    // own; the deadline budget and assertions stay identical on both.
    const unresponsivePayload = process.platform === 'win32' ? 'slow' : 'stop-self';
    await expect(pool.parse('docx', Buffer.from(unresponsivePayload, 'utf8'))).rejects.toBeInstanceOf(SourceFileParseTimeout);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(staged(tempDir)).toEqual([]);
    // The stopped child was killed; the pool replenished and can serve again.
    await expect(pool.parse('docx', Buffer.from('ok', 'utf8'))).resolves.toMatchObject({
      warnings: ['EXTERNAL_REFERENCE_SKIPPED'],
    });
  });

  it('rejects excess work instead of queueing or falling back to the main thread', async () => {
    const { pool } = createPool({ deadlineMs: 300 });
    const occupied = pool.parse('docx', Buffer.from('slow', 'utf8'));
    await expect(pool.parse('docx', Buffer.from('ok', 'utf8'))).rejects.toBeInstanceOf(SourceFileParserUnavailable);
    await expect(occupied).rejects.toBeInstanceOf(SourceFileParseTimeout);
  });

  it('retires a child whose staged outputs fail digest verification', async () => {
    const { pool, tempDir } = createPool();
    await expect(pool.parse('docx', Buffer.from('tampered', 'utf8'))).rejects.toBeInstanceOf(SourceFileParserUnavailable);
    expect(staged(tempDir)).toEqual([]);
    await expect(pool.parse('docx', Buffer.from('ok', 'utf8'))).resolves.toMatchObject({
      warnings: ['EXTERNAL_REFERENCE_SKIPPED'],
    });
  });

  it('fails closed on malformed locator JSONL instead of leaking a SyntaxError', async () => {
    const { pool, tempDir } = createPool();
    await expect(pool.parse('docx', Buffer.from('bad-locators', 'utf8'))).rejects.toBeInstanceOf(SourceFileParserUnavailable);
    expect(staged(tempDir)).toEqual([]);
  });

  it('sweeps stale staged files from a crashed main process on first start', async () => {
    const { pool, tempDir } = createPool();
    writeFileSync(join(tempDir, 'in-orphaned'), 'x');
    writeFileSync(join(tempDir, 'out-orphaned'), 'x');
    writeFileSync(join(tempDir, 'loc-orphaned'), 'x');
    writeFileSync(join(tempDir, 'unrelated-file'), 'x');
    await expect(pool.parse('docx', Buffer.from('ok', 'utf8'))).resolves.toMatchObject({
      warnings: ['EXTERNAL_REFERENCE_SKIPPED'],
    });
    expect(staged(tempDir)).toEqual([]);
    expect(readdirSync(tempDir)).toContain('unrelated-file');
  });

  it.each(['malformed', 'oversize'])('retires a faulty child on %s IPC', async (mode) => {
    const { pool } = createPool();
    await expect(pool.parse('docx', Buffer.from(mode, 'utf8'))).rejects.toBeInstanceOf(SourceFileParserUnavailable);
    await new Promise((resolve) => setTimeout(resolve, 25));
    await expect(pool.parse('docx', Buffer.from('ok', 'utf8'))).resolves.toMatchObject({
      warnings: ['EXTERNAL_REFERENCE_SKIPPED'],
    });
  });

  it('stops replenishing after consecutive crashes and recovers after the backoff', async () => {
    const { pool } = createPool();
    await expect(pool.parse('docx', Buffer.from('crash', 'utf8'))).rejects.toBeInstanceOf(SourceFileParserUnavailable);
    await expect(pool.parse('docx', Buffer.from('crash', 'utf8'))).rejects.toBeInstanceOf(SourceFileParserUnavailable);
    await expect(pool.parse('docx', Buffer.from('ok', 'utf8'))).rejects.toBeInstanceOf(SourceFileParserUnavailable);

    await new Promise((resolve) => setTimeout(resolve, 150));
    await expect(pool.parse('docx', Buffer.from('ok', 'utf8'))).resolves.toMatchObject({
      warnings: ['EXTERNAL_REFERENCE_SKIPPED'],
    });
  });
});
