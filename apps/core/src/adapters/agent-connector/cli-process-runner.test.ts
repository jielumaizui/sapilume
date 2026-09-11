import { describe, expect, it, vi } from 'vitest';
import { CliProcessRunner } from './cli-process-runner.js';
import * as windowsProcessTree from './windows-process-tree.js';

const describeWindows = process.platform === 'win32' ? describe : describe.skip;

describe('POSIX CLI process runner baseline', () => {
  it('keeps native execFile output and exit settlement', async () => {
    const result = await new CliProcessRunner().run({
      invocation: {
        executable: process.execPath,
        args: ['-e', "process.stdout.write('baseline-out'); process.stderr.write('baseline-err')"],
        env: process.env,
      },
      timeoutMs: 1_000,
      maxBuffer: 1_024,
      platform: 'linux',
    });

    expect(result).toEqual({ error: null, stdout: 'baseline-out', stderr: 'baseline-err' });
  });
});

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function processTreeScript(afterReady = ''): string {
  return [
    "const { spawn } = require('node:child_process');",
    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });",
    "process.stdout.write(JSON.stringify({ parent: process.pid, descendant: child.pid }) + '\\n');",
    afterReady,
    'setInterval(() => {}, 1000);',
  ].join(' ');
}

function treePids(stdout: string): { readonly parent: number; readonly descendant: number } {
  return JSON.parse(stdout.split('\n')[0]!) as { parent: number; descendant: number };
}

function expectTreeStopped(tree: { readonly parent: number; readonly descendant: number }): void {
  expect(processExists(tree.parent)).toBe(false);
  expect(processExists(tree.descendant)).toBe(false);
}

async function withCliOwner(run: (owner: CliProcessRunner) => Promise<void>): Promise<void> {
  const owner = new CliProcessRunner();
  let primary: unknown = null;
  try {
    await run(owner);
  } catch (error) {
    primary = error;
  }
  try {
    await owner.close();
  } catch (cleanupError) {
    if (primary !== null) throw new AggregateError([primary, cleanupError], 'CLI runner test and cleanup failed');
    throw cleanupError;
  }
  if (primary !== null) throw primary;
}

describeWindows('Windows Agent CLI process runner', () => {
  it('terminates the wrapper and its descendant, then waits for direct close when the deadline expires', async () => {
    await withCliOwner(async (owner) => {
      const startedAt = Date.now();
      const result = await owner.run({
        invocation: { executable: process.execPath, args: ['-e', processTreeScript()], env: process.env },
        timeoutMs: 500,
        maxBuffer: 4 * 1024,
      });

      expect(result.error?.message).toBe('AGENT_CLI_PROCESS_TIMEOUT');
      expect(Date.now() - startedAt).toBeLessThan(5_000);
      expectTreeStopped(treePids(result.stdout));
    });
  });

  it('terminates the exact process tree on caller abort', async () => {
    const controller = new AbortController();
    await withCliOwner(async (owner) => {
      const request = owner.run({
        invocation: { executable: process.execPath, args: ['-e', processTreeScript()], env: process.env },
        timeoutMs: 10_000,
        maxBuffer: 4 * 1024,
        signal: controller.signal,
      });
      setTimeout(() => controller.abort(), 500);

      const result = await request;

      expect(result.error?.message).toBe('AGENT_CLI_PROCESS_ABORTED');
      expectTreeStopped(treePids(result.stdout));
    });
  });

  it.each([
    ['stdout', "setTimeout(() => process.stdout.write('x'.repeat(4096)), 50);", 'AGENT_CLI_STDOUT_LIMIT'],
    ['stderr', "setTimeout(() => process.stderr.write('x'.repeat(4096)), 50);", 'AGENT_CLI_STDERR_LIMIT'],
  ])('settles the tree after the %s cap is exceeded', async (_stream, trigger, expectedError) => {
    await withCliOwner(async (owner) => {
      const result = await owner.run({
        invocation: { executable: process.execPath, args: ['-e', processTreeScript(trigger)], env: process.env },
        timeoutMs: 10_000,
        maxBuffer: 256,
      });

      expect(result.error?.message).toBe(expectedError);
      expectTreeStopped(treePids(result.stdout));
    });
  });

  it('kills and closes the direct child before reporting a taskkill failure', async () => {
    const terminate = vi.spyOn(windowsProcessTree, 'terminateWindowsProcessTree').mockRejectedValueOnce(new Error('synthetic taskkill failure'));
    try {
      await withCliOwner(async (owner) => {
        const result = await owner.run({
          invocation: {
            executable: process.execPath,
            args: ['-e', "process.stdout.write(String(process.pid) + '\\n'); setInterval(() => {}, 1000);"],
            env: process.env,
          },
          timeoutMs: 500,
          maxBuffer: 1024,
        });
        const pid = Number(result.stdout.trim());

        expect(result.error?.message).toBe('AGENT_CLI_PROCESS_TERMINATION_FAILED');
        expect(processExists(pid)).toBe(false);
      });
    } finally {
      terminate.mockRestore();
    }
  });
});
