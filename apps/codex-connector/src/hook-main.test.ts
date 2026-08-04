import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const mainPath = join(here, '..', 'dist', 'main.js');
const fixturesDir = join(here, '..', 'test-fixtures');

interface HookRun {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

function runHookBridge(stdin: string): Promise<HookRun> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [mainPath, '--hook'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', rejectRun);
    // When the bridge rejects an oversized payload it destroys stdin; the
    // parent's remaining writes then raise EPIPE, which is expected.
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') {
        rejectRun(error);
      }
    });
    child.once('close', (code) => {
      resolveRun({
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        exitCode: code,
      });
    });
    child.stdin.write(stdin);
    child.stdin.end();
  });
}

function fixture(name: string): string {
  return readFileSync(join(fixturesDir, name), 'utf8');
}

describe('hook bridge process', () => {
  it('answers a valid SessionStart payload with an empty object and exit 0', async () => {
    const run = await runHookBridge(fixture('session-start-startup.json'));
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({});
  });

  it('answers a valid Stop payload with an empty object and exit 0', async () => {
    const run = await runHookBridge(fixture('stop.json'));
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({});
  });

  it('fails open on garbage input: empty object, exit 0, diagnostic on stderr', async () => {
    const run = await runHookBridge('this is not json');
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({});
    expect(run.stderr).toMatch(/invalid/i);
  });

  it('fails open on an oversized payload', async () => {
    const run = await runHookBridge(`{"pad":"${'x'.repeat(9 * 1024 * 1024)}"}`);
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({});
    expect(run.stderr).toMatch(/bounded size/);
  });
});
