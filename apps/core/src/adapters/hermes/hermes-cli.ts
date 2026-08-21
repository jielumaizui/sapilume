import { execFile } from 'node:child_process';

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
      execFile(
        input.executable,
        [...input.args],
        {
          timeout: input.timeoutMs,
          signal: input.signal,
          windowsHide: true,
          env: { ...process.env, HERMES_HOME: input.hermesHome },
          maxBuffer: 64 * 1024 * 1024,
        },
        (error, stdout) => {
          if (error) {
            const code = (error as NodeJS.ErrnoException).code;
            resolveRun(code === 'ENOENT' ? { output: null, error: null } : { output: null, error: error.message });
            return;
          }
          resolveRun({ output: stdout, error: null });
        },
      );
    });
  }
}
