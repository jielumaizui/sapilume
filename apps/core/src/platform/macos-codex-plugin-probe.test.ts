import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MacosCodexPluginProbe } from './macos-codex-plugin-probe.js';

const MCP_CONFIG = JSON.stringify({ sapilume: { command: '/usr/local/bin/node', args: ['mcp.js'] } });

describe('MacosCodexPluginProbe', () => {
  let codexHome: string;

  beforeEach(() => {
    codexHome = mkdtempSync(join(tmpdir(), 'sapilume-plugin-probe-'));
  });

  afterEach(() => {
    rmSync(codexHome, { recursive: true, force: true });
  });

  function writeConfig(content: string): void {
    writeFileSync(join(codexHome, 'config.toml'), content);
  }

  function writeCache(version: string, options: { withMcp?: boolean } = {}): void {
    const pluginDir = join(
      codexHome,
      'plugins',
      'cache',
      'sapilume-local',
      'sapilume',
      version,
    );
    mkdirSync(join(pluginDir, '.codex-plugin'), { recursive: true });
    writeFileSync(
      join(pluginDir, '.codex-plugin', 'plugin.json'),
      JSON.stringify({ name: 'sapilume', version }),
    );
    if (options.withMcp ?? false) {
      writeFileSync(join(pluginDir, '.mcp.json'), MCP_CONFIG);
    }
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
    const status = await new MacosCodexPluginProbe(codexHome).probeCodexPlugin();
    expect(status).toEqual({
      marketplaceRegistered: false,
      pluginInstalled: false,
      pluginEnabled: false,
      installedVersion: null,
      mcpServerConfigured: false,
      error: null,
    });
  });

  it('reads an installed, enabled plugin with its cached version and MCP config', async () => {
    writeConfig(CONFIG_INSTALLED);
    writeCache('0.1.0', { withMcp: true });

    const status = await new MacosCodexPluginProbe(codexHome).probeCodexPlugin();
    expect(status).toEqual({
      marketplaceRegistered: true,
      pluginInstalled: true,
      pluginEnabled: true,
      installedVersion: '0.1.0',
      mcpServerConfigured: true,
      error: null,
    });
  });

  it('reports a disabled plugin without rewriting it as uninstalled', async () => {
    writeConfig(CONFIG_INSTALLED.replace('enabled = true', 'enabled = false'));
    writeCache('0.1.0');

    const status = await new MacosCodexPluginProbe(codexHome).probeCodexPlugin();
    expect(status.pluginInstalled).toBe(true);
    expect(status.pluginEnabled).toBe(false);
  });

  it('treats a config entry without a cache copy as damaged, not installed', async () => {
    writeConfig(CONFIG_INSTALLED);

    const status = await new MacosCodexPluginProbe(codexHome).probeCodexPlugin();
    expect(status.pluginInstalled).toBe(false);
    expect(status.installedVersion).toBeNull();
  });

  it('fails closed with an error on an unreadable config instead of guessing', async () => {
    writeConfig(CONFIG_INSTALLED);
    // A directory at the config path makes reads fail with EISDIR.
    rmSync(join(codexHome, 'config.toml'));
    mkdirSync(join(codexHome, 'config.toml'));

    const status = await new MacosCodexPluginProbe(codexHome).probeCodexPlugin();
    expect(status.error).toEqual(expect.any(String));
    expect(status.pluginInstalled).toBe(false);
  });
});
