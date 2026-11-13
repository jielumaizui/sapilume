import { createHash } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { assertNonSymlinkDirectory } from '@sapilume/agent-connector-bridge/safe-files';
import { parse as parseToml } from 'smol-toml';
import { canonicalJson } from '../../support/canonical-json.js';
import { type CodexMarketplaceConfiguration, codexMarketplaceConfigurationSchema } from './codex-marketplace-configuration.js';
import type { CodexPluginProbe, CodexPluginStatus } from './codex-observation.js';
import { type CodexPlatformPolicy, createCodexPlatformPolicy } from './codex-platform-policy.js';
import { CODEX_MARKETPLACE_NAME, CODEX_MCP_SERVER_NAME, CODEX_PLUGIN_ID, CODEX_PLUGIN_NAME } from './codex-plugin-identity.js';
import { readCodexPluginTemplate } from './codex-plugin-template.js';
import {
  CODEX_CONFIG_TOML_MAX_BYTES,
  CODEX_PLUGIN_DEFINITION_MAX_BYTES,
  CodexProfileLeafInvalid,
  readCodexProfileLeaf,
} from './platform/codex-probe-support.js';

export const CODEX_PLUGIN_FILES = {
  manifest: { path: '.codex-plugin/plugin.json', template: 'plugin.json' },
  hooks: { path: 'hooks/hooks.json', template: 'hooks.json' },
  mcp: { path: '.mcp.json', template: 'mcp.json' },
} as const;

/**
 * Preserves the POSIX probe's existing section-reading contract.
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

function readWindowsTomlSection(document: Record<string, unknown>, groupName: 'marketplaces' | 'plugins', name: string): Map<string, string> | null {
  if (!Object.hasOwn(document, groupName)) return null;
  const group = document[groupName];
  if (group === null || typeof group !== 'object' || Array.isArray(group) || group instanceof Date) throw new Error('invalid Codex TOML group');
  if (!Object.hasOwn(group, name)) return null;
  const section = (group as Record<string, unknown>)[name];
  if (section === null || typeof section !== 'object' || Array.isArray(section) || section instanceof Date) throw new Error('invalid Codex TOML section');
  const values = new Map<string, string>();
  for (const [key, value] of Object.entries(section)) {
    if (groupName === 'plugins' ? key !== 'enabled' || typeof value !== 'boolean' : typeof value !== 'string') {
      throw new Error('unexpected Codex registration field or value');
    }
    values.set(key, String(value));
  }
  return values;
}

interface InstalledCacheState {
  present: boolean;
  versions: readonly string[];
}

function readInstalledCacheState(cachePluginDir: string, inspectComplete: boolean): InstalledCacheState {
  try {
    const stat = lstatSync(cachePluginDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error('plugin cache path must be a non-symbolic-link directory');
    }
    if (inspectComplete) assertNonSymlinkDirectory(cachePluginDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { present: false, versions: [] };
    }
    throw error;
  }
  const entries = readdirSync(cachePluginDir, { withFileTypes: true });
  if (inspectComplete) {
    for (const entry of entries) {
      const metadata = lstatSync(join(cachePluginDir, entry.name));
      if (!/^\d+\.\d+\.\d+$/.test(entry.name) || metadata.isSymbolicLink() || !metadata.isDirectory()) {
        throw new CodexProfileLeafInvalid('UNRECOGNIZED_PLUGIN_CACHE_ENTRY');
      }
    }
  }
  const versions = entries
    .filter((entry) => entry.isDirectory() && /^\d+\.\d+\.\d+$/.test(entry.name))
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));
  return { present: true, versions };
}

export interface CodexPluginExpectation {
  readonly nodePath: string;
  readonly bridgeMainPath: string;
  readonly templatesDir?: string;
}

function definitionDigest(definition: unknown): string {
  return `sha256:${createHash('sha256').update(canonicalJson(definition), 'utf8').digest('hex')}`;
}

function readJson(path: string): { content: string; value: unknown } {
  try {
    const content = readCodexProfileLeaf(path, CODEX_PLUGIN_DEFINITION_MAX_BYTES);
    return { content, value: JSON.parse(content) as unknown };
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
  allowMissing = false,
): {
  valid: boolean;
  mcpServerConfigured: boolean;
  digest: string | null;
  error: string | null;
  files?: Readonly<{ manifest: string | null; hooks: string | null; mcp: string | null }>;
} {
  try {
    const manifestPath = join(pluginDir, CODEX_PLUGIN_FILES.manifest.path);
    const hooksPath = join(pluginDir, CODEX_PLUGIN_FILES.hooks.path);
    const mcpPath = join(pluginDir, CODEX_PLUGIN_FILES.mcp.path);
    if (platformPolicy.inspectCompletePluginCache) {
      const directories = [pluginDir, join(pluginDir, '.codex-plugin'), join(pluginDir, 'hooks')];
      const files = new Set([manifestPath, hooksPath, mcpPath]);
      for (const directory of directories) {
        try {
          assertNonSymlinkDirectory(directory);
        } catch (error) {
          if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw error;
        }
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
          const path = join(directory, entry.name);
          const metadata = lstatSync(path);
          if (metadata.isSymbolicLink() || (directories.includes(path) ? !metadata.isDirectory() : !files.has(path) || !metadata.isFile())) {
            throw new CodexProfileLeafInvalid('UNRECOGNIZED_PLUGIN_DEFINITION_ENTRY');
          }
        }
      }
    }
    const readDefinition = (path: string) => {
      try {
        return readJson(path);
      } catch (error) {
        if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return { content: null, value: null };
        throw error;
      }
    };
    const manifestFile = readDefinition(manifestPath);
    const hooksFile = readDefinition(hooksPath);
    const mcpFile = readDefinition(mcpPath);
    const manifest = manifestFile.value;
    const hooks = hooksFile.value;
    const mcp = mcpFile.value;
    if (
      (manifestFile.content !== null && (typeof manifest !== 'object' || manifest === null)) ||
      (mcpFile.content !== null && (typeof mcp !== 'object' || mcp === null))
    ) {
      return { valid: false, mcpServerConfigured: false, digest: null, error: null };
    }
    const manifestRecord = (manifest ?? {}) as Record<string, unknown>;
    const server =
      mcpFile.content === null ? { command: expected?.nodePath, args: [expected?.bridgeMainPath] } : (mcp as Record<string, unknown>)[CODEX_MCP_SERVER_NAME];
    if (typeof server !== 'object' || server === null) {
      return { valid: false, mcpServerConfigured: false, digest: null, error: null };
    }
    const serverRecord = server as Record<string, unknown>;
    const command = expected?.nodePath ?? serverRecord['command'];
    const bridgeMainPath = expected?.bridgeMainPath ?? (Array.isArray(serverRecord['args']) ? serverRecord['args'][0] : undefined);
    if (typeof command !== 'string' || !isAbsolute(command) || typeof bridgeMainPath !== 'string' || !isAbsolute(bridgeMainPath)) {
      return { valid: false, mcpServerConfigured: false, digest: null, error: null };
    }
    let mcpServerConfigured: boolean;
    let hooksValid: boolean;
    let manifestValid: boolean;
    if (platformPolicy.inspectCompletePluginCache) {
      const templatesDir = expected?.templatesDir;
      if (templatesDir === undefined) throw new CodexProfileLeafInvalid('PLUGIN_TEMPLATE_EXPECTATION_MISSING');
      const layout = { templatesDir, nodePath: command, bridgeMainPath, pluginVersion: version };
      manifestValid =
        (allowMissing && manifestFile.content === null) ||
        isDeepStrictEqual(manifest, JSON.parse(readCodexPluginTemplate('plugin.json', layout, platformPolicy)));
      mcpServerConfigured = isDeepStrictEqual(mcp, JSON.parse(readCodexPluginTemplate('mcp.json', layout, platformPolicy)));
      hooksValid = isDeepStrictEqual(hooks, JSON.parse(readCodexPluginTemplate('hooks.json', layout, platformPolicy)));
    } else {
      const expectedMcpServer = { command, args: [bridgeMainPath, '--mcp'] };
      mcpServerConfigured = isDeepStrictEqual(server, expectedMcpServer);
      const hookCommand = [command, bridgeMainPath, '--hook'];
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
      hooksValid = isDeepStrictEqual(hooks, expectedHooks);
      manifestValid =
        manifestRecord['name'] === CODEX_PLUGIN_NAME &&
        manifestRecord['version'] === version &&
        manifestRecord['hooks'] === './hooks/hooks.json' &&
        manifestRecord['mcpServers'] === './.mcp.json';
    }
    const valid =
      manifestValid && (mcpServerConfigured || (allowMissing && mcpFile.content === null)) && (hooksValid || (allowMissing && hooksFile.content === null));
    return {
      valid,
      mcpServerConfigured,
      digest: valid ? definitionDigest({ manifest, hooks, mcp }) : null,
      error: null,
      ...(valid ? { files: { manifest: manifestFile.content, hooks: hooksFile.content, mcp: mcpFile.content } } : {}),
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
      return Promise.resolve(this.readState().status);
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

  capturePluginState(allowMissing = false): {
    configuration: { enabled?: boolean } | null;
    cachePresent: boolean;
    versions: Array<{ version: string; manifest: string | null; hooks: string | null; mcp: string | null }>;
  } {
    if (!this.platformPolicy.inspectCompletePluginCache) throw new CodexProfileLeafInvalid('WINDOWS_PLUGIN_STATE_REQUIRED');
    const state = this.readState(allowMissing);
    if (state.status.error !== null) throw new CodexProfileLeafInvalid(state.status.error);
    return { configuration: state.configuration, cachePresent: state.status.cachePresent, versions: state.versions };
  }

  captureMarketplaceState(): { status: CodexPluginStatus; configuration: CodexMarketplaceConfiguration | null } {
    if (!this.platformPolicy.inspectCompletePluginCache) throw new CodexProfileLeafInvalid('WINDOWS_MARKETPLACE_STATE_REQUIRED');
    const state = this.readState();
    if (state.status.error !== null) throw new CodexProfileLeafInvalid(state.status.error);
    return { status: state.status, configuration: state.marketplaceConfiguration };
  }

  private readState(allowMissing = false): {
    status: CodexPluginStatus;
    marketplaceConfiguration: CodexMarketplaceConfiguration | null;
    configuration: { enabled?: boolean } | null;
    versions: Array<{ version: string; manifest: string | null; hooks: string | null; mcp: string | null }>;
  } {
    const configPath = join(this.codexHome, 'config.toml');
    const cachePluginDir = join(this.codexHome, 'plugins', 'cache', CODEX_MARKETPLACE_NAME, CODEX_PLUGIN_NAME);
    if (this.platformPolicy.inspectCompletePluginCache) {
      // Local marketplace add does not create this CLI-managed snapshot, but remove deletes it.
      const marketplaceCache = join(this.codexHome, '.tmp', 'marketplaces');
      try {
        assertNonSymlinkDirectory(marketplaceCache);
        lstatSync(join(marketplaceCache, CODEX_MARKETPLACE_NAME));
        throw new CodexProfileLeafInvalid('UNEXPECTED_LOCAL_MARKETPLACE_SNAPSHOT');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }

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
    let marketplaceConfiguration: CodexMarketplaceConfiguration | null = null;
    try {
      if (this.platformPolicy.inspectCompletePluginCache) {
        const document = parseToml(configContent, { maxDepth: 64, integersAsBigInt: true });
        marketplaceSection = readWindowsTomlSection(document, 'marketplaces', CODEX_MARKETPLACE_NAME);
        pluginSection = readWindowsTomlSection(document, 'plugins', CODEX_PLUGIN_ID);
      } else {
        marketplaceSection = readTomlSection(configContent, `marketplaces.${CODEX_MARKETPLACE_NAME}`);
        pluginSection = readTomlSection(configContent, `plugins."${CODEX_PLUGIN_ID}"`);
      }
    } catch (error) {
      throw new CodexProfileLeafInvalid('INVALID_TOML', error);
    }
    if (this.platformPolicy.inspectCompletePluginCache && marketplaceSection !== null) {
      const configuration = codexMarketplaceConfigurationSchema.safeParse(Object.fromEntries(marketplaceSection));
      if (!configuration.success || (configuration.data.source !== undefined && !isAbsolute(configuration.data.source))) {
        throw new CodexProfileLeafInvalid('MARKETPLACE_REGISTRATION_CONFLICT');
      }
      marketplaceConfiguration = configuration.data;
    }
    const cache = readInstalledCacheState(cachePluginDir, this.platformPolicy.inspectCompletePluginCache);
    const cachedVersion = cache.versions.at(-1) ?? null;
    const versions: Array<{ version: string; manifest: string | null; hooks: string | null; mcp: string | null }> = [];
    if (this.platformPolicy.inspectCompletePluginCache) {
      for (const version of cache.versions.slice(0, -1)) {
        const older = definitionStatus(join(cachePluginDir, version), version, this.expected, this.platformPolicy, allowMissing);
        if (!older.valid || older.error !== null || older.files === undefined) throw new CodexProfileLeafInvalid('INVALID_RETAINED_PLUGIN_CACHE_DEFINITION');
        versions.push({ version, ...older.files });
      }
    }
    const definition: ReturnType<typeof definitionStatus> =
      cachedVersion === null
        ? { valid: false, mcpServerConfigured: false, digest: null, error: null }
        : definitionStatus(join(cachePluginDir, cachedVersion), cachedVersion, this.expected, this.platformPolicy, allowMissing);
    if (this.platformPolicy.inspectCompletePluginCache && cachedVersion !== null && definition.files !== undefined) {
      versions.push({ version: cachedVersion, ...definition.files });
    }

    const pluginRegistered = pluginSection !== null;
    const cachePresent = cache.present;
    const pluginInstalled = pluginRegistered && cachedVersion !== null;
    const exposeCacheDefinition = pluginRegistered || this.platformPolicy.inspectCompletePluginCache;
    const status: CodexPluginStatus = {
      marketplaceRegistered: marketplaceSection !== null,
      marketplaceSource: marketplaceSection?.get('source') ?? null,
      pluginRegistered,
      cachePresent,
      pluginInstalled,
      pluginEnabled: pluginSection?.get('enabled') === 'true',
      installedVersion: exposeCacheDefinition ? cachedVersion : null,
      mcpServerConfigured: exposeCacheDefinition && definition.mcpServerConfigured,
      definitionDigest: exposeCacheDefinition && cachedVersion !== null && definition.valid ? definition.digest : null,
      error:
        definition.error ??
        (this.platformPolicy.inspectCompletePluginCache && cachedVersion !== null && !definition.valid
          ? 'CODEX_PROFILE_LEAF_INVALID:INVALID_PLUGIN_CACHE_DEFINITION'
          : null),
    };
    return {
      status,
      marketplaceConfiguration,
      configuration: pluginSection === null ? null : pluginSection.has('enabled') ? { enabled: pluginSection.get('enabled') === 'true' } : {},
      versions,
    };
  }
}
