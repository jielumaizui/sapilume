import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process';
import { cliProcessInvocation } from '../adapters/agent-connector/cli-process-invocation.js';
import { CliProcessRunner } from '../adapters/agent-connector/cli-process-runner.js';
import { terminateWindowsProcessTree } from '../adapters/agent-connector/windows-process-tree.js';
import { TestProcessResourceOwner } from './test-process-resource-owner.js';

/** Native npm shims use the same argument-safe invocation as the Windows adapters. */
export function spawnWindowsNative(executable: string, args: readonly string[], options: SpawnOptions): ChildProcess {
  const invocation = cliProcessInvocation({ executable, args, environment: options.env ?? process.env });
  return spawn(invocation.executable, [...invocation.args], { ...options, env: invocation.env, windowsHide: true });
}

export async function execWindowsNative(
  executable: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeout: number },
): Promise<void> {
  const owner = new CliProcessRunner();
  try {
    const result = await owner.run({
      invocation: cliProcessInvocation({ executable, args, environment: options.env }),
      cwd: options.cwd,
      timeoutMs: options.timeout,
      maxBuffer: 1024 * 1024,
    });
    if (result.error !== null) throw new Error(result.stderr, { cause: result.error });
  } finally {
    await owner.close();
  }
}

/** Kill the owned native process tree before waiting for the direct child's pipes. */
export class WindowsNativeProcessOwner extends TestProcessResourceOwner {
  override trackChild<T extends ChildProcess>(child: T, _ownsProcessGroup = false): T {
    return super.trackChild(child);
  }

  override async stopChild(child: ChildProcess): Promise<void> {
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      await terminateWindowsProcessTree(child.pid, true);
    }
    await super.stopChild(child);
  }
}
