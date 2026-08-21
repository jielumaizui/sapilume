import { execFile } from 'node:child_process';

export type CliVersionRunner = (input: {
  readonly executable: string;
  readonly timeoutMs: number;
  readonly environment: NodeJS.ProcessEnv;
}) => Promise<{ readonly output: string | null; readonly error: string | null }>;

/** One bounded process mechanism for every adapter's documented read-only version command. */
export const processCliVersionRunner: CliVersionRunner = (input) =>
  new Promise((resolveRun) => {
    execFile(
      input.executable,
      ['--version'],
      {
        timeout: input.timeoutMs,
        windowsHide: true,
        env: input.environment,
      },
      (error, stdout) => {
        if (error) {
          resolveRun((error as NodeJS.ErrnoException).code === 'ENOENT' ? { output: null, error: null } : { output: null, error: error.message });
          return;
        }
        resolveRun({ output: stdout, error: null });
      },
    );
  });
