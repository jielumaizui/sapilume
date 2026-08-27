import { cliProcessInvocation, windowsCliNotFound } from '../agent-connector/cli-process-invocation.js';
import { runCliProcess } from '../agent-connector/cli-process-runner.js';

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
  async run(input: HermesCliRunInput): Promise<{ readonly output: string | null; readonly error: string | null }> {
    const invocation = cliProcessInvocation({
      executable: input.executable,
      args: input.args,
      environment: { ...process.env, HERMES_HOME: input.hermesHome },
    });
    const { error, stdout, stderr } = await runCliProcess({
      invocation,
      timeoutMs: input.timeoutMs,
      signal: input.signal,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (error === null) return { output: stdout, error: null };
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || windowsCliNotFound(error as NodeJS.ErrnoException, stderr)
      ? { output: null, error: null }
      : { output: null, error: error.message };
  }
}
