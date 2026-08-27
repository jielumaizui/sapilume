import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type CodexPlatformPolicy, createCodexPlatformPolicy } from './codex-platform-policy.js';
import { FileCodexPluginProbe } from './codex-plugin-probe.js';

describe('FileCodexPluginProbe', () => {
  let codexHome: string;
  let bridgeMainPath: string;

  beforeEach(() => {
    codexHome = mkdtempSync(join(tmpdir(), 'sapilume-plugin-probe-'));
    bridgeMainPath = join(codexHome, 'connector-main.js');
  });

  afterEach(() => {
    rmSync(codexHome, { recursive: true, force: true });
  });

  function writeConfig(content: string): void {
    writeFileSync(join(codexHome, 'config.toml'), content);
  }

  function writeCache(version: string, platformPolicy: CodexPlatformPolicy = createCodexPlatformPolicy('darwin')): string {
    const pluginDir = join(codexHome, 'plugins', 'cache', 'sapilume-local', 'sapilume', version);
    mkdirSync(join(pluginDir, '.codex-plugin'), { recursive: true });
    writeFileSync(
      join(pluginDir, '.codex-plugin', 'plugin.json'),
      JSON.stringify({
        name: 'sapilume',
        version,
        hooks: './hooks/hooks.json',
        mcpServers: './.mcp.json',
      }),
    );
    mkdirSync(join(pluginDir, 'hooks'), { recursive: true });
    const command = `"${process.execPath}" "${bridgeMainPath}" --hook`;
    const hook = (timeout: number, additionalContextLimit?: number) => ({
      hooks: [
        {
          type: 'command',
          ...platformPolicy.pluginHookCommand(command),
          timeout,
          ...(additionalContextLimit === undefined ? {} : { additionalContextLimit }),
        },
      ],
    });
    writeFileSync(
      join(pluginDir, 'hooks', 'hooks.json'),
      JSON.stringify({
        hooks: {
          SessionStart: [hook(10)],
          UserPromptSubmit: [hook(10, 2500)],
          Stop: [hook(10)],
          SessionEnd: [hook(3)],
        },
      }),
    );
    writeFileSync(
      join(pluginDir, '.mcp.json'),
      JSON.stringify({
        sapilume: { command: process.execPath, args: [bridgeMainPath, '--mcp'] },
      }),
    );
    return pluginDir;
  }

  function probe(platformPolicy: CodexPlatformPolicy = createCodexPlatformPolicy('darwin')) {
    return new FileCodexPluginProbe(
      codexHome,
      {
        nodePath: process.execPath,
        bridgeMainPath,
      },
      platformPolicy,
    ).probeCodexPlugin();
  }

  const CONFIG_INSTALLED = `
[marketplaces.sapilume-local]
last_updated = "2026-08-04T14:12:25Z"
source_type = "local"
source = "/some/marketplace"

[plugins."sapilume@sapilume-local"]
enabled = true
`;

  it('reports a fresh Codex home as not installed', async () => {
    const status = await probe();
    expect(status).toEqual({
      marketplaceRegistered: false,
      marketplaceSource: null,
      pluginRegistered: false,
      cachePresent: false,
      pluginInstalled: false,
      pluginEnabled: false,
      installedVersion: null,
      mcpServerConfigured: false,
      definitionDigest: null,
      error: null,
    });
  });

  it('reads an installed, enabled plugin with its cached version and MCP config', async () => {
    writeConfig(CONFIG_INSTALLED);
    writeCache('0.1.0');

    const status = await probe();
    expect(status).toMatchObject({
      marketplaceRegistered: true,
      marketplaceSource: '/some/marketplace',
      pluginRegistered: true,
      cachePresent: true,
      pluginInstalled: true,
      pluginEnabled: true,
      installedVersion: '0.1.0',
      mcpServerConfigured: true,
      error: null,
    });
    expect(status.definitionDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it('accepts macOS and Windows hook definitions only under their exact platform policy', async () => {
    const macos = createCodexPlatformPolicy('darwin');
    const windows = createCodexPlatformPolicy('win32');
    writeConfig(CONFIG_INSTALLED);

    writeCache('0.1.0', macos);
    expect((await probe(macos)).definitionDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect((await probe(windows)).definitionDigest).toBeNull();

    writeCache('0.1.0', windows);
    expect((await probe(windows)).definitionDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect((await probe(macos)).definitionDigest).toBeNull();
  });

  it('reads the TOML literal-string source the official CLI writes on Windows', async () => {
    // The pinned CLI on Windows writes single-quoted TOML literal strings with
    // the extended-length path form; both are valid TOML the probe must read.
    writeConfig(CONFIG_INSTALLED.replace('"/some/marketplace"', `'C:\\Users\\test\\marketplace'`));
    writeCache('0.1.0');

    const status = await probe();
    expect(status).toMatchObject({ marketplaceRegistered: true, marketplaceSource: 'C:\\Users\\test\\marketplace', error: null });
  });

  it('rejects an unterminated TOML literal string instead of guessing', async () => {
    writeConfig(CONFIG_INSTALLED.replace('"/some/marketplace"', `'C:\\unterminated`));
    writeCache('0.1.0');

    const status = await probe();
    expect(status.error).toContain('unsupported Codex TOML value');
    expect(status.marketplaceRegistered).toBe(false);
  });

  it('keeps the definition digest stable across semantically irrelevant JSON key order', async () => {
    writeConfig(CONFIG_INSTALLED);
    const pluginDir = writeCache('0.1.0');
    const originalDigest = (await probe()).definitionDigest;

    writeFileSync(
      join(pluginDir, '.codex-plugin', 'plugin.json'),
      JSON.stringify({
        mcpServers: './.mcp.json',
        hooks: './hooks/hooks.json',
        version: '0.1.0',
        name: 'sapilume',
      }),
    );

    expect((await probe()).definitionDigest).toBe(originalDigest);
  });

  it('reports a disabled plugin without rewriting it as uninstalled', async () => {
    writeConfig(CONFIG_INSTALLED.replace('enabled = true', 'enabled = false'));
    writeCache('0.1.0');

    const status = await probe();
    expect(status.pluginInstalled).toBe(true);
    expect(status.pluginEnabled).toBe(false);
  });

  it('treats a config entry without a cache copy as damaged, not installed', async () => {
    writeConfig(CONFIG_INSTALLED);

    const status = await probe();
    expect(status.pluginInstalled).toBe(false);
    expect(status.installedVersion).toBeNull();
  });

  it('reports an empty or malformed cache directory as a present leftover', async () => {
    mkdirSync(join(codexHome, 'plugins', 'cache', 'sapilume-local', 'sapilume'), { recursive: true });

    const status = await probe();
    expect(status).toMatchObject({
      cachePresent: true,
      pluginInstalled: false,
      installedVersion: null,
      error: null,
    });
  });

  it('fails closed when the cache object is not a directory', async () => {
    const parent = join(codexHome, 'plugins', 'cache', 'sapilume-local');
    mkdirSync(parent, { recursive: true });
    writeFileSync(join(parent, 'sapilume'), 'not-a-cache-directory');

    const status = await probe();
    expect(status.error).toEqual(expect.any(String));
    expect(status.cachePresent).toBe(false);
    expect(status.pluginInstalled).toBe(false);
  });

  it('fails closed with an error on an unreadable config instead of guessing', async () => {
    writeConfig(CONFIG_INSTALLED);
    // A directory at the config path makes reads fail with EISDIR.
    rmSync(join(codexHome, 'config.toml'));
    mkdirSync(join(codexHome, 'config.toml'));

    const status = await probe();
    expect(status.error).toEqual(expect.any(String));
    expect(status.pluginInstalled).toBe(false);
  });

  it('treats a missing or changed Hook definition as a damaged installation', async () => {
    writeConfig(CONFIG_INSTALLED);
    const pluginDir = writeCache('0.1.0');
    writeFileSync(join(pluginDir, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { SessionStart: [] } }));

    const status = await probe();

    expect(status).toMatchObject({
      pluginInstalled: true,
      installedVersion: '0.1.0',
      definitionDigest: null,
      error: null,
    });
  });

  it('reports malformed or unreadable definition files instead of hiding the probe cause', async () => {
    writeConfig(CONFIG_INSTALLED);
    const pluginDir = writeCache('0.1.0');
    writeFileSync(join(pluginDir, 'hooks', 'hooks.json'), '{not-json');

    const malformed = await probe();
    expect(malformed).toMatchObject({
      pluginInstalled: true,
      definitionDigest: null,
    });
    expect(malformed.error).toContain('plugin definition could not be read');

    rmSync(join(pluginDir, 'hooks', 'hooks.json'));
    mkdirSync(join(pluginDir, 'hooks', 'hooks.json'));
    const unreadable = await probe();
    expect(unreadable.error).toContain('plugin definition could not be read');
  });

  it('fails closed on malformed or duplicate keys in the owned TOML sections', async () => {
    writeConfig(`${CONFIG_INSTALLED}\n[plugins."sapilume@sapilume-local"]\nenabled = true\n`);
    expect((await probe()).error).toContain('duplicate Codex TOML section');

    writeConfig(CONFIG_INSTALLED.replace('enabled = true', 'enabled = true\nenabled = false'));
    expect((await probe()).error).toContain('duplicate Codex TOML key');

    writeConfig(CONFIG_INSTALLED.replace('enabled = true', 'enabled = [true]'));
    expect((await probe()).error).toContain('unsupported Codex TOML value');
  });

  it('rejects a coherent-looking plugin that launches a different bridge', async () => {
    writeConfig(CONFIG_INSTALLED);
    writeCache('0.1.0');

    const status = await new FileCodexPluginProbe(codexHome, {
      nodePath: process.execPath,
      bridgeMainPath: join(codexHome, 'other-main.js'),
    }).probeCodexPlugin();

    expect(status.pluginInstalled).toBe(true);
    expect(status.mcpServerConfigured).toBe(false);
  });
});
