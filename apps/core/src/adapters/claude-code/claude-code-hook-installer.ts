import { createHash, randomUUID } from 'node:crypto';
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
import type { NativeUnlinkIntent } from '@sapilume/agent-connector-bridge/secure-native-files';
import { canonicalJson, canonicalJsonScj1, formatJson } from '../../support/canonical-json.js';
import {
  CLAUDE_CODE_HOOK_EVENTS,
  type ClaudeCodeHookExpectation,
  claudeCodeExpectedHook,
  claudeCodeHookDefinitionDigest,
  claudeCodeHookOwnership,
  isClaudeCodeSapilumeHookCommand,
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

export type ClaudeCodeHookOwnership = ReturnType<typeof claudeCodeHookOwnership>;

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
      if (process.platform === 'win32' && repaired === entry) return [entry];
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

interface ClaudeHookGroupState {
  readonly index: number;
  readonly retainedIndex: number | null;
  readonly shell: string | null;
  readonly commands: readonly { readonly index: number; readonly value: string }[];
}

interface ClaudeHookState {
  readonly schema: 'CLAUDE_HOOK_STATE_V1';
  readonly events: readonly {
    readonly present: boolean;
    readonly foreignDigest: string;
    readonly groups: readonly ClaudeHookGroupState[];
  }[];
}

/** Only owned commands and their positions are persisted; foreign entries remain in settings. */
function captureHookState(settings: Record<string, unknown>, expectation: ClaudeCodeHookExpectation): string {
  const hooks = settings['hooks'];
  if (typeof hooks !== 'object' || hooks === null || Array.isArray(hooks)) {
    throw new ClaudeCodeHookInstallFailed('hook prestate requires an existing hooks object');
  }
  const state: ClaudeHookState = {
    schema: 'CLAUDE_HOOK_STATE_V1',
    events: CLAUDE_CODE_HOOK_EVENTS.map((event) => {
      const entries = (hooks as Record<string, unknown>)[event];
      if (entries !== undefined && !Array.isArray(entries)) throw new ClaudeCodeHookInstallFailed('hook event prestate is invalid');
      const foreign: unknown[] = [];
      const groups: ClaudeHookGroupState[] = [];
      for (const [index, value] of ((entries ?? []) as unknown[]).entries()) {
        const retained = withoutClaudeCodeSapilumeHookCommand(value, expectation);
        if (retained !== value) {
          const entry = value as Record<string, unknown>;
          const commands: Array<{ index: number; value: string }> = [];
          for (const [commandIndex, hook] of (entry['hooks'] as unknown[]).entries()) {
            if (!isClaudeCodeSapilumeHookCommand(hook, expectation)) continue;
            const owned = hook as Record<string, unknown>;
            if (
              Object.keys(owned).some((key) => !['type', 'command', 'args', 'timeout'].includes(key)) ||
              (owned['type'] !== undefined && typeof owned['type'] !== 'string') ||
              (owned['timeout'] !== undefined && (typeof owned['timeout'] !== 'number' || !Number.isFinite(owned['timeout'])))
            ) {
              throw new ClaudeCodeHookInstallFailed('owned hook has unsupported prestate fields');
            }
            commands.push({ index: commandIndex, value: canonicalJson(owned) });
          }
          let shell: string | null = null;
          if (retained === null) {
            if (
              Object.keys(entry).some((key) => key !== 'hooks' && key !== 'matcher') ||
              (entry['matcher'] !== undefined && typeof entry['matcher'] !== 'string')
            ) {
              throw new ClaudeCodeHookInstallFailed('owned hook group has unsupported prestate fields');
            }
            shell = canonicalJson(entry['matcher'] === undefined ? {} : { matcher: entry['matcher'] });
          }
          groups.push({ index, retainedIndex: retained === null ? null : foreign.length, shell, commands });
        }
        if (retained !== null || retained === value) foreign.push(retained);
      }
      return { present: entries !== undefined, foreignDigest: createHash('sha256').update(canonicalJson(foreign)).digest('hex'), groups };
    }),
  };
  const encoded = canonicalJsonScj1(state);
  if (Buffer.byteLength(encoded) > 256 * 1024) throw new ClaudeCodeHookInstallFailed('hook prestate exceeds its byte bound');
  return encoded;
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
    this.settingsFiles.replace(settingsPath, content, `${formatJson(next.settings, (detail) => new ClaudeCodeHookInstallFailed(detail))}\n`);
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

  observeHookRefresh(): { definition: { path: string; definitionDigest: string }; state: string } {
    const path = this.hookDefinition().path;
    const content = this.settingsFiles.read(path, 4 * 1024 * 1024);
    if (content === null) throw new ClaudeCodeHookInstallFailed('recorded hooks are absent');
    const settings = parseSettings(content);
    const hooks = settings['hooks'] as Record<string, unknown> | undefined;
    const definition: Record<string, unknown> = {};
    for (const event of CLAUDE_CODE_HOOK_EVENTS) {
      const entries = hooks?.[event];
      const owned = Array.isArray(entries) ? entries.filter((entry) => isClaudeCodeSapilumeHookEntry(entry, this.expectation)) : [];
      if (owned.length !== 1) throw new ClaudeCodeHookInstallFailed('recorded hook denominator differs');
      definition[event] = owned[0];
    }
    return {
      definition: { path, definitionDigest: `sha256:${createHash('sha256').update(canonicalJson(definition)).digest('hex')}` },
      state: captureHookState(settings, this.expectation),
    };
  }

  async applyHookRefresh(beforeState: unknown): Promise<void> {
    if (typeof beforeState !== 'string') throw new ClaudeCodeHookInstallFailed('hook refresh prestate is invalid');
    if ((await this.queryHooks()) === 'EXACT') return;
    if (this.observeHookRefresh().state !== beforeState) throw new ClaudeCodeHookInstallFailed('hook changed after refresh diagnosis');
    await this.applyHooks();
  }

  async captureHooksState(): Promise<string> {
    if (process.platform !== 'win32') throw new ClaudeCodeHookInstallFailed('hook prestate is Windows-only');
    const content = this.settingsFiles.read(this.hookDefinition().path, 4 * 1024 * 1024);
    if (content === null) throw new ClaudeCodeHookInstallFailed('hook prestate settings are absent');
    return captureHookState(parseSettings(content), this.expectation);
  }

  async restoreHooksState(beforeState: string): Promise<void> {
    if (process.platform !== 'win32') throw new ClaudeCodeHookInstallFailed('hook prestate is Windows-only');
    if (Buffer.byteLength(beforeState) > 256 * 1024) throw new ClaudeCodeHookInstallFailed('hook prestate exceeds its byte bound');
    const before = JSON.parse(beforeState) as ClaudeHookState;
    if (before?.schema !== 'CLAUDE_HOOK_STATE_V1' || !Array.isArray(before.events) || before.events.length !== CLAUDE_CODE_HOOK_EVENTS.length) {
      throw new ClaudeCodeHookInstallFailed('hook prestate schema is invalid');
    }
    const settingsPath = this.hookDefinition().path;
    const content = this.settingsFiles.read(settingsPath, 4 * 1024 * 1024);
    if (content === null) throw new ClaudeCodeHookInstallFailed('hook settings disappeared before restoration');
    const current = parseSettings(content);
    if (captureHookState(current, this.expectation) === beforeState) return;
    if (claudeCodeHookOwnership(current['hooks'], this.expectation) !== 'EXACT')
      throw new ClaudeCodeHookInstallFailed('hook definition changed before restoration');
    const next = updatedSettings(current, this.expectation, false).settings;
    const hooks = { ...(next['hooks'] as Record<string, unknown> | undefined) };
    for (const [eventIndex, event] of CLAUDE_CODE_HOOK_EVENTS.entries()) {
      const state = before.events[eventIndex]!;
      const foreign = (hooks[event] ?? []) as unknown[];
      if (createHash('sha256').update(canonicalJson(foreign)).digest('hex') !== state.foreignDigest) {
        throw new ClaudeCodeHookInstallFailed('foreign hook entries changed before restoration');
      }
      const entries = [...foreign];
      if (!Array.isArray(state.groups)) throw new ClaudeCodeHookInstallFailed('hook prestate groups are invalid');
      let previousIndex = -1;
      for (const group of state.groups) {
        if (!Number.isSafeInteger(group.index) || group.index <= previousIndex || group.index > entries.length || !Array.isArray(group.commands)) {
          throw new ClaudeCodeHookInstallFailed('hook prestate group position is invalid');
        }
        previousIndex = group.index;
        let entry: Record<string, unknown>;
        if (group.retainedIndex === null) {
          if (typeof group.shell !== 'string') throw new ClaudeCodeHookInstallFailed('hook prestate group shell is absent');
          entry = { ...parseSettings(group.shell), hooks: [] };
          entries.splice(group.index, 0, entry);
        } else {
          if (
            !Number.isSafeInteger(group.retainedIndex) ||
            group.retainedIndex < 0 ||
            group.shell !== null ||
            entries[group.index] !== foreign[group.retainedIndex]
          ) {
            throw new ClaudeCodeHookInstallFailed('hook prestate retained group differs');
          }
          entry = { ...(entries[group.index] as Record<string, unknown>) };
          entries[group.index] = entry;
        }
        const commands = [...(entry['hooks'] as unknown[])];
        let previousCommand = -1;
        for (const restored of group.commands) {
          if (
            !Number.isSafeInteger(restored.index) ||
            restored.index <= previousCommand ||
            restored.index > commands.length ||
            typeof restored.value !== 'string'
          ) {
            throw new ClaudeCodeHookInstallFailed('hook prestate command position is invalid');
          }
          previousCommand = restored.index;
          commands.splice(restored.index, 0, JSON.parse(restored.value));
        }
        entry['hooks'] = commands;
      }
      if (state.present) hooks[event] = entries;
      else delete hooks[event];
    }
    next['hooks'] = hooks;
    // Re-encoding checks every persisted field and the exact owned command before publication.
    if (captureHookState(next, this.expectation) !== beforeState) throw new ClaudeCodeHookInstallFailed('hook prestate cannot be reconstructed exactly');
    this.settingsFiles.replace(settingsPath, content, `${formatJson(next, (detail) => new ClaudeCodeHookInstallFailed(detail))}\n`);
    if ((await this.captureHooksState()) !== beforeState) throw new ClaudeCodeHookInstallFailed('restored hook prestate differs');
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
    if (next.changed) this.settingsFiles.replace(settingsPath, content, `${formatJson(next.settings, (detail) => new ClaudeCodeHookInstallFailed(detail))}\n`);
  }

  removeInstallationIdentity(installationId: string, intent?: NativeUnlinkIntent): void {
    const definition = this.installationIdentityDefinition(installationId);
    const content = readOptionalRegularFile(definition.path, 4 * 1024);
    if (content !== null) removeUtf8RegularFileIfExact(definition.path, definition.content, intent);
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
