import { execFile } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const VERSION_OUTPUT = /(\d+\.\d+\.\d+)/;
const IDE_EXTENSION_PREFIXES = ['openai.chatgpt', 'openai.codex'];

export function runVersionCommand(
  executable: string,
  args: readonly string[],
  timeoutMs: number,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  return new Promise((resolveRun, rejectRun) => {
    execFile(executable, args, { env, timeout: timeoutMs, windowsHide: true }, (error, stdout) => {
      if (error) {
        rejectRun(error);
        return;
      }
      resolveRun(stdout);
    });
  });
}

export function parseCodexVersionOutput(output: string): string | null {
  return VERSION_OUTPUT.exec(output)?.[1] ?? null;
}

export function processErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function processCommandNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}

export function probeCodexInstallationId(
  codexHome: string,
): { value: string | null; error: string | null } {
  try {
    const value = readFileSync(join(codexHome, 'installation_id'), 'utf8').trim();
    return { value: value.length > 0 ? value : null, error: null };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { value: null, error: null }
      : { value: null, error: processErrorMessage(error) };
  }
}

export function probeCodexIdeExtension(
  homeDir: string,
): { detected: boolean; error: string | null } {
  const extensionsDir = join(homeDir, '.vscode', 'extensions');
  try {
    return {
      detected: readdirSync(extensionsDir).some((entry) =>
        IDE_EXTENSION_PREFIXES.some((prefix) => entry.startsWith(prefix))),
      error: null,
    };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { detected: false, error: null }
      : { detected: false, error: processErrorMessage(error) };
  }
}
