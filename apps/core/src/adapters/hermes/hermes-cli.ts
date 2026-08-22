import { execFile } from 'node:child_process';
import { cliProcessInvocation, windowsCliNotFound } from '../agent-connector/cli-process-invocation.js';

export interface HermesCliRunInput {
  readonly executable: string;
  readonly args: readonly string[];
  readonly hermesHome: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal | undefined;
}

export interface HermesCliRunner {
  run(input: HermesCliRunInput): Promise<{ readonly output: string | null; readonly error: string | null }>;
}

/** The sole process port for Hermes' documented management and export commands. */
export class ProcessHermesCliRunner implements HermesCliRunner {
  run(input: HermesCliRunInput): Promise<{ readonly output: string | null; readonly error: string | null }> {
    return new Promise((resolveRun) => {
      const invocation = cliProcessInvocation({
        executable: input.executable,
        args: input.args,
        environment: { ...process.env, HERMES_HOME: input.hermesHome },
      });
      execFile(
        invocation.executable,
        invocation.args,
        {
          timeout: input.timeoutMs,
          signal: input.signal,
          windowsHide: true,
          env: invocation.env,
          maxBuffer: 64 * 1024 * 1024,
        },
        (error, stdout, stderr) => {
          if (error) {
            const code = (error as NodeJS.ErrnoException).code;
            resolveRun(
              code === 'ENOENT' || windowsCliNotFound(error as NodeJS.ErrnoException, stderr)
                ? { output: null, error: null }
                : { output: null, error: error.message },
            );
            return;
          }
          resolveRun({ output: stdout, error: null });
        },
      );
    });
  }
}
