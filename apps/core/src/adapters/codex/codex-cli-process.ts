import { type CliProcessInvocation, cliProcessInvocation } from '../agent-connector/cli-process-invocation.js';
import { CliProcessRunner } from '../agent-connector/cli-process-runner.js';
import { processCliVersionRunner } from '../agent-connector/cli-version-runner.js';

/** One invocation owner for Codex mutations and app-server children. */
export function codexProcessInvocation(input: {
  readonly args: readonly string[];
  readonly codexHome: string;
  readonly executable?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly systemRoot?: string | undefined;
}): CliProcessInvocation {
  return cliProcessInvocation({
    executable: input.executable ?? 'codex',
    args: input.args,
    environment: { ...process.env, CODEX_HOME: input.codexHome },
    platform: input.platform,
    systemRoot: input.systemRoot,
  });
}

/** Runs mutating Codex CLI commands against one explicit, isolated CODEX_HOME. */
export interface CodexCliRunner {
  run(args: string[], codexHome: string): Promise<string>;
}

export interface CodexCliFailed {
  readonly processErrorCode?: string | number;
  readonly processSettlement?: Promise<void>;
}

export class CodexCliFailed extends Error {
  readonly code = 'CODEX_CLI_FAILED';

  constructor(args: readonly string[], detail: string, processFailure?: Error & { readonly code?: string | number | undefined }) {
    super(`codex ${args.join(' ')} failed: ${detail}`);
    this.name = 'CodexCliFailed';
    if (processFailure !== undefined) {
      Object.defineProperty(this, 'cause', { configurable: true, value: processFailure });
      if (processFailure.code !== undefined) Object.defineProperty(this, 'processErrorCode', { configurable: true, value: processFailure.code });
      if ('processSettlement' in processFailure && processFailure.processSettlement instanceof Promise) {
        Object.defineProperty(this, 'processSettlement', { configurable: true, value: processFailure.processSettlement });
      }
    }
  }
}

function isProcessCleanupFailure(error: Error & { readonly code?: string | number | undefined }): boolean {
  return error.code === 'AGENT_CLI_PROCESS_TERMINATION_FAILED' || error.code === 'AGENT_CLI_PROCESS_CLOSE_TIMEOUT';
}

export class ProcessCodexCliRunner implements CodexCliRunner {
  constructor(
    private readonly timeoutMs: number,
    private readonly executable?: string,
  ) {}

  run(args: string[], codexHome: string): Promise<string> {
    const invocation = codexProcessInvocation({ args, codexHome, executable: this.executable });
    return new CliProcessRunner().run({ invocation, timeoutMs: this.timeoutMs, maxBuffer: 1024 * 1024 }).then(({ error, stdout, stderr }) => {
      if (error !== null) {
        const processFailure = error as Error & { readonly code?: string | number | undefined };
        if (isProcessCleanupFailure(processFailure)) throw new CodexCliFailed(args, processFailure.message, processFailure);
        throw new CodexCliFailed(args, stderr.trim() || processFailure.message);
      }
      return stdout;
    });
  }
}

export async function probeCodexCliVersion(input: {
  readonly codexHome: string;
  readonly timeoutMs: number;
  readonly executable?: string | undefined;
}): Promise<{ versionOutput: string | null; error: string | null }> {
  const { output, error } = await processCliVersionRunner({
    executable: input.executable ?? 'codex',
    timeoutMs: input.timeoutMs,
    environment: { ...process.env, CODEX_HOME: input.codexHome },
  });
  return { versionOutput: output, error };
}
