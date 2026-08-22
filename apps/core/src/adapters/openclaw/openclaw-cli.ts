import { execFile } from 'node:child_process';
import { cliProcessInvocation } from '../agent-connector/cli-process-invocation.js';

export interface OpenClawCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface OpenClawCommandRunner {
  run(input: {
    readonly executable: string;
    readonly args: readonly string[];
    readonly environment: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
  }): Promise<OpenClawCommandResult>;
}

export const processOpenClawCommandRunner: OpenClawCommandRunner = {
  run(input) {
    return new Promise((resolveRun, rejectRun) => {
      const invocation = cliProcessInvocation({ executable: input.executable, args: input.args, environment: input.environment });
      execFile(
        invocation.executable,
        invocation.args,
        {
          env: invocation.env,
          timeout: input.timeoutMs,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          if (error && typeof (error as NodeJS.ErrnoException).code !== 'number') {
            rejectRun(error);
            return;
          }
          resolveRun({
            exitCode: typeof (error as { code?: unknown } | null)?.code === 'number' ? (error as { code: number }).code : 0,
            stdout,
            stderr,
          });
        },
      );
    });
  },
};
