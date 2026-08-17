import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  CLAUDE_CODE_HOOK_EVENTS,
  claudeCodeExpectedHook,
  isClaudeCodeSapilumeHookEntry,
  withoutClaudeCodeSapilumeHookCommand,
  type ClaudeCodeHookExpectation,
} from './claude-code-hook-definition.js';
import {
  CLAUDE_CODE_INSTALLATION_ID_FILENAME,
  CLAUDE_CODE_INSTALLATION_ID_PATTERN,
} from './claude-code-installation-identity.js';
import { FileClaudeCodeHookProbe } from './claude-code-hook-probe.js';
import {
  assertNonSymlinkDirectory,
  ensureNonSymlinkDirectory,
  readUtf8RegularFileNoFollow,
  removeUtf8RegularFileIfExact,
  replaceUtf8RegularFileNoFollow,
} from '@sapilume/agent-connector-bridge/safe-files';

const SETTINGS_FILENAME = 'settings.json';

export class ClaudeCodeHookInstallFailed extends Error {
  readonly code = 'CLAUDE_CODE_HOOK_INSTALL_FAILED';

  constructor(detail: string) {
    super(`Sapilume Claude Code Hook installation failed: ${detail}`);
  }
}

function readOptionalRegularFile(path: string, maxBytes: number): string | null {
  try {
    return readUtf8RegularFileNoFollow(path, maxBytes).content;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function parseSettings(content: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    throw new ClaudeCodeHookInstallFailed(
      `could not parse existing Claude Code settings: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ClaudeCodeHookInstallFailed('existing Claude Code settings must be an object');
  }
  return parsed as Record<string, unknown>;
}

function readSettings(path: string): Record<string, unknown> {
  const content = readOptionalRegularFile(path, 4 * 1024 * 1024);
  return content === null ? {} : parseSettings(content);
}

function updatedSettings(
  current: Record<string, unknown>,
  expectation: ClaudeCodeHookExpectation,
  installing: boolean,
): { readonly settings: Record<string, unknown>; readonly changed: boolean } {
  const existingHooks = current['hooks'];
  if (existingHooks !== undefined && (typeof existingHooks !== 'object' || existingHooks === null || Array.isArray(existingHooks))) {
    throw new ClaudeCodeHookInstallFailed('existing Claude Code hooks must be an object');
  }
  const hooks: Record<string, unknown> = { ...(existingHooks as Record<string, unknown> | undefined) };
  let changed = false;
  for (const event of CLAUDE_CODE_HOOK_EVENTS) {
    const entries = hooks[event];
    if (entries !== undefined && !Array.isArray(entries)) {
      throw new ClaudeCodeHookInstallFailed(`existing ${event} Hook entries must be an array`);
    }
    const retained: unknown[] = (entries as unknown[] | undefined ?? []).flatMap((entry): unknown[] => {
      const repaired = withoutClaudeCodeSapilumeHookCommand(entry, expectation);
      if (repaired !== entry) changed = true;
      return repaired === null ? [] : [repaired];
    });
    if (installing) {
      retained.push(claudeCodeExpectedHook(expectation, event));
      changed = true;
    }
    if (retained.length === 0) delete hooks[event];
    else hooks[event] = retained;
  }
  const next = { ...current };
  if (Object.keys(hooks).length === 0) delete next['hooks'];
  else next['hooks'] = hooks;
  return { settings: next, changed };
}

function readOwnedInstallationId(path: string): string | null {
  const content = readOptionalRegularFile(path, 4 * 1024);
  if (content === null) return null;
  const value = content.trim();
  if (!CLAUDE_CODE_INSTALLATION_ID_PATTERN.test(value)) {
    throw new ClaudeCodeHookInstallFailed('existing Claude Code installation identity is invalid');
  }
  return value;
}

function hasClaudeDirectory(path: string): boolean {
  try {
    assertNonSymlinkDirectory(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * The only writer for Sapilume-owned Claude Code Hook entries and stable
 * installation identity. It preserves unrelated settings and never follows a
 * settings or identity symlink.
 */
export class ClaudeCodeHookInstaller {
  constructor(
    private readonly claudeDir: string,
    private readonly expectation: ClaudeCodeHookExpectation,
  ) {}

  async installOrRepair(): Promise<string> {
    try {
      ensureNonSymlinkDirectory(this.claudeDir);
      const settingsPath = join(this.claudeDir, SETTINGS_FILENAME);
      const identityPath = join(this.claudeDir, CLAUDE_CODE_INSTALLATION_ID_FILENAME);
      const previousSettings = readSettings(settingsPath);
      const installationId = readOwnedInstallationId(identityPath) ?? randomUUID();
      const nextSettings = updatedSettings(previousSettings, this.expectation, true);
      replaceUtf8RegularFileNoFollow(settingsPath, `${JSON.stringify(nextSettings.settings, null, 2)}\n`);
      replaceUtf8RegularFileNoFollow(identityPath, `${installationId}\n`);
      const observed = await new FileClaudeCodeHookProbe(this.claudeDir, this.expectation).probeClaudeCodeHooks();
      if (!observed.configured || observed.definitionDigest === null || observed.error !== null) {
        throw new ClaudeCodeHookInstallFailed(observed.error ?? 'the written Hook entries could not be verified');
      }
      return installationId;
    } catch (error) {
      if (error instanceof ClaudeCodeHookInstallFailed) throw error;
      throw new ClaudeCodeHookInstallFailed(error instanceof Error ? error.message : String(error));
    }
  }

  uninstall(): void {
    try {
      if (!hasClaudeDirectory(this.claudeDir)) return;
      const settingsPath = join(this.claudeDir, SETTINGS_FILENAME);
      const identityPath = join(this.claudeDir, CLAUDE_CODE_INSTALLATION_ID_FILENAME);
      const installationId = readOwnedInstallationId(identityPath);
      const settings = readOptionalRegularFile(settingsPath, 4 * 1024 * 1024);
      if (settings !== null) {
        const nextSettings = updatedSettings(parseSettings(settings), this.expectation, false);
        if (nextSettings.changed) {
          replaceUtf8RegularFileNoFollow(settingsPath, `${JSON.stringify(nextSettings.settings, null, 2)}\n`);
        }
      }
      if (installationId !== null) removeUtf8RegularFileIfExact(identityPath, `${installationId}\n`);
      const residual = this.residue();
      if (residual.length > 0) {
        throw new ClaudeCodeHookInstallFailed(`uninstall left Sapilume-owned residue: ${residual.join(', ')}`);
      }
    } catch (error) {
      if (error instanceof ClaudeCodeHookInstallFailed) throw error;
      throw new ClaudeCodeHookInstallFailed(error instanceof Error ? error.message : String(error));
    }
  }

  residue(): readonly string[] {
    const residual: string[] = [];
    const settingsPath = join(this.claudeDir, SETTINGS_FILENAME);
    const identityPath = join(this.claudeDir, CLAUDE_CODE_INSTALLATION_ID_FILENAME);
    try {
      if (!hasClaudeDirectory(this.claudeDir)) return residual;
      const content = readOptionalRegularFile(settingsPath, 4 * 1024 * 1024);
      if (content !== null) {
        const settings = parseSettings(content);
        const hooks = settings['hooks'];
        if (typeof hooks === 'object' && hooks !== null && !Array.isArray(hooks)) {
          for (const event of CLAUDE_CODE_HOOK_EVENTS) {
            const entries = (hooks as Record<string, unknown>)[event];
            if (Array.isArray(entries) && entries.some((entry) => isClaudeCodeSapilumeHookEntry(entry, this.expectation))) {
              residual.push(`${SETTINGS_FILENAME}:${event}`);
            }
          }
        }
      }
      if (readOptionalRegularFile(identityPath, 4 * 1024) !== null) residual.push(CLAUDE_CODE_INSTALLATION_ID_FILENAME);
      return residual;
    } catch (error) {
      if (error instanceof ClaudeCodeHookInstallFailed) throw error;
      throw new ClaudeCodeHookInstallFailed(error instanceof Error ? error.message : String(error));
    }
  }
}
