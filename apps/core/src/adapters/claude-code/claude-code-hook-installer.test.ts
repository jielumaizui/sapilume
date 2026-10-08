import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUtf8RegularFileIfMissingOrExact, readUtf8RegularFileNoFollow, replaceUtf8RegularFileIfExact } from '@sapilume/agent-connector-bridge/safe-files';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalJson, canonicalJsonScj1 } from '../../support/canonical-json.js';
import { productionResourceCleanupPolicy } from '../../support/resource-cleanup.js';
import { CLAUDE_CODE_HOOK_EVENTS, claudeCodeExpectedHook } from './claude-code-hook-definition.js';
import { ClaudeCodeHookInstaller, ClaudeCodeHookInstallFailed, type ClaudeCodeSettingsFiles } from './claude-code-hook-installer.js';
import { FileClaudeCodeHookProbe } from './claude-code-hook-probe.js';

const expectation = {
  nodePath: '/opt/Sapilume/node',
  bridgeMainPath: '/opt/Sapilume/apps/claude-code-connector/dist/main.js',
};

const directories: string[] = [];

function directory(): string {
  const value = mkdtempSync(join(tmpdir(), 'sapilume-claude-hook-'));
  directories.push(value);
  return value;
}

function deepForeignSettings(depth: number): { path: string; claudeDir: string; bytes: string } {
  const claudeDir = directory();
  const path = join(claudeDir, 'settings.json');
  const foreign = `{"hooks":[{"type":"command","command":"foreign-hook"}],"extra":${'{"child":'.repeat(depth)}"unchanged"${'}'.repeat(depth)}}`;
  const events = CLAUDE_CODE_HOOK_EVENTS.map(
    (event) => `${JSON.stringify(event)}:[${JSON.stringify(claudeCodeExpectedHook(expectation, event))}${event === 'SessionStart' ? `,${foreign}` : ''}]`,
  );
  const bytes = `{"hooks":{${events.join(',')}}}`;
  writeFileSync(path, bytes);
  return { path, claudeDir, bytes };
}

function settingsFilesWithConcurrentMutation(mutate: (path: string) => void): ClaudeCodeSettingsFiles {
  return {
    read(path, maxBytes) {
      try {
        return readUtf8RegularFileNoFollow(path, maxBytes).content;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    },
    replace(path, expectedContent, content) {
      mutate(path);
      if (expectedContent === null) {
        if (!createUtf8RegularFileIfMissingOrExact(path, content)) throw new Error('settings changed');
      } else {
        replaceUtf8RegularFileIfExact(path, expectedContent, content);
      }
    },
  };
}

afterEach(() => {
  productionResourceCleanupPolicy.run(
    'Claude hook fixture cleanup failed',
    directories.map(() => () => rmSync(directories.pop()!, { recursive: true, force: true })),
  );
});

describe('ClaudeCodeHookInstaller', () => {
  it('preserves deep third-party settings through shared install and removal', async () => {
    const fixture = deepForeignSettings(10_000);
    const foreignBefore = canonicalJson(JSON.parse(fixture.bytes).hooks.SessionStart[1]);
    const installer = new ClaudeCodeHookInstaller(fixture.claudeDir, expectation);
    await installer.applyHooks();
    await expect(installer.queryHooks()).resolves.toBe('EXACT');
    installer.removeHooks();
    await expect(installer.queryHooks()).resolves.toBe('ABSENT');
    const remaining = JSON.parse(readFileSync(fixture.path, 'utf8'));
    expect(Object.keys(remaining.hooks)).toEqual(['SessionStart']);
    expect(remaining.hooks.SessionStart).toHaveLength(1);
    expect(canonicalJson(remaining.hooks.SessionStart[0])).toBe(foreignBefore);
  });

  it.each([0, 100, 1_000, 10_000])('keeps exact owned hooks readable beside deep foreign fields (depth %i)', async (depth) => {
    const fixture = deepForeignSettings(depth);
    await expect(new FileClaudeCodeHookProbe(fixture.claudeDir, expectation).probeClaudeCodeHooks()).resolves.toMatchObject({
      configured: true,
      ownership: 'EXACT',
      error: null,
    });
    expect(readFileSync(fixture.path, 'utf8')).toBe(fixture.bytes);
  });

  it.runIf(process.platform === 'win32').each([0, 100, 1_000, 10_000])(
    'captures deep foreign hook content and rejects its tampering on restore (depth %i)',
    async (depth) => {
      const fixture = deepForeignSettings(depth);
      const installer = new ClaudeCodeHookInstaller(fixture.claudeDir, expectation);
      const state = await installer.captureHooksState();
      await expect(installer.restoreHooksState(state)).resolves.toBeUndefined();
      expect(readFileSync(fixture.path, 'utf8')).toBe(fixture.bytes);
      const changed = fixture.bytes.replace('"unchanged"', '"tampered"');
      writeFileSync(fixture.path, changed);
      await expect(installer.restoreHooksState(state)).rejects.toMatchObject({
        code: 'CLAUDE_CODE_HOOK_INSTALL_FAILED',
        message: expect.stringContaining('foreign hook entries changed before restoration'),
      });
      expect(readFileSync(fixture.path, 'utf8')).toBe(changed);
    },
  );

  it.runIf(process.platform === 'win32')('repairs and restores owned hook state beside a deeply nested foreign entry', async () => {
    const fixture = deepForeignSettings(10_000);
    const previous = fixture.bytes.replace('"timeout":10', '"timeout":20');
    expect(previous).not.toBe(fixture.bytes);
    writeFileSync(fixture.path, previous);
    const installer = new ClaudeCodeHookInstaller(fixture.claudeDir, expectation);
    const before = await installer.captureHooksState();
    await installer.applyHooks();
    await expect(installer.queryHooks()).resolves.toBe('EXACT');
    await expect(installer.restoreHooksState(before)).resolves.toBeUndefined();
    expect(await installer.captureHooksState()).toBe(before);
    const restored = readFileSync(fixture.path, 'utf8');
    expect(restored).toContain('foreign-hook');
    expect(restored).toContain('unchanged');
  });

  it.runIf(process.platform === 'win32')('retains unrelated null entries during Windows hook install, restore, and removal', async () => {
    const claudeDir = directory();
    const settingsPath = join(claudeDir, 'settings.json');
    const command = `"${expectation.nodePath}" "${expectation.bridgeMainPath}" --hook`;
    const before = { hooks: { SessionStart: [null, { hooks: [{ type: 'command', command, timeout: 20 }] }, null] } };
    writeFileSync(settingsPath, JSON.stringify(before));
    const installer = new ClaudeCodeHookInstaller(claudeDir, expectation);
    const state = await installer.captureHooksState();
    await installer.applyHooks();
    const installed = JSON.parse(readFileSync(settingsPath, 'utf8')) as { hooks: { SessionStart: unknown[] } };
    expect(installed.hooks.SessionStart.slice(0, 2)).toEqual([null, null]);
    await expect(new ClaudeCodeHookInstaller(claudeDir, expectation).restoreHooksState(state)).resolves.toBeUndefined();
    expect(JSON.parse(readFileSync(settingsPath, 'utf8'))).toEqual(before);
    installer.removeHooks();
    expect(JSON.parse(readFileSync(settingsPath, 'utf8'))).toEqual({ hooks: { SessionStart: [null, null] } });
  });

  it.runIf(process.platform === 'win32')('restores Windows hook positions, duplicates and empty events after a new owner is created', async () => {
    const claudeDir = directory();
    const settingsPath = join(claudeDir, 'settings.json');
    const command = `"${expectation.nodePath}" "${expectation.bridgeMainPath}" --hook`;
    const before = {
      privateSetting: 'unrelated-sensitive-setting',
      hooks: {
        SessionStart: [
          { hooks: [{ type: 'command', command: 'foreign-first' }] },
          {
            matcher: '',
            hooks: [
              { type: 'command', command, timeout: 20 },
              { command, timeout: 0.5 },
            ],
          },
          {
            matcher: 'user-matcher',
            privateMetadata: 'foreign-group-metadata',
            hooks: [
              { type: 'command', command: 'foreign-middle' },
              { type: 'command', command, timeout: 7 },
              { type: 'command', command: 'foreign-last' },
              { type: 'command', command },
            ],
          },
          { hooks: [{ type: 'command', command, timeout: 10 }] },
        ],
        UserPromptSubmit: [],
        PreToolUse: [{ hooks: [{ type: 'command', command: 'unrelated-event' }] }],
      },
    };
    writeFileSync(settingsPath, JSON.stringify(before));
    const installer = new ClaudeCodeHookInstaller(claudeDir, expectation);
    const state = await installer.captureHooksState();
    for (const privateValue of [
      'unrelated-sensitive-setting',
      'foreign-first',
      'foreign-middle',
      'foreign-last',
      'foreign-group-metadata',
      'user-matcher',
      'unrelated-event',
    ]) {
      expect(state).not.toContain(privateValue);
    }
    await installer.applyHooks();
    const installed = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
    writeFileSync(settingsPath, JSON.stringify({ ...installed, changedDuringInstall: true }));
    const recovered = new ClaudeCodeHookInstaller(claudeDir, expectation);
    await expect(recovered.restoreHooksState(state)).resolves.toBeUndefined();
    expect(JSON.parse(readFileSync(settingsPath, 'utf8'))).toEqual({ ...before, changedDuringInstall: true });
    expect(await recovered.captureHooksState()).toBe(state);
    const restoredBytes = readFileSync(settingsPath, 'utf8');
    await expect(recovered.restoreHooksState(state)).resolves.toBeUndefined();
    expect(readFileSync(settingsPath, 'utf8')).toBe(restoredBytes);
  });

  it.runIf(process.platform === 'win32')('refuses changed foreign Windows hook groups and conditional-write races during restoration', async () => {
    const claudeDir = directory();
    const settingsPath = join(claudeDir, 'settings.json');
    const command = `"${expectation.nodePath}" "${expectation.bridgeMainPath}" --hook`;
    writeFileSync(
      settingsPath,
      JSON.stringify({
        hooks: { SessionStart: [{ hooks: [{ type: 'command', command, timeout: 20 }] }, { hooks: [{ type: 'command', command: 'foreign' }] }] },
      }),
    );
    const installer = new ClaudeCodeHookInstaller(claudeDir, expectation);
    const state = await installer.captureHooksState();
    await installer.applyHooks();
    const installedBytes = readFileSync(settingsPath, 'utf8');
    const changed = installedBytes.replace('"foreign"', '"foreign-edited"');
    writeFileSync(settingsPath, changed);
    await expect(installer.restoreHooksState(state)).rejects.toThrow('foreign hook entries changed');
    expect(readFileSync(settingsPath, 'utf8')).toBe(changed);
    writeFileSync(settingsPath, installedBytes);
    const racing = new ClaudeCodeHookInstaller(
      claudeDir,
      expectation,
      settingsFilesWithConcurrentMutation((path) => {
        const current = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
        writeFileSync(path, JSON.stringify({ ...current, changedBeforeRestoreWrite: true }));
      }),
    );
    await expect(racing.restoreHooksState(state)).rejects.toThrow();
    expect(JSON.parse(readFileSync(settingsPath, 'utf8'))).toEqual({ ...JSON.parse(installedBytes), changedBeforeRestoreWrite: true });
  });

  it.runIf(process.platform === 'win32')('rejects foreign commands in a Windows hook prestate before writing', async () => {
    const claudeDir = directory();
    const settingsPath = join(claudeDir, 'settings.json');
    const command = `"${expectation.nodePath}" "${expectation.bridgeMainPath}" --hook`;
    writeFileSync(settingsPath, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command, timeout: 20 }] }] } }));
    const installer = new ClaudeCodeHookInstaller(claudeDir, expectation);
    const state = JSON.parse(await installer.captureHooksState()) as { events: Array<{ groups: Array<{ commands: Array<{ value: string }> }> }> };
    state.events[0]!.groups[0]!.commands[0]!.value = JSON.stringify({ type: 'command', command: 'foreign-injected' });
    await installer.applyHooks();
    const installedBytes = readFileSync(settingsPath, 'utf8');
    await expect(installer.restoreHooksState(canonicalJsonScj1(state))).rejects.toThrow();
    expect(readFileSync(settingsPath, 'utf8')).toBe(installedBytes);
  });

  it.runIf(process.platform === 'win32')('checks the same Windows settings bytes used for conditional restoration', async () => {
    const claudeDir = directory();
    const settingsPath = join(claudeDir, 'settings.json');
    const command = `"${expectation.nodePath}" "${expectation.bridgeMainPath}" --hook`;
    writeFileSync(settingsPath, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command, timeout: 20 }] }] } }));
    const installer = new ClaudeCodeHookInstaller(claudeDir, expectation);
    const before = await installer.captureHooksState();
    await installer.applyHooks();
    const installed = readFileSync(settingsPath, 'utf8');
    const drifted = installed.replace('"timeout": 10', '"timeout": 999');
    expect(drifted).not.toBe(installed);
    let firstRead = true;
    let replacements = 0;
    const files: ClaudeCodeSettingsFiles = {
      read(path, maxBytes) {
        if (!firstRead) return readUtf8RegularFileNoFollow(path, maxBytes).content;
        firstRead = false;
        writeFileSync(path, drifted);
        const observed = readUtf8RegularFileNoFollow(path, maxBytes).content;
        writeFileSync(path, installed);
        return observed;
      },
      replace(path, expectedContent, content) {
        replacements += 1;
        writeFileSync(path, drifted);
        if (expectedContent === null) throw new Error('existing settings expected');
        replaceUtf8RegularFileIfExact(path, expectedContent, content);
      },
    };
    await expect(new ClaudeCodeHookInstaller(claudeDir, expectation, files).restoreHooksState(before)).rejects.toThrow(
      'hook definition changed before restoration',
    );
    expect(replacements).toBe(0);
    expect(readFileSync(settingsPath, 'utf8')).toBe(installed);
  });

  it('rejects settings changes made before native replacement during install and uninstall without overwriting user keys', async () => {
    const claudeDir = directory();
    const settingsPath = join(claudeDir, 'settings.json');
    writeFileSync(settingsPath, JSON.stringify({ theme: 'dark' }));
    const installRace = settingsFilesWithConcurrentMutation((path) => {
      const current = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
      writeFileSync(path, JSON.stringify({ ...current, userDuringInstall: true }));
    });

    await expect(new ClaudeCodeHookInstaller(claudeDir, expectation, installRace).installOrRepair()).rejects.toBeInstanceOf(ClaudeCodeHookInstallFailed);
    expect(JSON.parse(readFileSync(settingsPath, 'utf8'))).toEqual({ theme: 'dark', userDuringInstall: true });
    expect(existsSync(join(claudeDir, 'sapilume-installation-id'))).toBe(false);

    await new ClaudeCodeHookInstaller(claudeDir, expectation).installOrRepair();
    const uninstallRace = settingsFilesWithConcurrentMutation((path) => {
      const current = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
      writeFileSync(path, JSON.stringify({ ...current, userDuringUninstall: true }));
    });
    expect(() => new ClaudeCodeHookInstaller(claudeDir, expectation, uninstallRace).uninstall()).toThrow(ClaudeCodeHookInstallFailed);
    const retained = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>;
    expect(retained).toMatchObject({ theme: 'dark', userDuringInstall: true, userDuringUninstall: true });
    expect(retained['hooks']).toBeDefined();
    expect(existsSync(join(claudeDir, 'sapilume-installation-id'))).toBe(true);
  });

  it('installs one exact Hook per official event, preserves unrelated settings, and keeps identity stable on repair', async () => {
    const claudeDir = directory();
    writeFileSync(
      join(claudeDir, 'settings.json'),
      JSON.stringify({
        permissions: { allow: ['Bash(git status)'] },
        hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'user-hook' }] }] },
      }),
    );
    const installer = new ClaudeCodeHookInstaller(claudeDir, expectation);

    const firstIdentity = await installer.installOrRepair();
    const secondIdentity = await installer.installOrRepair();

    expect(secondIdentity).toBe(firstIdentity);
    expect(JSON.parse(readFileSync(join(claudeDir, 'settings.json'), 'utf8'))).toMatchObject({
      permissions: { allow: ['Bash(git status)'] },
      hooks: { PreToolUse: [{ matcher: 'Bash' }] },
    });
    await expect(new FileClaudeCodeHookProbe(claudeDir, expectation).probeClaudeCodeHooks()).resolves.toMatchObject({
      configured: true,
      definitionDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
      ownership: 'EXACT',
      error: null,
    });
  });

  it('distinguishes absent, exact, and owned partial-conflict while preserving foreign hooks on removal', async () => {
    const claudeDir = directory();
    const installer = new ClaudeCodeHookInstaller(claudeDir, expectation);
    await expect(installer.queryHooks()).resolves.toBe('ABSENT');
    await installer.applyHooks();
    await expect(installer.queryHooks()).resolves.toBe('EXACT');

    const settingsPath = join(claudeDir, 'settings.json');
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as { hooks: Record<string, unknown[]> };
    delete settings.hooks['UserPromptSubmit'];
    settings.hooks['SessionEnd']!.push({ hooks: [{ type: 'command', command: 'foreign-hook' }] });
    writeFileSync(settingsPath, JSON.stringify(settings));

    await expect(installer.queryHooks()).resolves.toBe('PARTIAL_CONFLICT');
    installer.removeHooks();
    await expect(installer.queryHooks()).resolves.toBe('ABSENT');
    const retained = JSON.parse(readFileSync(settingsPath, 'utf8')) as { hooks: Record<string, unknown[]> };
    expect(retained.hooks['SessionEnd']).toEqual([{ hooks: [{ type: 'command', command: 'foreign-hook' }] }]);
  });

  it('repairs duplicate and drifted owned entries rather than retaining compatibility residue', async () => {
    const claudeDir = directory();
    const command = `"${expectation.nodePath}" "${expectation.bridgeMainPath}" --hook`;
    writeFileSync(
      join(claudeDir, 'settings.json'),
      JSON.stringify({
        hooks: {
          SessionStart: [{ hooks: [{ type: 'command', command, timeout: 20 }] }, { hooks: [{ type: 'command', command, timeout: 10 }] }],
        },
      }),
    );
    const installer = new ClaudeCodeHookInstaller(claudeDir, expectation);

    await expect(installer.queryHooks()).resolves.toBe('PARTIAL_CONFLICT');
    await installer.installOrRepair();

    const settings = JSON.parse(readFileSync(join(claudeDir, 'settings.json'), 'utf8')) as {
      hooks: Record<string, unknown[]>;
    };
    expect(settings.hooks['SessionStart']).toHaveLength(1);
    expect(settings.hooks['UserPromptSubmit']).toHaveLength(1);
    expect(settings.hooks['Stop']).toHaveLength(1);
    expect(settings.hooks['SessionEnd']).toHaveLength(1);
    await expect(new FileClaudeCodeHookProbe(claudeDir, expectation).probeClaudeCodeHooks()).resolves.toMatchObject({
      configured: true,
    });
  });

  it('uninstalls only owned Hook entries and identity, then proves there is no residue', async () => {
    const claudeDir = directory();
    const installer = new ClaudeCodeHookInstaller(claudeDir, expectation);
    await installer.installOrRepair();
    const settingsPath = join(claudeDir, 'settings.json');
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as { hooks: Record<string, unknown[]> };
    settings.hooks['SessionEnd']!.push({ hooks: [{ type: 'command', command: 'unrelated-hook' }] });
    writeFileSync(settingsPath, JSON.stringify(settings));

    installer.uninstall();

    expect(installer.residue()).toEqual([]);
    const after = JSON.parse(readFileSync(settingsPath, 'utf8')) as { hooks: Record<string, unknown[]> };
    expect(after.hooks['SessionEnd']).toEqual([{ hooks: [{ type: 'command', command: 'unrelated-hook' }] }]);
    expect(after.hooks['SessionStart']).toBeUndefined();
    expect(after.hooks['UserPromptSubmit']).toBeUndefined();
    expect(after.hooks['Stop']).toBeUndefined();
  });

  it('repairs and uninstalls only the owned command inside a shared user matcher', async () => {
    const claudeDir = directory();
    const command = `"${expectation.nodePath}" "${expectation.bridgeMainPath}" --hook`;
    const settingsPath = join(claudeDir, 'settings.json');
    writeFileSync(
      settingsPath,
      JSON.stringify({
        hooks: {
          SessionStart: [
            {
              matcher: 'startup',
              hooks: [
                { type: 'command', command },
                { type: 'command', command: 'user-hook', timeout: 30 },
              ],
            },
          ],
        },
      }),
    );
    const installer = new ClaudeCodeHookInstaller(claudeDir, expectation);

    await installer.installOrRepair();
    const repaired = JSON.parse(readFileSync(settingsPath, 'utf8')) as {
      hooks: Record<string, Array<{ hooks: unknown[] }>>;
    };
    expect(repaired.hooks['SessionStart']?.[0]?.hooks).toEqual([{ type: 'command', command: 'user-hook', timeout: 30 }]);

    installer.uninstall();
    const uninstalled = JSON.parse(readFileSync(settingsPath, 'utf8')) as {
      hooks: Record<string, Array<{ hooks: unknown[] }>>;
    };
    expect(uninstalled.hooks['SessionStart']?.[0]?.hooks).toEqual([{ type: 'command', command: 'user-hook', timeout: 30 }]);
  });

  it('rejects symlinked settings instead of following it into a different owner', async () => {
    const claudeDir = directory();
    const target = join(claudeDir, 'outside.json');
    writeFileSync(target, '{}');
    symlinkSync(target, join(claudeDir, 'settings.json'));

    await expect(new ClaudeCodeHookInstaller(claudeDir, expectation).installOrRepair()).rejects.toBeInstanceOf(ClaudeCodeHookInstallFailed);
    expect(readFileSync(target, 'utf8')).toBe('{}');
  });

  it.runIf(process.platform === 'win32')('rejects a dangling Windows settings junction instead of reporting absent hooks', async () => {
    const claudeDir = directory();
    const target = join(claudeDir, 'missing-target');
    const settingsPath = join(claudeDir, 'settings.json');
    symlinkSync(target, settingsPath, 'junction');
    expect(existsSync(settingsPath)).toBe(false);
    expect(lstatSync(settingsPath).isSymbolicLink()).toBe(true);
    await expect(new FileClaudeCodeHookProbe(claudeDir, expectation).probeClaudeCodeHooks()).resolves.toMatchObject({
      configured: false,
      definitionDigest: null,
      error: expect.any(String),
    });
    await expect(new ClaudeCodeHookInstaller(claudeDir, expectation).queryHooks()).rejects.toThrow();
    expect(lstatSync(settingsPath).isSymbolicLink()).toBe(true);
    expect(existsSync(target)).toBe(false);
  });

  it('rejects a symlinked Claude root for both mutation and observation', async () => {
    const parent = directory();
    const target = directory();
    const linkedRoot = join(parent, 'claude-link');
    symlinkSync(target, linkedRoot);
    const installer = new ClaudeCodeHookInstaller(linkedRoot, expectation);

    await expect(installer.installOrRepair()).rejects.toBeInstanceOf(ClaudeCodeHookInstallFailed);
    await expect(new FileClaudeCodeHookProbe(linkedRoot, expectation).probeClaudeCodeHooks()).resolves.toMatchObject({
      configured: false,
      error: expect.stringContaining('CONNECTOR_PATH_NOT_DIRECTORY'),
    });
    expect(existsSync(join(target, 'settings.json'))).toBe(false);
  });

  it('does not overwrite malformed user settings while attempting a repair', async () => {
    const claudeDir = directory();
    const settingsPath = join(claudeDir, 'settings.json');
    writeFileSync(settingsPath, '{ not json');

    await expect(new ClaudeCodeHookInstaller(claudeDir, expectation).installOrRepair()).rejects.toBeInstanceOf(ClaudeCodeHookInstallFailed);
    expect(readFileSync(settingsPath, 'utf8')).toBe('{ not json');
  });

  it('does not overwrite or delete an invalid installation identity', async () => {
    const claudeDir = directory();
    const identityPath = join(claudeDir, 'sapilume-installation-id');
    const settingsPath = join(claudeDir, 'settings.json');
    const command = `"${expectation.nodePath}" "${expectation.bridgeMainPath}" --hook`;
    writeFileSync(identityPath, 'user-owned-identity\n');
    writeFileSync(
      settingsPath,
      JSON.stringify({
        hooks: { SessionStart: [{ hooks: [{ type: 'command', command, timeout: 10 }] }] },
      }),
    );
    const installer = new ClaudeCodeHookInstaller(claudeDir, expectation);

    await expect(installer.installOrRepair()).rejects.toBeInstanceOf(ClaudeCodeHookInstallFailed);
    expect(readFileSync(identityPath, 'utf8')).toBe('user-owned-identity\n');
    expect(() => installer.uninstall()).toThrow(ClaudeCodeHookInstallFailed);
    expect(readFileSync(identityPath, 'utf8')).toBe('user-owned-identity\n');
    expect(JSON.parse(readFileSync(settingsPath, 'utf8'))).toMatchObject({
      hooks: { SessionStart: [{ hooks: [{ command }] }] },
    });
  });

  it('does not rewrite a profile that has neither an owned hook nor identity', () => {
    const claudeDir = directory();
    const settingsPath = join(claudeDir, 'settings.json');
    const original = '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"user-hook"}]}]}}';
    writeFileSync(settingsPath, original);

    new ClaudeCodeHookInstaller(claudeDir, expectation).uninstall();
    expect(readFileSync(settingsPath, 'utf8')).toBe(original);
  });

  it('does not create a Claude Code profile while inspecting or uninstalling an absent installation', () => {
    const root = directory();
    const claudeDir = join(root, 'absent-claude-profile');
    const installer = new ClaudeCodeHookInstaller(claudeDir, expectation);

    expect(installer.residue()).toEqual([]);
    installer.uninstall();
    expect(existsSync(claudeDir)).toBe(false);
  });
});
