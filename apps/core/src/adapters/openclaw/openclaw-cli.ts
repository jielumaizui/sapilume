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
