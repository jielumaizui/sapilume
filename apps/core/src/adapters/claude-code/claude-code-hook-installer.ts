import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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
  ensureNonSymlinkDirectory,
  readUtf8RegularFileNoFollow,
} from '@sapilume/agent-connector-bridge/safe-files';

const SETTINGS_FILENAME = 'settings.json';

export class ClaudeCodeHookInstallFailed extends Error {
  readonly code = 'CLAUDE_CODE_HOOK_INSTALL_FAILED';

  constructor(detail: string) {
    super(`Sapilume Claude Code Hook installation failed: ${detail}`);
  }
}

function assertRegularOrMissing(path: string): void {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new ClaudeCodeHookInstallFailed(`owned path is not a regular file: ${path}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

function readSettings(path: string): Record<string, unknown> {
  assertRegularOrMissing(path);
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readUtf8RegularFileNoFollow(path, 4 * 1024 * 1024).content);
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

function updatedSettings(
  current: Record<string, unknown>,
  expectation: ClaudeCodeHookExpectation,
  installing: boolean,
): Record<string, unknown> {
  const existingHooks = current['hooks'];
  if (existingHooks !== undefined && (typeof existingHooks !== 'object' || existingHooks === null || Array.isArray(existingHooks))) {
    throw new ClaudeCodeHookInstallFailed('existing Claude Code hooks must be an object');
  }
  const hooks: Record<string, unknown> = { ...(existingHooks as Record<string, unknown> | undefined) };
  for (const event of CLAUDE_CODE_HOOK_EVENTS) {
    const entries = hooks[event];
    if (entries !== undefined && !Array.isArray(entries)) {
      throw new ClaudeCodeHookInstallFailed(`existing ${event} Hook entries must be an array`);
    }
    const retained: unknown[] = (entries as unknown[] | undefined ?? []).flatMap((entry): unknown[] => {
      const repaired = withoutClaudeCodeSapilumeHookCommand(entry, expectation);
      return repaired === null ? [] : [repaired];
    });
    if (installing) retained.push(claudeCodeExpectedHook(expectation, event));
    if (retained.length === 0) delete hooks[event];
    else hooks[event] = retained;
  }
  const next = { ...current };
  if (Object.keys(hooks).length === 0) delete next['hooks'];
  else next['hooks'] = hooks;
  return next;
}

function atomicWrite(path: string, content: string): void {
  const temporary = `${path}.sapilume-${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    renameSync(temporary, path);
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], `could not write ${path} or remove its temporary file`);
    }
    throw error;
  }
}

function readOwnedInstallationId(path: string): string | null {
  assertRegularOrMissing(path);
  if (!existsSync(path)) return null;
  const value = readUtf8RegularFileNoFollow(path, 4 * 1024).content.trim();
  return CLAUDE_CODE_INSTALLATION_ID_PATTERN.test(value) ? value : null;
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
      atomicWrite(settingsPath, `${JSON.stringify(updatedSettings(previousSettings, this.expectation, true), null, 2)}\n`);
      atomicWrite(identityPath, `${installationId}\n`);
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
      ensureNonSymlinkDirectory(this.claudeDir);
      const settingsPath = join(this.claudeDir, SETTINGS_FILENAME);
      const identityPath = join(this.claudeDir, CLAUDE_CODE_INSTALLATION_ID_FILENAME);
      if (existsSync(settingsPath)) {
        atomicWrite(settingsPath, `${JSON.stringify(updatedSettings(readSettings(settingsPath), this.expectation, false), null, 2)}\n`);
      }
      assertRegularOrMissing(identityPath);
      if (existsSync(identityPath)) rmSync(identityPath);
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
      ensureNonSymlinkDirectory(this.claudeDir);
      if (existsSync(settingsPath)) {
        const settings = readSettings(settingsPath);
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
      assertRegularOrMissing(identityPath);
      if (existsSync(identityPath)) residual.push(CLAUDE_CODE_INSTALLATION_ID_FILENAME);
      return residual;
    } catch (error) {
      if (error instanceof ClaudeCodeHookInstallFailed) throw error;
      throw new ClaudeCodeHookInstallFailed(error instanceof Error ? error.message : String(error));
    }
  }
}
