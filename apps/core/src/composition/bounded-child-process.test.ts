import { describe, expect, it } from 'vitest';
import { boundedChildProcessUnconfirmedPids, runBoundedChildProcess } from './bounded-child-process.js';

const base = {
  command: process.execPath,
  cwd: process.cwd(),
  environment: {},
  stdin: null,
  stderrLimitBytes: 1024,
  terminationConfirmationMs: 2_000,
} as const;

describe('bounded child process supervisor', () => {
  it('forcefully terminates a real child at the phase deadline and confirms close', async () => {
    const result = await runBoundedChildProcess({
      ...base,
      arguments: ['-e', 'setInterval(() => {}, 1000)'],
      deadlineMs: 100,
      stdoutLimitBytes: 1024,
    });

    expect(result).toMatchObject({ status: 'TIMEOUT_TERMINATED', terminationConfirmed: true });
  });

  it('stops reading and terminates a real child as soon as stdout crosses its cap', async () => {
    const result = await runBoundedChildProcess({
      ...base,
      arguments: ['-e', 'process.stdout.write(Buffer.alloc(4096))'],
      deadlineMs: 5_000,
      stdoutLimitBytes: 128,
    });

    expect(result).toMatchObject({ status: 'OUTPUT_LIMIT_TERMINATED', stream: 'stdout', terminationConfirmed: true });
  });

  it('applies the same real deadline owner at every candidate hang window without blocking the Core timer', async () => {
    const scripts = {
      TEST_HANG_BEFORE_DB: `setInterval(() => {}, 1000)`,
      TEST_HANG_IN_SQLITE: [
        `import { DatabaseSync } from 'node:sqlite'`,
        `const db = new DatabaseSync(':memory:')`,
        `db.exec('CREATE TABLE t(v); BEGIN IMMEDIATE; INSERT INTO t VALUES (1)')`,
        `setInterval(() => {}, 1000)`,
      ].join('; '),
      TEST_HANG_BEFORE_RECEIPT: `await Promise.resolve(); setInterval(() => {}, 1000)`,
      TEST_HANG_AFTER_RECEIPT: `process.stdout.write(Buffer.from([0,0,0,2,123,125])); setInterval(() => {}, 1000)`,
    } as const;
    for (const [hangPoint, script] of Object.entries(scripts)) {
      let timerAdvanced = false;
      const timer = setTimeout(() => {
        timerAdvanced = true;
      }, 10);
      const result = await runBoundedChildProcess({
        ...base,
        arguments: ['--input-type=module', '-e', script],
        deadlineMs: 100,
        stdoutLimitBytes: 1024,
      });
      clearTimeout(timer);
      expect(result, hangPoint).toMatchObject({ status: 'TIMEOUT_TERMINATED', terminationConfirmed: true });
      expect(timerAdvanced, hangPoint).toBe(true);
    }
    expect(boundedChildProcessUnconfirmedPids()).toEqual([]);
  });

  it('caps stderr incrementally and reports an absent executable as a spawn failure', async () => {
    const capped = await runBoundedChildProcess({
      ...base,
      arguments: ['-e', 'process.stderr.write(Buffer.alloc(4096))'],
      deadlineMs: 5_000,
      stdoutLimitBytes: 1024,
      stderrLimitBytes: 128,
    });
    expect(capped).toMatchObject({ status: 'OUTPUT_LIMIT_TERMINATED', stream: 'stderr', terminationConfirmed: true });
    const absent = await runBoundedChildProcess({
      ...base,
      command: '/sapilume/definitely-absent-node',
      arguments: [],
      deadlineMs: 100,
      stdoutLimitBytes: 1024,
    });
    expect(absent).toMatchObject({ status: 'SPAWN_FAILED' });
  });
});
