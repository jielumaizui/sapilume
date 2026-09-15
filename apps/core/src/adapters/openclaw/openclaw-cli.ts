import { cliProcessInvocation } from '../agent-connector/cli-process-invocation.js';
import { CliProcessRunner } from '../agent-connector/cli-process-runner.js';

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

/** Accepts only OpenClaw's legacy or current typed absence result for one exact path. */
export function isOpenClawConfigPathAbsent(result: OpenClawCommandResult, path: string): boolean {
  if (result.exitCode === 0) return false;
  if (/\bConfig path not found\b/u.test(`${result.stdout}\n${result.stderr}`)) return true;
  try {
    const parsed = JSON.parse(result.stdout) as {
      readonly ok?: unknown;
      readonly error?: { readonly type?: unknown; readonly message?: unknown };
    };
    const prefixes = [`Config path is valid but unset: ${path}.`, `Unknown config path: ${path}.`];
    const message = parsed.error?.message;
    return (
      parsed.ok === false &&
      parsed.error?.type === 'cli_error' &&
      typeof message === 'string' &&
      prefixes.some((prefix) => message === prefix || message.startsWith(`${prefix} `))
    );
  } catch {
    return false;
  }
}

export const processOpenClawCommandRunner: OpenClawCommandRunner = {
  async run(input) {
    const invocation = cliProcessInvocation({ executable: input.executable, args: input.args, environment: input.environment });
    const { error, stdout, stderr } = await new CliProcessRunner().run({ invocation, timeoutMs: input.timeoutMs, maxBuffer: 4 * 1024 * 1024 });
    const exitCode = (error as (NodeJS.ErrnoException & { code?: number }) | null)?.code;
    if (error !== null && typeof exitCode !== 'number') throw error;
    return {
      exitCode: exitCode ?? 0,
      stdout,
      stderr,
    };
  },
};
