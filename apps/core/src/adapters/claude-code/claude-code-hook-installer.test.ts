import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FileClaudeCodeHookProbe } from './claude-code-hook-probe.js';
import { ClaudeCodeHookInstallFailed, ClaudeCodeHookInstaller } from './claude-code-hook-installer.js';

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

afterEach(() => {
  while (directories.length > 0) rmSync(directories.pop()!, { recursive: true, force: true });
});

describe('ClaudeCodeHookInstaller', () => {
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
      error: null,
    });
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

    await installer.installOrRepair();

    const settings = JSON.parse(readFileSync(join(claudeDir, 'settings.json'), 'utf8')) as {
      hooks: Record<string, unknown[]>;
    };
    expect(settings.hooks['SessionStart']).toHaveLength(1);
    expect(settings.hooks['UserPromptSubmit']).toHaveLength(1);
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
