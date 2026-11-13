import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { CliProcessRunner } from './cli-process-runner.js';

const describePosix = process.platform === 'win32' ? describe.skip : describe;

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

describePosix('POSIX CLI owned process retirement', () => {
  it.each(['success', 'nonzero', 'close', 'abort', 'deadline'] as const)(
    'retains a same-group writer after direct close through %s',
    async (trigger) => {
      const directory = mkdtempSync(join(tmpdir(), 'sapilume-cli-normal-close-'));
      const marker = join(directory, 'ready.json');
      const mutation = join(directory, 'mutation');
      const owner = new CliProcessRunner();
      const controller = new AbortController();
      const natural = trigger === 'success' || trigger === 'nonzero';
      let pids: { parent: number; descendant: number } | undefined;
      const descendant = [
        "const { writeFileSync } = require('node:fs'); process.send('ready'); process.disconnect();",
        `setTimeout(() => writeFileSync(process.argv[1], 'completed'), ${natural ? 700 : 10_000});`,
      ].join('\n');
      const script = [
        "const { spawn } = require('node:child_process'); const { writeFileSync } = require('node:fs');",
        `const child = spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}, process.argv[2]], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });`,
        "child.once('message', () => { writeFileSync(process.argv[1], JSON.stringify({ parent: process.pid, descendant: child.pid })); child.unref(); });",
        `process.exitCode = ${trigger === 'nonzero' ? 7 : 0};`,
      ].join('\n');
      let settled = false;
      const request = owner.run({
        invocation: { executable: process.execPath, args: ['-e', script, marker, mutation], env: {} },
        timeoutMs: trigger === 'deadline' ? 1_000 : 5_000,
        maxBuffer: 1_024,
        signal: controller.signal,
      });
      void request.then(() => {
        settled = true;
      });
      try {
        await vi.waitFor(
          () => {
            pids = JSON.parse(readFileSync(marker, 'utf8')) as { parent: number; descendant: number };
            expect(processExists(pids.parent)).toBe(false);
          },
          { interval: 10 },
        );
        expect(processExists(pids!.descendant)).toBe(true);
        expect(settled).toBe(false);
        if (trigger === 'close') await owner.close();
        if (trigger === 'abort') controller.abort();
        const result = await request;
        if (trigger === 'success') expect(result.error).toBeNull();
        else if (trigger === 'nonzero') expect(result.error).toMatchObject({ code: 7 });
        else
          expect(result.error?.message).toBe(
            trigger === 'close' ? 'AGENT_CLI_OWNER_CLOSED' : trigger === 'abort' ? 'AGENT_CLI_PROCESS_ABORTED' : 'AGENT_CLI_PROCESS_TIMEOUT',
          );
        expect(processExists(pids!.descendant)).toBe(false);
        expect(existsSync(mutation)).toBe(natural);
        await owner.close();
      } finally {
        if (pids !== undefined) {
          for (const pid of [pids.descendant, pids.parent]) if (processExists(pid)) process.kill(pid, 'SIGKILL');
        }
        await request;
        await owner.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
    15_000,
  );

  it.each(['close', 'abort', 'deadline', 'stdout', 'stderr'] as const)(
    'retires a real wrapper and its writer descendant on %s',
    async (trigger) => {
      const directory = mkdtempSync(join(tmpdir(), 'sapilume-cli-retirement-'));
      const marker = join(directory, 'ready.json');
      const owner = new CliProcessRunner();
      const controller = new AbortController();
      let pids: { parent: number; descendant: number } | undefined;
      const descendant = "process.on('SIGTERM', () => {}); process.send('ready'); setTimeout(() => process.exit(), 10000);";
      const script = [
        "const { spawn } = require('node:child_process'); const { writeFileSync } = require('node:fs');",
        "process.on('SIGTERM', () => {});",
        `const child = spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });`,
        "child.once('message', () => { writeFileSync(process.argv[1], JSON.stringify({ parent: process.pid, descendant: child.pid }));",
        trigger === 'stdout' || trigger === 'stderr' ? `setTimeout(() => process.${trigger}.write('x'.repeat(512)), 100);` : '',
        '}); setTimeout(() => process.exit(), 10000);',
      ].join('\n');
      const request = owner.run({
        invocation: { executable: process.execPath, args: ['-e', script, marker], env: {} },
        timeoutMs: trigger === 'deadline' ? 500 : 5_000,
        maxBuffer: 256,
        signal: controller.signal,
      });
      try {
        await vi.waitFor(() => {
          pids = JSON.parse(readFileSync(marker, 'utf8')) as { parent: number; descendant: number };
          expect(processExists(pids.parent)).toBe(true);
          expect(processExists(pids.descendant)).toBe(true);
        });
        if (trigger === 'close') {
          await owner.close();
          expect(processExists(pids!.parent)).toBe(false);
        } else if (trigger === 'abort') controller.abort();
        const result = await request;
        expect(result.error).not.toBeNull();
        expect(result.error?.message).toBe(
          trigger === 'close'
            ? 'AGENT_CLI_OWNER_CLOSED'
            : trigger === 'abort'
              ? 'AGENT_CLI_PROCESS_ABORTED'
              : trigger === 'deadline'
                ? 'AGENT_CLI_PROCESS_TIMEOUT'
                : `AGENT_CLI_${trigger.toUpperCase()}_LIMIT`,
        );
        await vi.waitFor(() => {
          expect(processExists(pids!.parent)).toBe(false);
          expect(processExists(pids!.descendant)).toBe(false);
        });
      } finally {
        // Retire only the exact synthetic children even when the pre-fix assertion fails.
        if (pids !== undefined) {
          for (const pid of [pids.descendant, pids.parent]) {
            if (processExists(pid)) process.kill(pid, 'SIGKILL');
          }
        }
        await request;
        await owner.close();
        rmSync(directory, { recursive: true, force: true });
      }
    },
    15_000,
  );

  it('preserves UTF-8 output and a nonzero native exit code', async () => {
    const owner = new CliProcessRunner();
    try {
      const result = await owner.run({
        invocation: {
          executable: process.execPath,
          args: ['-e', "process.stdout.write('原始输出🌱'); process.stderr.write('原始错误'); process.exitCode = 7;"],
          env: {},
        },
        timeoutMs: 1_000,
        maxBuffer: 1_024,
      });
      expect(result.stdout).toBe('原始输出🌱');
      expect(result.stderr).toBe('原始错误');
      expect(result.error).toMatchObject({ code: 7 });
    } finally {
      await owner.close();
    }
  });
});

describePosix('POSIX CLI budget and spawn compatibility', () => {
  it('preserves a zero timeout and zero output budget for a silent successful command', async () => {
    const owner = new CliProcessRunner();
    try {
      const result = await owner.run({ invocation: { executable: process.execPath, args: ['-e', ''], env: {} }, timeoutMs: 0, maxBuffer: 0 });
      expect(result).toEqual({ error: null, stdout: '', stderr: '' });
    } finally {
      await owner.close();
    }
  });
  it('settles a missing executable without leaving an owned child', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'sapilume-cli-missing-'));
    const owner = new CliProcessRunner();
    try {
      const result = await owner.run({ invocation: { executable: join(directory, 'absent'), args: [], env: {} }, timeoutMs: 1000, maxBuffer: 1024 });
      expect(result.error).toMatchObject({ code: 'ENOENT' });
      await expect(owner.close()).resolves.toBeUndefined();
    } finally {
      await owner.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
