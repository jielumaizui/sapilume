import { execFile } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { readUtf8RegularFileNoFollow } from '@sapilume/agent-connector-bridge/safe-files';
import { stableReleaseFromOutput } from '../../../support/stable-version.js';

const VERSION_OUTPUT = /^(?:codex(?:-cli)?\s+)?(\S+)$/iu;
const IDE_EXTENSION_PREFIXES = ['openai.chatgpt', 'openai.codex'];
export const CODEX_INSTALLATION_ID_MAX_BYTES = 4 * 1024;
export const CODEX_CONFIG_TOML_MAX_BYTES = 1024 * 1024;
export const CODEX_PLUGIN_DEFINITION_MAX_BYTES = 256 * 1024;

export class CodexProfileLeafInvalid extends Error {
  readonly code = 'CODEX_PROFILE_LEAF_INVALID';

  constructor(
    readonly reason: string,
    cause?: unknown,
  ) {
    super(`CODEX_PROFILE_LEAF_INVALID:${reason}`, { cause });
    this.name = 'CodexProfileLeafInvalid';
  }
}

export function readCodexProfileLeaf(path: string, maxBytes: number): string {
  let result: ReturnType<typeof readUtf8RegularFileNoFollow>;
  try {
    result = readUtf8RegularFileNoFollow(path, maxBytes);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw error;
    const nativeCode = (error as NodeJS.ErrnoException).code;
    if (nativeCode === 'CONNECTOR_PATH_INVALID_UTF8') throw new CodexProfileLeafInvalid('INVALID_UTF8', error);
    throw new CodexProfileLeafInvalid(typeof nativeCode === 'string' ? nativeCode : 'READ_FAILED', error);
  }
  if (Buffer.byteLength(result.content, 'utf8') !== result.identity.size) throw new CodexProfileLeafInvalid('INVALID_UTF8');
  return result.content;
}

export function runVersionCommand(executable: string, args: readonly string[], timeoutMs: number, env: NodeJS.ProcessEnv = process.env): Promise<string> {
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
  return stableReleaseFromOutput(output, VERSION_OUTPUT);
}

export function processErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function processCommandNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 'ENOENT';
}

export function probeCodexInstallationId(codexHome: string): { value: string | null; error: string | null } {
  try {
    const value = readCodexProfileLeaf(join(codexHome, 'installation_id'), CODEX_INSTALLATION_ID_MAX_BYTES).trim();
    return { value: value.length > 0 ? value : null, error: null };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { value: null, error: null } : { value: null, error: processErrorMessage(error) };
  }
}

export function probeCodexIdeExtension(homeDir: string): { detected: boolean; error: string | null } {
  const extensionsDir = join(homeDir, '.vscode', 'extensions');
  try {
    return {
      detected: readdirSync(extensionsDir).some((entry) => IDE_EXTENSION_PREFIXES.some((prefix) => entry.startsWith(prefix))),
      error: null,
    };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { detected: false, error: null } : { detected: false, error: processErrorMessage(error) };
  }
}
