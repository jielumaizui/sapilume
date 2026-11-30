import { win32 } from 'node:path';
import { macosAgentCliEnvironment } from '../agent-connector/cli-process-invocation.js';
import { CliProcessRunner } from '../agent-connector/cli-process-runner.js';

const WINDOWS_CODEX_SCRIPT = Buffer.from(
  `
$ErrorActionPreference = 'Stop'
$codexArguments = @((ConvertFrom-Json $env:SAPILUME_CODEX_ARGS_JSON))
$codexCommand = Get-Command codex -CommandType Application,ExternalScript -ErrorAction Stop | Select-Object -First 1
& $codexCommand.Source @codexArguments
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
`,
  'utf16le',
).toString('base64');

const WINDOWS_EXACT_CODEX_SCRIPT = Buffer.from(
  `
$ErrorActionPreference = 'Stop'
$codexArguments = @((ConvertFrom-Json $env:SAPILUME_CODEX_ARGS_JSON))
$codexExecutable = [string](ConvertFrom-Json $env:SAPILUME_CODEX_EXECUTABLE_JSON)
if (-not (Test-Path -LiteralPath $codexExecutable -PathType Leaf)) { throw 'CODEX_EXECUTABLE_NOT_FOUND' }
& $codexExecutable @codexArguments
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
`,
  'utf16le',
).toString('base64');

const WINDOWS_CODEX_VERSION_SCRIPT = Buffer.from(
  `
$ErrorActionPreference = 'Stop'
$codexCommand = Get-Command codex -CommandType Application,ExternalScript -ErrorAction SilentlyContinue | Select-Object -First 1
if ($null -eq $codexCommand) {
  [pscustomobject]@{ found = $false; output = $null } | ConvertTo-Json -Compress
  exit 0
}
$versionOutput = & $codexCommand.Source --version | Out-String
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
[pscustomobject]@{ found = $true; output = $versionOutput.Trim() } | ConvertTo-Json -Compress
`,
  'utf16le',
).toString('base64');

export interface CodexProcessInvocation {
  readonly executable: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}

/** One invocation owner for Codex mutations and app-server children. */
export function codexProcessInvocation(input: {
  readonly args: readonly string[];
  readonly codexHome: string;
  readonly executable?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly systemRoot?: string | undefined;
}): CodexProcessInvocation {
  const env = { ...process.env, CODEX_HOME: input.codexHome };
  const platform = input.platform ?? process.platform;
  if (platform !== 'win32') {
    return { executable: input.executable ?? 'codex', args: input.args, env: platform === 'darwin' ? macosAgentCliEnvironment(env) : env };
  }
  return {
    executable: win32.join(input.systemRoot ?? process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      input.executable === undefined ? WINDOWS_CODEX_SCRIPT : WINDOWS_EXACT_CODEX_SCRIPT,
    ],
    env: {
      ...env,
      SAPILUME_CODEX_ARGS_JSON: JSON.stringify(input.args),
      ...(input.executable === undefined ? {} : { SAPILUME_CODEX_EXECUTABLE_JSON: JSON.stringify(input.executable) }),
    },
  };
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
  if (process.platform !== 'win32' || input.executable !== undefined) {
    const invocation = codexProcessInvocation({
      args: ['--version'],
      codexHome: input.codexHome,
      executable: input.executable,
    });
    return new CliProcessRunner()
      .run({ invocation, timeoutMs: input.timeoutMs, maxBuffer: 1024 * 1024 })
      .then(({ error, stdout }) =>
        error === null
          ? { versionOutput: stdout, error: null }
          : (error as NodeJS.ErrnoException).code === 'ENOENT'
            ? { versionOutput: null, error: null }
            : { versionOutput: null, error: error.message },
      );
  }

  const invocation = codexProcessInvocation({ args: [], codexHome: input.codexHome });
  const args = invocation.args.map((argument, index) => (index === invocation.args.length - 1 ? WINDOWS_CODEX_VERSION_SCRIPT : argument));
  return new CliProcessRunner().run({ invocation: { ...invocation, args }, timeoutMs: input.timeoutMs, maxBuffer: 1024 * 1024 }).then(({ error, stdout }) => {
    if (error !== null) return { versionOutput: null, error: error.message };
    try {
      const parsed = JSON.parse(stdout) as { found?: unknown; output?: unknown };
      if (parsed.found === false && parsed.output === null) {
        return { versionOutput: null, error: null };
      }
      return parsed.found === true && typeof parsed.output === 'string'
        ? { versionOutput: parsed.output, error: null }
        : { versionOutput: null, error: 'CODEX_VERSION_PROBE_OUTPUT_INVALID' };
    } catch (errorValue) {
      return {
        versionOutput: null,
        error: errorValue instanceof Error ? errorValue.message : String(errorValue),
      };
    }
  });
}
