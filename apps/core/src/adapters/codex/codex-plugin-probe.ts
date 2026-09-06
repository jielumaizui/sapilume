import { createHash } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { canonicalJson } from '../../support/canonical-json.js';
import type { CodexPluginProbe, CodexPluginStatus } from './codex-observation.js';
import { type CodexPlatformPolicy, createCodexPlatformPolicy } from './codex-platform-policy.js';
import { CODEX_MARKETPLACE_NAME, CODEX_MCP_SERVER_NAME, CODEX_PLUGIN_ID, CODEX_PLUGIN_NAME } from './codex-plugin-identity.js';
import {
  CODEX_CONFIG_TOML_MAX_BYTES,
  CODEX_PLUGIN_DEFINITION_MAX_BYTES,
  CodexProfileLeafInvalid,
  readCodexProfileLeaf,
} from './platform/codex-probe-support.js';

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
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[')) {
      const header = /^\[([^\]]+)\]\s*(?:#.*)?$/.exec(trimmed);
      if (header?.[1] === undefined) {
        throw new Error(`invalid Codex TOML section header at line ${index + 1}`);
      }
      inSection = header[1] === sectionHeader;
      if (inSection && found) {
        throw new Error(`duplicate Codex TOML section [${sectionHeader}]`);
      }
      found ||= inSection;
      continue;
    }
    if (!inSection || trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }
    // The official CLI writes Windows paths as TOML literal strings (single
    // quotes, no escapes); both string forms are valid TOML and must parse.
    const match = /^([A-Za-z0-9_-]+)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*'|true|false)$/.exec(trimmed);
    if (match?.[1] === undefined || match[2] === undefined) {
      throw new Error(`unsupported Codex TOML value in [${sectionHeader}] at line ${index + 1}`);
    }
    if (values.has(match[1])) {
      throw new Error(`duplicate Codex TOML key ${match[1]} in [${sectionHeader}]`);
    }
    const rawValue = match[2];
    const value = rawValue.startsWith('"') ? (JSON.parse(rawValue) as unknown) : rawValue.startsWith("'") ? rawValue.slice(1, -1) : rawValue;
    if (typeof value !== 'string') {
      throw new Error(`invalid Codex TOML string at line ${index + 1}`);
    }
    values.set(match[1], value);
  }
  return found ? values : null;
}

interface InstalledCacheState {
  present: boolean;
  version: string | null;
}

function readInstalledCacheState(cachePluginDir: string): InstalledCacheState {
  try {
    const stat = lstatSync(cachePluginDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error('plugin cache path must be a non-symbolic-link directory');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { present: false, version: null };
    }
    throw error;
  }
  const versions = readdirSync(cachePluginDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^\d+\.\d+\.\d+$/.test(entry.name))
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));
  return { present: true, version: versions.at(-1) ?? null };
}

export interface CodexPluginExpectation {
  readonly nodePath: string;
  readonly bridgeMainPath: string;
}

function definitionDigest(definition: unknown): string {
  return `sha256:${createHash('sha256').update(canonicalJson(definition), 'utf8').digest('hex')}`;
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readCodexProfileLeaf(path, CODEX_PLUGIN_DEFINITION_MAX_BYTES)) as unknown;
  } catch (error) {
    if (error instanceof CodexProfileLeafInvalid || (error as NodeJS.ErrnoException).code === 'ENOENT') throw error;
    throw new CodexProfileLeafInvalid('INVALID_JSON', error);
  }
}

function definitionStatus(
  pluginDir: string,
  version: string,
  expected: CodexPluginExpectation | undefined,
  platformPolicy: CodexPlatformPolicy,
): {
  valid: boolean;
  mcpServerConfigured: boolean;
  digest: string | null;
  error: string | null;
} {
  try {
    const manifest = readJson(join(pluginDir, '.codex-plugin', 'plugin.json'));
    const hooks = readJson(join(pluginDir, 'hooks', 'hooks.json'));
    const mcp = readJson(join(pluginDir, '.mcp.json'));
    if (typeof manifest !== 'object' || manifest === null || typeof mcp !== 'object' || mcp === null) {
      return { valid: false, mcpServerConfigured: false, digest: null, error: null };
    }
    const manifestRecord = manifest as Record<string, unknown>;
    const server = (mcp as Record<string, unknown>)[CODEX_MCP_SERVER_NAME];
    if (typeof server !== 'object' || server === null) {
      return { valid: false, mcpServerConfigured: false, digest: null, error: null };
    }
    const serverRecord = server as Record<string, unknown>;
    const command = expected?.nodePath ?? serverRecord['command'];
    const bridgeMainPath = expected?.bridgeMainPath ?? (Array.isArray(serverRecord['args']) ? serverRecord['args'][0] : undefined);
    if (typeof command !== 'string' || !isAbsolute(command) || typeof bridgeMainPath !== 'string' || !isAbsolute(bridgeMainPath)) {
      return { valid: false, mcpServerConfigured: false, digest: null, error: null };
    }
    const expectedMcpServer = { command, args: [bridgeMainPath, '--mcp'] };
    const mcpServerConfigured = isDeepStrictEqual(server, expectedMcpServer);
    const hookCommand = `"${command}" "${bridgeMainPath}" --hook`;
    const commandHook = (timeout: number, additionalContextLimit?: number) => ({
      hooks: [
        {
          type: 'command',
          ...platformPolicy.pluginHookCommand(hookCommand),
          timeout,
          ...(additionalContextLimit === undefined ? {} : { additionalContextLimit }),
        },
      ],
    });
    const expectedHooks = {
      hooks: {
        SessionStart: [commandHook(10)],
        UserPromptSubmit: [commandHook(10, 2500)],
        Stop: [commandHook(10)],
        SessionEnd: [commandHook(3)],
      },
    };
    const manifestValid =
      manifestRecord['name'] === CODEX_PLUGIN_NAME &&
      manifestRecord['version'] === version &&
      manifestRecord['hooks'] === './hooks/hooks.json' &&
      manifestRecord['mcpServers'] === './.mcp.json';
    const valid = manifestValid && mcpServerConfigured && isDeepStrictEqual(hooks, expectedHooks);
    return {
      valid,
      mcpServerConfigured,
      digest: valid ? definitionDigest({ manifest, hooks, mcp }) : null,
      error: null,
    };
  } catch (error) {
    return {
      valid: false,
      mcpServerConfigured: false,
      digest: null,
      error: `plugin definition could not be read: ${error instanceof CodexProfileLeafInvalid ? error.message : 'CODEX_PROFILE_DEFINITION_INVALID'}`,
    };
  }
}

/**
 * Read-only Codex plugin probe. It only reads files (Codex config.toml and
 * the plugin cache), never spawns Codex and never writes — so it has no side
 * effects on the real user profile.
 */
export class FileCodexPluginProbe implements CodexPluginProbe {
  constructor(
    private readonly codexHome: string = process.env['CODEX_HOME'] ?? join(homedir(), '.codex'),
    private readonly expected?: CodexPluginExpectation,
    private readonly platformPolicy: CodexPlatformPolicy = createCodexPlatformPolicy(),
  ) {}

  probeCodexPlugin(): Promise<CodexPluginStatus> {
    try {
      return Promise.resolve(this.probe());
    } catch (error) {
      return Promise.resolve({
        marketplaceRegistered: false,
        marketplaceSource: null,
        pluginRegistered: false,
        cachePresent: false,
        pluginInstalled: false,
        pluginEnabled: false,
        installedVersion: null,
        mcpServerConfigured: false,
        definitionDigest: null,
        error: error instanceof CodexProfileLeafInvalid ? error.message : 'CODEX_PLUGIN_PROBE_FAILED',
      });
    }
  }

  private probe(): CodexPluginStatus {
    const configPath = join(this.codexHome, 'config.toml');
    const cachePluginDir = join(this.codexHome, 'plugins', 'cache', CODEX_MARKETPLACE_NAME, CODEX_PLUGIN_NAME);

    let configContent = '';
    try {
      configContent = readCodexProfileLeaf(configPath, CODEX_CONFIG_TOML_MAX_BYTES);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }

    let marketplaceSection: Map<string, string> | null;
    let pluginSection: Map<string, string> | null;
    try {
      marketplaceSection = readTomlSection(configContent, `marketplaces.${CODEX_MARKETPLACE_NAME}`);
      pluginSection = readTomlSection(configContent, `plugins."${CODEX_PLUGIN_ID}"`);
    } catch (error) {
      throw new CodexProfileLeafInvalid('INVALID_TOML', error);
    }
    const cache = readInstalledCacheState(cachePluginDir);
    const cachedVersion = cache.version;
    const definition =
      cachedVersion === null
        ? { valid: false, mcpServerConfigured: false, digest: null, error: null }
        : definitionStatus(join(cachePluginDir, cachedVersion), cachedVersion, this.expected, this.platformPolicy);

    const pluginRegistered = pluginSection !== null;
    const cachePresent = cache.present;
    const pluginInstalled = pluginRegistered && cachedVersion !== null;
    return {
      marketplaceRegistered: marketplaceSection !== null,
      marketplaceSource: marketplaceSection?.get('source') ?? null,
      pluginRegistered,
      cachePresent,
      pluginInstalled,
      pluginEnabled: pluginSection?.get('enabled') === 'true',
      installedVersion: pluginSection === null ? null : cachedVersion,
      mcpServerConfigured: pluginSection !== null && definition.mcpServerConfigured,
      definitionDigest: pluginInstalled && definition.valid ? definition.digest : null,
      error: definition.error,
    };
  }
}
