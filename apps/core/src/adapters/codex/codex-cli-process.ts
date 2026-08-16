import { execFile } from 'node:child_process';
import { win32 } from 'node:path';

const WINDOWS_CODEX_SCRIPT = Buffer.from(`
$ErrorActionPreference = 'Stop'
$codexArguments = @((ConvertFrom-Json $env:SAPILUME_CODEX_ARGS_JSON))
$codexCommand = Get-Command codex -CommandType Application,ExternalScript -ErrorAction Stop | Select-Object -First 1
& $codexCommand.Source @codexArguments
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
`, 'utf16le').toString('base64');

const WINDOWS_CODEX_VERSION_SCRIPT = Buffer.from(`
$ErrorActionPreference = 'Stop'
$codexCommand = Get-Command codex -CommandType Application,ExternalScript -ErrorAction SilentlyContinue | Select-Object -First 1
if ($null -eq $codexCommand) {
  [pscustomobject]@{ found = $false; output = $null } | ConvertTo-Json -Compress
  exit 0
}
$versionOutput = & $codexCommand.Source --version | Out-String
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
[pscustomobject]@{ found = $true; output = $versionOutput.Trim() } | ConvertTo-Json -Compress
`, 'utf16le').toString('base64');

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
  if (input.executable !== undefined) {
    return { executable: input.executable, args: input.args, env };
  }
  if ((input.platform ?? process.platform) !== 'win32') {
    return { executable: 'codex', args: input.args, env };
  }
  return {
    executable: win32.join(
      input.systemRoot ?? process.env['SystemRoot'] ?? 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    ),
    args: [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      WINDOWS_CODEX_SCRIPT,
    ],
    env: {
      ...env,
      SAPILUME_CODEX_ARGS_JSON: JSON.stringify(input.args),
    },
  };
}

/** Runs mutating Codex CLI commands against one explicit, isolated CODEX_HOME. */
export interface CodexCliRunner {
  run(args: string[], codexHome: string): Promise<string>;
}

export class CodexCliFailed extends Error {
  readonly code = 'CODEX_CLI_FAILED';

  constructor(args: readonly string[], detail: string) {
    super(`codex ${args.join(' ')} failed: ${detail}`);
    this.name = 'CodexCliFailed';
  }
}

export class ProcessCodexCliRunner implements CodexCliRunner {
  constructor(private readonly timeoutMs: number) {}

  run(args: string[], codexHome: string): Promise<string> {
    const invocation = codexProcessInvocation({ args, codexHome });
    return new Promise((resolveRun, rejectRun) => {
      execFile(
        invocation.executable,
        invocation.args,
        {
          env: invocation.env,
          timeout: this.timeoutMs,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          if (error) {
            rejectRun(new CodexCliFailed(args, stderr.trim() || error.message));
            return;
          }
          resolveRun(stdout);
        },
      );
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
    return new Promise((resolve) => {
      execFile(
        invocation.executable,
        invocation.args,
        { env: invocation.env, timeout: input.timeoutMs, windowsHide: true },
        (error, stdout) => {
          if (error === null) {
            resolve({ versionOutput: stdout, error: null });
            return;
          }
          resolve(
            (error as NodeJS.ErrnoException).code === 'ENOENT'
              ? { versionOutput: null, error: null }
              : { versionOutput: null, error: error.message },
          );
        },
      );
    });
  }

  const invocation = codexProcessInvocation({ args: [], codexHome: input.codexHome });
  const args = invocation.args.map((argument, index) =>
    index === invocation.args.length - 1 ? WINDOWS_CODEX_VERSION_SCRIPT : argument);
  return new Promise((resolve) => {
    execFile(
      invocation.executable,
      args,
      { env: invocation.env, timeout: input.timeoutMs, windowsHide: true },
      (error, stdout) => {
        if (error !== null) {
          resolve({ versionOutput: null, error: error.message });
          return;
        }
        try {
          const parsed = JSON.parse(stdout) as { found?: unknown; output?: unknown };
          if (parsed.found === false && parsed.output === null) {
            resolve({ versionOutput: null, error: null });
          } else if (parsed.found === true && typeof parsed.output === 'string') {
            resolve({ versionOutput: parsed.output, error: null });
          } else {
            resolve({ versionOutput: null, error: 'CODEX_VERSION_PROBE_OUTPUT_INVALID' });
          }
        } catch (errorValue) {
          resolve({
            versionOutput: null,
            error: errorValue instanceof Error ? errorValue.message : String(errorValue),
          });
        }
      },
    );
  });
}
