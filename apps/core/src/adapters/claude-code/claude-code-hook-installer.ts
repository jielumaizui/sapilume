import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  assertNonSymlinkDirectory,
  createUtf8RegularFileIfMissingOrExact,
  ensureNonSymlinkDirectory,
  readUtf8RegularFileNoFollow,
  removeUtf8RegularFileIfExact,
  replaceUtf8RegularFileIfExact,
  replaceUtf8RegularFileNoFollow,
} from '@sapilume/agent-connector-bridge/safe-files';
import {
  CLAUDE_CODE_HOOK_EVENTS,
  type ClaudeCodeHookExpectation,
  claudeCodeExpectedHook,
  claudeCodeHookDefinitionDigest,
  isClaudeCodeSapilumeHookEntry,
  withoutClaudeCodeSapilumeHookCommand,
} from './claude-code-hook-definition.js';
import { FileClaudeCodeHookProbe } from './claude-code-hook-probe.js';
import { CLAUDE_CODE_INSTALLATION_ID_FILENAME, CLAUDE_CODE_INSTALLATION_ID_PATTERN } from './claude-code-installation-identity.js';

const SETTINGS_FILENAME = 'settings.json';

export class ClaudeCodeHookInstallFailed extends Error {
  readonly code = 'CLAUDE_CODE_HOOK_INSTALL_FAILED';

  constructor(detail: string) {
    super(`Sapilume Claude Code Hook installation failed: ${detail}`);
  }
}

export type ClaudeCodeHookOwnership = 'ABSENT' | 'EXACT' | 'PARTIAL_CONFLICT';

export interface ClaudeCodeSettingsFiles {
  read(path: string, maxBytes: number): string | null;
  replace(path: string, expectedContent: string | null, content: string): void;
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
    throw new ClaudeCodeHookInstallFailed(`could not parse existing Claude Code settings: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ClaudeCodeHookInstallFailed('existing Claude Code settings must be an object');
  }
  return parsed as Record<string, unknown>;
}

const nativeClaudeCodeSettingsFiles: ClaudeCodeSettingsFiles = {
  read: readOptionalRegularFile,
  replace(path, expectedContent, content) {
    if (expectedContent === null) {
      if (!createUtf8RegularFileIfMissingOrExact(path, content)) {
        throw new ClaudeCodeHookInstallFailed('Claude Code settings changed before conditional publication');
      }
      return;
    }
    replaceUtf8RegularFileIfExact(path, expectedContent, content);
  },
};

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
    const retained: unknown[] = ((entries as unknown[] | undefined) ?? []).flatMap((entry): unknown[] => {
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
    private readonly settingsFiles: ClaudeCodeSettingsFiles = nativeClaudeCodeSettingsFiles,
  ) {}

  hookDefinition(): Readonly<{ path: string; definitionDigest: string }> {
    return Object.freeze({
      path: join(this.claudeDir, SETTINGS_FILENAME),
      definitionDigest: claudeCodeHookDefinitionDigest(this.expectation),
    });
  }

  installationIdentityDefinition(installationId: string): Readonly<{ path: string; content: string }> {
    if (!CLAUDE_CODE_INSTALLATION_ID_PATTERN.test(installationId)) {
      throw new ClaudeCodeHookInstallFailed('installation identity is invalid');
    }
    return Object.freeze({
      path: join(this.claudeDir, CLAUDE_CODE_INSTALLATION_ID_FILENAME),
      content: `${installationId}\n`,
    });
  }

  async applyHooks(): Promise<void> {
    ensureNonSymlinkDirectory(this.claudeDir);
    const settingsPath = this.hookDefinition().path;
    const content = this.settingsFiles.read(settingsPath, 4 * 1024 * 1024);
    const next = updatedSettings(content === null ? {} : parseSettings(content), this.expectation, true);
    this.settingsFiles.replace(settingsPath, content, `${JSON.stringify(next.settings, null, 2)}\n`);
    const observed = await new FileClaudeCodeHookProbe(this.claudeDir, this.expectation).probeClaudeCodeHooks();
    if (!observed.configured || observed.definitionDigest !== this.hookDefinition().definitionDigest || observed.error !== null) {
      throw new ClaudeCodeHookInstallFailed(observed.error ?? 'the written Hook entries could not be verified');
    }
  }

  applyInstallationIdentity(installationId: string): void {
    ensureNonSymlinkDirectory(this.claudeDir);
    const definition = this.installationIdentityDefinition(installationId);
    const current = readOwnedInstallationId(definition.path);
    if (current !== null && current !== installationId) {
      throw new ClaudeCodeHookInstallFailed('installation identity belongs to another Sapilume installation');
    }
    replaceUtf8RegularFileNoFollow(definition.path, definition.content);
  }

  async queryHooks(): Promise<ClaudeCodeHookOwnership> {
    const observed = await new FileClaudeCodeHookProbe(this.claudeDir, this.expectation).probeClaudeCodeHooks();
    if (observed.error !== null) throw new ClaudeCodeHookInstallFailed(observed.error);
    const ownership = observed.ownership ?? (observed.configured ? 'EXACT' : 'ABSENT');
    if (ownership === 'EXACT' && observed.definitionDigest !== this.hookDefinition().definitionDigest) return 'PARTIAL_CONFLICT';
    return ownership;
  }

  queryInstallationIdentity(installationId: string): boolean {
    const definition = this.installationIdentityDefinition(installationId);
    const current = readOptionalRegularFile(definition.path, 4 * 1024);
    if (current !== null && current !== definition.content) {
      throw new ClaudeCodeHookInstallFailed('installation identity belongs to another Sapilume installation');
    }
    return current !== null;
  }

  removeHooks(): void {
    if (!hasClaudeDirectory(this.claudeDir)) return;
    const settingsPath = this.hookDefinition().path;
    const content = this.settingsFiles.read(settingsPath, 4 * 1024 * 1024);
    if (content === null) return;
    const next = updatedSettings(parseSettings(content), this.expectation, false);
    if (next.changed) this.settingsFiles.replace(settingsPath, content, `${JSON.stringify(next.settings, null, 2)}\n`);
  }

  removeInstallationIdentity(installationId: string): void {
    const definition = this.installationIdentityDefinition(installationId);
    const content = readOptionalRegularFile(definition.path, 4 * 1024);
    if (content !== null) removeUtf8RegularFileIfExact(definition.path, definition.content);
  }

  async installOrRepair(): Promise<string> {
    try {
      ensureNonSymlinkDirectory(this.claudeDir);
      const installationId = readOwnedInstallationId(join(this.claudeDir, CLAUDE_CODE_INSTALLATION_ID_FILENAME)) ?? randomUUID();
      await this.applyHooks();
      this.applyInstallationIdentity(installationId);
      return installationId;
    } catch (error) {
      if (error instanceof ClaudeCodeHookInstallFailed) throw error;
      throw new ClaudeCodeHookInstallFailed(error instanceof Error ? error.message : String(error));
    }
  }

  uninstall(): void {
    try {
      if (!hasClaudeDirectory(this.claudeDir)) return;
      const identityPath = join(this.claudeDir, CLAUDE_CODE_INSTALLATION_ID_FILENAME);
      const installationId = readOwnedInstallationId(identityPath);
      this.removeHooks();
      if (installationId !== null) this.removeInstallationIdentity(installationId);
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
