import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type {
  CodexPluginProbe,
  CodexPluginStatus,
} from '../gateway/local-agent-gateway/local-agent-gateway.js';
import {
  CODEX_MARKETPLACE_NAME,
  CODEX_MCP_SERVER_NAME,
  CODEX_PLUGIN_ID,
  CODEX_PLUGIN_NAME,
} from '../gateway/local-agent-gateway/codex-plugin-identity.js';

/**
 * Reads the exact TOML sections Sapilume's installer asks Codex to write.
 * This is deliberately not a general TOML parser: it matches the two known
 * section headers and simple `key = value` lines inside them; anything
 * unexpected makes the probe fail closed instead of guessing.
 */
function readTomlSection(content: string, sectionHeader: string): Map<string, string> | null {
  const lines = content.split('\n');
  let inSection = false;
  let found = false;
  const values = new Map<string, string>();
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[')) {
      if (inSection) {
        break;
      }
      inSection = trimmed === `[${sectionHeader}]`;
      found = found || inSection;
      continue;
    }
    if (!inSection || trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }
    const match = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(trimmed);
    if (match?.[1] !== undefined && match[2] !== undefined) {
      values.set(match[1], match[2].replace(/^"|"$/g, ''));
    }
  }
  return found ? values : null;
}

function readInstalledVersion(cachePluginDir: string): string | null {
  if (!existsSync(cachePluginDir)) {
    return null;
  }
  const versions = readdirSync(cachePluginDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d+\.\d+\.\d+$/.test(entry.name))
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));
  return versions.at(-1) ?? null;
}

function readMcpServerConfigured(cachePluginDir: string, version: string | null): boolean {
  if (version === null) {
    return false;
  }
  const mcpConfigPath = join(cachePluginDir, version, '.mcp.json');
  try {
    const parsed: unknown = JSON.parse(readFileSync(mcpConfigPath, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) {
      return false;
    }
    const direct = parsed as Record<string, unknown>;
    const wrapped = direct['mcp_servers'];
    const servers =
      typeof wrapped === 'object' && wrapped !== null
        ? (wrapped as Record<string, unknown>)
        : direct;
    return Object.hasOwn(servers, CODEX_MCP_SERVER_NAME);
  } catch {
    return false;
  }
}

/**
 * Read-only Codex plugin probe. It only reads files (Codex config.toml and
 * the plugin cache), never spawns Codex and never writes — so it has no side
 * effects on the real user profile.
 */
export class MacosCodexPluginProbe implements CodexPluginProbe {
  constructor(
    private readonly codexHome: string = process.env['CODEX_HOME'] ??
      join(homedir(), '.codex'),
  ) {}

  probeCodexPlugin(): Promise<CodexPluginStatus> {
    try {
      return Promise.resolve(this.probe());
    } catch (error) {
      return Promise.resolve({
        marketplaceRegistered: false,
        pluginInstalled: false,
        pluginEnabled: false,
        installedVersion: null,
        mcpServerConfigured: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private probe(): CodexPluginStatus {
    const configPath = join(this.codexHome, 'config.toml');
    const cachePluginDir = join(
      this.codexHome,
      'plugins',
      'cache',
      CODEX_MARKETPLACE_NAME,
      CODEX_PLUGIN_NAME,
    );

    let configContent = '';
    try {
      configContent = readFileSync(configPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }

    const marketplaceSection = readTomlSection(
      configContent,
      `marketplaces.${CODEX_MARKETPLACE_NAME}`,
    );
    const pluginSection = readTomlSection(configContent, `plugins."${CODEX_PLUGIN_ID}"`);
    const installedVersion = readInstalledVersion(cachePluginDir);

    const pluginInstalled = pluginSection !== null && installedVersion !== null;
    return {
      marketplaceRegistered: marketplaceSection !== null,
      pluginInstalled,
      pluginEnabled: pluginSection !== null && pluginSection.get('enabled') !== 'false',
      installedVersion: pluginInstalled ? installedVersion : null,
      mcpServerConfigured: pluginInstalled
        ? readMcpServerConfigured(cachePluginDir, installedVersion)
        : false,
      error: null,
    };
  }
}
