import { execFile } from 'node:child_process';
import { cliProcessInvocation, windowsCliNotFound } from './cli-process-invocation.js';

export type CliVersionRunner = (input: {
  readonly executable: string;
  readonly timeoutMs: number;
  readonly environment: NodeJS.ProcessEnv;
}) => Promise<{ readonly output: string | null; readonly error: string | null }>;

/** One bounded process mechanism for every adapter's documented read-only version command. */
export const processCliVersionRunner: CliVersionRunner = (input) =>
  new Promise((resolveRun) => {
    const invocation = cliProcessInvocation({ executable: input.executable, args: ['--version'], environment: input.environment });
    execFile(
      invocation.executable,
      invocation.args,
      {
        timeout: input.timeoutMs,
        windowsHide: true,
        env: invocation.env,
      },
      (error, stdout, stderr) => {
        if (error) {
          const absent = (error as NodeJS.ErrnoException).code === 'ENOENT' || windowsCliNotFound(error as NodeJS.ErrnoException, stderr);
          resolveRun(absent ? { output: null, error: null } : { output: null, error: error.message });
          return;
        }
        resolveRun({ output: stdout, error: null });
      },
    );
  });
