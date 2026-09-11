import { cliProcessInvocation, windowsCliNotFound } from './cli-process-invocation.js';
import { CliProcessRunner } from './cli-process-runner.js';

const VERSION_OUTPUT_LIMIT_BYTES = 1024 * 1024;

export type CliVersionRunner = (input: {
  readonly executable: string;
  readonly timeoutMs: number;
  readonly environment: NodeJS.ProcessEnv;
}) => Promise<{ readonly output: string | null; readonly error: string | null }>;

/** One bounded process mechanism for every adapter's documented read-only version command. */
export const processCliVersionRunner: CliVersionRunner = (input) => {
  const invocation = cliProcessInvocation({ executable: input.executable, args: ['--version'], environment: input.environment });
  return new CliProcessRunner().run({ invocation, timeoutMs: input.timeoutMs, maxBuffer: VERSION_OUTPUT_LIMIT_BYTES }).then(({ error, stdout, stderr }) => {
    if (error === null) return { output: stdout, error: null };
    const absent = (error as NodeJS.ErrnoException).code === 'ENOENT' || windowsCliNotFound(error as NodeJS.ErrnoException, stderr);
    return absent ? { output: null, error: null } : { output: null, error: error.message };
  });
};
