import { posix, win32 } from 'node:path';

const WINDOWS_CLI_NOT_FOUND = 'SAPILUME_AGENT_CLI_NOT_FOUND';
const WINDOWS_COMMAND_LOOKUP = `
$ErrorActionPreference = 'Stop'
$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$commandName = [string](ConvertFrom-Json $env:SAPILUME_AGENT_CLI_COMMAND_JSON)
$commandArguments = @((ConvertFrom-Json $env:SAPILUME_AGENT_CLI_ARGS_JSON))
$command = Get-Command -Name $commandName -CommandType Application,ExternalScript -ErrorAction SilentlyContinue | Select-Object -First 1
if ($null -eq $command) {
  [Console]::Error.WriteLine('${WINDOWS_CLI_NOT_FOUND}')
  exit 127
}
`;
const WINDOWS_CLI_SCRIPT = Buffer.from(
  `${WINDOWS_COMMAND_LOOKUP}
& $command.Source @commandArguments
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
`,
  'utf16le',
).toString('base64');
const WINDOWS_RESOLVE_SCRIPT = Buffer.from(
  `${WINDOWS_COMMAND_LOOKUP}
[Console]::Out.Write((ConvertTo-Json -Compress -InputObject ([string]$command.Source)))
`,
  'utf16le',
).toString('base64');
const WINDOWS_EXACT_LOOKUP = `
$ErrorActionPreference = 'Stop'
$OutputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$commandPath = [string](ConvertFrom-Json $env:SAPILUME_AGENT_CLI_COMMAND_JSON)
$commandArguments = @((ConvertFrom-Json $env:SAPILUME_AGENT_CLI_ARGS_JSON))
if (-not (Test-Path -LiteralPath $commandPath -PathType Leaf)) {
  [Console]::Error.WriteLine('${WINDOWS_CLI_NOT_FOUND}')
  exit 127
}
`;
const WINDOWS_EXACT_CLI_SCRIPT = Buffer.from(
  `${WINDOWS_EXACT_LOOKUP}
& $commandPath @commandArguments
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
`,
  'utf16le',
).toString('base64');
const WINDOWS_EXACT_RESOLVE_SCRIPT = Buffer.from(
  `${WINDOWS_EXACT_LOOKUP}
[Console]::Out.Write((ConvertTo-Json -Compress -InputObject $commandPath))
`,
  'utf16le',
).toString('base64');

export interface CliProcessInvocation {
  readonly executable: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}

interface CliProcessInput {
  readonly executable: string;
  readonly args: readonly string[];
  readonly environment: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform | undefined;
  readonly systemRoot?: string | undefined;
}

/** launchd omits user installation directories and the Node runtime needed by npm launchers. */
export function macosAgentCliEnvironment(environment: NodeJS.ProcessEnv, nodeExecutable = process.execPath): NodeJS.ProcessEnv {
  const home = environment['HOME'];
  const userBins =
    home !== undefined && posix.isAbsolute(home)
      ? ['.local/bin', '.opencode/bin', 'npm-global/bin', '.npm-global/bin', 'Library/pnpm'].map((directory) => posix.join(home, directory))
      : [];
  const entries = (environment['PATH'] ?? '/usr/bin:/bin:/usr/sbin:/sbin').split(':').filter((directory) => posix.isAbsolute(directory));
  if (posix.isAbsolute(nodeExecutable)) entries.push(posix.dirname(nodeExecutable));
  entries.push('/opt/homebrew/bin', '/usr/local/bin', ...userBins);
  return { ...environment, PATH: [...new Set(entries)].join(':') };
}

function assertCliArguments(executable: string, args: readonly string[]): void {
  if (executable.length === 0 || executable.includes('\0') || args.some((argument) => argument.includes('\0'))) {
    throw new Error('AGENT_CLI_INVOCATION_INVALID');
  }
}

function windowsCliInvocation(input: CliProcessInput, resolveOnly: boolean): CliProcessInvocation {
  // The spawned Agent CLI is an external product, not a vitest citizen: the
  // openclaw CLI probes process.env.VITEST and silences its stdout under it,
  // which starves the wrapper of the inspect JSON on any test-runner host.
  const childEnvironment = { ...input.environment };
  for (const key of Object.keys(childEnvironment)) {
    const normalized = key.toUpperCase();
    if (normalized === 'VITEST' || normalized.startsWith('VITEST_')) delete childEnvironment[key];
  }
  const exact = win32.isAbsolute(input.executable);
  // Keep native argv and the app-server's byte streams out of PowerShell's argument and output conversion.
  if (!resolveOnly && exact && win32.extname(input.executable).toLowerCase() === '.exe') {
    return { executable: input.executable, args: input.args, env: childEnvironment };
  }
  const resolveScript = exact ? WINDOWS_EXACT_RESOLVE_SCRIPT : WINDOWS_RESOLVE_SCRIPT;
  const runScript = exact ? WINDOWS_EXACT_CLI_SCRIPT : WINDOWS_CLI_SCRIPT;
  return {
    executable: win32.join(input.systemRoot ?? process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', resolveOnly ? resolveScript : runScript],
    env: {
      ...childEnvironment,
      SAPILUME_AGENT_CLI_COMMAND_JSON: JSON.stringify(input.executable),
      SAPILUME_AGENT_CLI_ARGS_JSON: JSON.stringify(input.args),
    },
  };
}

/** One process owner for direct executables and Windows command shims. */
export function cliProcessInvocation(input: CliProcessInput): CliProcessInvocation {
  assertCliArguments(input.executable, input.args);
  const platform = input.platform ?? process.platform;
  if (platform === 'win32') return windowsCliInvocation(input, false);
  const env = platform === 'darwin' ? macosAgentCliEnvironment(input.environment) : input.environment;
  return { executable: input.executable, args: input.args, env };
}

export function windowsCliNotFound(error: { readonly code?: unknown }, stderr: string): boolean {
  return error.code === 127 && stderr.trim() === WINDOWS_CLI_NOT_FOUND;
}

/** Resolve the same command that Windows CLI execution selects, without executing it. */
export function windowsCliResolutionInvocation(executable: string, environment: NodeJS.ProcessEnv): CliProcessInvocation {
  assertCliArguments(executable, []);
  return windowsCliInvocation({ executable, args: [], environment }, true);
}
