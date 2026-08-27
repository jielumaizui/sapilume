import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { CODEX_AGENT_TYPE } from '../../modules/user-control/agent-catalog.js';
import { cleanupAndRethrow } from '../../support/resource-cleanup.js';
import type { CodexCliRunner } from './codex-cli-process.js';
import type { CodexPluginStatus } from './codex-observation.js';
import { CODEX_COMPATIBILITY_POLICY } from './codex-observation.js';
import { type CodexPlatformPolicy, createCodexPlatformPolicy } from './codex-platform-policy.js';
import { CODEX_MARKETPLACE_NAME, CODEX_PLUGIN_ID } from './codex-plugin-identity.js';
import { FileCodexPluginProbe } from './codex-plugin-probe.js';

export class CodexPluginInstallFailed extends Error {
  readonly code = 'CODEX_PLUGIN_INSTALL_FAILED';

  constructor(detail: string) {
    super(`Sapilume Codex plugin installation failed: ${detail}`);
    this.name = 'CodexPluginInstallFailed';
  }
}

export interface CodexPluginLayout {
  /** Directory holding the marketplace template tree. */
  readonly templatesDir: string;
  /** Absolute Node runtime path used to launch the stateless bridges. */
  readonly nodePath: string;
  /** Absolute path to the built connector entry (dist/main.js). */
  readonly bridgeMainPath: string;
  /** Defaults to the catalog descriptor's expected plugin version. */
  readonly pluginVersion?: string;
}

const PLACEHOLDERS = {
  __SAPILUME_NODE__: (layout: CodexPluginLayout) => layout.nodePath,
  __SAPILUME_BRIDGE_MAIN__: (layout: CodexPluginLayout) => layout.bridgeMainPath,
  __SAPILUME_PLUGIN_VERSION__: (layout: CodexPluginLayout) => layout.pluginVersion ?? CODEX_COMPATIBILITY_POLICY.expectedPluginVersion,
} as const;

/**
 * The official CLI records the marketplace source in the extended-length
 * (\\?\-prefixed) form on Windows; only realpathSync.native round-trips it —
 * the JS realpath mangles it into a bare drive letter.
 */
function canonicalPath(path: string): string {
  return realpathSync.native(path);
}

const RENDERING_SUFFIX = '.rendering';
const PREVIOUS_SUFFIX = '.previous';
const TEMPLATE_OUTPUTS = [
  ['marketplace.json', '.agents/plugins/marketplace.json'],
  ['plugin.json', 'plugins/sapilume/.codex-plugin/plugin.json'],
  ['mcp.json', 'plugins/sapilume/.mcp.json'],
  ['hooks.json', 'plugins/sapilume/hooks/hooks.json'],
] as const;

function renderPlatformTemplate(sourceRelative: string, content: string, platformPolicy: CodexPlatformPolicy): string {
  if (sourceRelative !== 'hooks.json') return content;
  if (platformPolicy.pluginHookCommand('').commandWindows === undefined) return content;
  const document = JSON.parse(content) as { hooks?: Record<string, Array<{ hooks?: Array<Record<string, unknown>> }>> };
  if (typeof document.hooks !== 'object' || document.hooks === null) throw new CodexPluginInstallFailed('hooks template is malformed');
  for (const groups of Object.values(document.hooks)) {
    if (!Array.isArray(groups)) throw new CodexPluginInstallFailed('hooks template is malformed');
    for (const group of groups) {
      if (!Array.isArray(group.hooks)) throw new CodexPluginInstallFailed('hooks template is malformed');
      for (const hook of group.hooks) {
        if (hook['type'] !== 'command' || typeof hook['command'] !== 'string' || hook['commandWindows'] !== undefined) {
          throw new CodexPluginInstallFailed('hooks template is malformed');
        }
        Object.assign(hook, platformPolicy.pluginHookCommand(hook['command']));
      }
    }
  }
  return JSON.stringify(document);
}

/** Exact render-owned paths of the current atomic publication protocol. */
export function marketplaceRenderArtifactPaths(targetDir: string): string[] {
  return [targetDir, `${targetDir}${RENDERING_SUFFIX}`, `${targetDir}${PREVIOUS_SUFFIX}`];
}

/**
 * Installs, repairs and removes the Sapilume Codex plugin strictly through
 * the official Codex command surface (marketplace add + plugin add/remove).
 * It never edits Codex config files directly.
 */
export class CodexPluginInstaller {
  readonly agentType = CODEX_AGENT_TYPE;
  private readonly pluginVersion: string;

  constructor(
    private readonly layout: CodexPluginLayout,
    private readonly runner: CodexCliRunner,
    private readonly platformPolicy: CodexPlatformPolicy = createCodexPlatformPolicy(),
  ) {
    this.pluginVersion = layout.pluginVersion ?? CODEX_COMPATIBILITY_POLICY.expectedPluginVersion;
  }

  marketplaceDefinition(targetDir: string): Readonly<{ objectRef: string; files: readonly Readonly<{ path: string; content: string }>[] }> {
    const files = TEMPLATE_OUTPUTS.map(([sourceRelative, outputRelative]) => {
      let content = readFileSync(join(this.layout.templatesDir, sourceRelative), 'utf8');
      for (const [placeholder, resolveValue] of Object.entries(PLACEHOLDERS)) {
        // Templates embed placeholders inside JSON string literals; the value
        // must arrive JSON-escaped or a Windows path's backslashes corrupt the
        // document (identity on POSIX spellings).
        content = content.replaceAll(placeholder, JSON.stringify(resolveValue(this.layout)).slice(1, -1));
      }
      content = renderPlatformTemplate(sourceRelative, content, this.platformPolicy);
      return Object.freeze({ path: join(targetDir, outputRelative), content });
    });
    return Object.freeze({ objectRef: targetDir, files: Object.freeze(files) });
  }

  pluginDefinition(): Readonly<{ objectRef: string; version: string }> {
    return Object.freeze({ objectRef: CODEX_PLUGIN_ID, version: this.pluginVersion });
  }

  /** Renders the marketplace template tree with absolute bridge paths. */
  renderMarketplace(targetDir: string): void {
    const stagingDir = `${targetDir}${RENDERING_SUFFIX}`;
    const previousDir = `${targetDir}${PREVIOUS_SUFFIX}`;
    this.recoverInterruptedRender(targetDir, stagingDir, previousDir);
    try {
      mkdirSync(stagingDir, { recursive: false });
      for (const definition of this.marketplaceDefinition(stagingDir).files) {
        const output = definition.path;
        mkdirSync(join(output, '..'), { recursive: true });
        writeFileSync(output, definition.content, { flag: 'wx', mode: 0o600 });
      }
    } catch (error) {
      cleanupAndRethrow(error, 'marketplace render failed and its staging tree remained', [() => rmSync(stagingDir, { recursive: true, force: true })]);
    }

    let previousMoved = false;
    try {
      if (existsSync(targetDir)) {
        renameSync(targetDir, previousDir);
        previousMoved = true;
      }
      renameSync(stagingDir, targetDir);
    } catch (error) {
      cleanupAndRethrow(error, 'marketplace publication failed and rollback was incomplete', [
        () => rmSync(stagingDir, { recursive: true, force: true }),
        () => {
          if (previousMoved) {
            renameSync(previousDir, targetDir);
          }
        },
      ]);
    }
    if (previousMoved) {
      rmSync(previousDir, { recursive: true, force: true });
    }
  }

  private assertRenderedMarketplace(targetDir: string): void {
    const expected = new Map(this.marketplaceDefinition(targetDir).files.map(({ path, content }) => [path, content]));
    const observed: string[] = [];
    const walk = (directory: string): void => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        const metadata = lstatSync(path);
        if (metadata.isSymbolicLink()) throw new CodexPluginInstallFailed(`marketplace render contains a link: ${path}`);
        if (metadata.isDirectory()) walk(path);
        else if (metadata.isFile()) observed.push(path);
        else throw new CodexPluginInstallFailed(`marketplace render contains an unsupported object: ${path}`);
      }
    };
    walk(targetDir);
    if (observed.length !== expected.size) throw new CodexPluginInstallFailed('marketplace render file denominator differs');
    for (const path of observed) {
      const content = expected.get(path);
      if (content === undefined || readFileSync(path, 'utf8') !== content) {
        throw new CodexPluginInstallFailed(`marketplace render differs: ${relative(targetDir, path).split(sep).join('/')}`);
      }
    }
  }

  async applyMarketplace(codexHome: string, marketplaceDir: string): Promise<void> {
    mkdirSync(codexHome, { recursive: true });
    this.renderMarketplace(marketplaceDir);
    const before = await this.probe(codexHome);
    if (before.error !== null) throw new CodexPluginInstallFailed(before.error);
    if (before.marketplaceRegistered) {
      await this.runner.run(['plugin', 'marketplace', 'remove', CODEX_MARKETPLACE_NAME], codexHome);
    }
    await this.runner.run(['plugin', 'marketplace', 'add', marketplaceDir], codexHome);
  }

  async applyPlugin(codexHome: string): Promise<void> {
    const before = await this.probe(codexHome);
    if (before.error !== null) throw new CodexPluginInstallFailed(before.error);
    if (before.pluginRegistered) await this.runner.run(['plugin', 'remove', CODEX_PLUGIN_ID], codexHome);
    await this.runner.run(['plugin', 'add', CODEX_PLUGIN_ID], codexHome);
  }

  async queryMarketplace(codexHome: string, marketplaceDir: string): Promise<boolean> {
    const observed = await this.probe(codexHome);
    if (observed.error !== null) throw new CodexPluginInstallFailed(observed.error);
    if (!existsSync(marketplaceDir)) {
      if (observed.marketplaceRegistered) throw new CodexPluginInstallFailed('registered marketplace render is absent');
      return false;
    }
    this.assertRenderedMarketplace(marketplaceDir);
    if (!observed.marketplaceRegistered) return false;
    if (observed.marketplaceSource === null || canonicalPath(observed.marketplaceSource) !== canonicalPath(marketplaceDir)) {
      throw new CodexPluginInstallFailed('registered marketplace points to another root');
    }
    return true;
  }

  async queryPlugin(codexHome: string): Promise<boolean> {
    const observed = await this.probe(codexHome);
    if (observed.error !== null) throw new CodexPluginInstallFailed(observed.error);
    const configured =
      observed.pluginRegistered &&
      observed.pluginInstalled &&
      observed.pluginEnabled &&
      observed.installedVersion === this.pluginVersion &&
      observed.mcpServerConfigured &&
      observed.definitionDigest !== null;
    if (!configured && (observed.pluginRegistered || observed.cachePresent || observed.pluginInstalled)) {
      throw new CodexPluginInstallFailed('registered plugin differs from the expected Sapilume definition');
    }
    return configured;
  }

  async removePlugin(codexHome: string): Promise<void> {
    const before = await this.probe(codexHome);
    if (before.error !== null) throw new CodexPluginInstallFailed(before.error);
    if (before.pluginRegistered) await this.runner.run(['plugin', 'remove', CODEX_PLUGIN_ID], codexHome);
  }

  async removeRetiredPlugin(codexHome: string): Promise<void> {
    const before = await this.probe(codexHome);
    if (before.error !== null) throw new CodexPluginInstallFailed(before.error);
    if (before.pluginRegistered) await this.runner.run(['plugin', 'remove', CODEX_PLUGIN_ID], codexHome);
  }

  async removeMarketplace(codexHome: string, marketplaceDir: string): Promise<void> {
    const before = await this.probe(codexHome);
    if (before.error !== null) throw new CodexPluginInstallFailed(before.error);
    if (!existsSync(marketplaceDir)) {
      if (before.marketplaceRegistered) throw new CodexPluginInstallFailed('registered marketplace render is absent');
      return;
    }
    this.assertRenderedMarketplace(marketplaceDir);
    if (before.marketplaceRegistered) {
      if (before.marketplaceSource === null || canonicalPath(before.marketplaceSource) !== canonicalPath(marketplaceDir)) {
        throw new CodexPluginInstallFailed('refusing to remove a marketplace registered from another root');
      }
      await this.runner.run(['plugin', 'marketplace', 'remove', CODEX_MARKETPLACE_NAME], codexHome);
    }
    for (const artifact of marketplaceRenderArtifactPaths(marketplaceDir)) rmSync(artifact, { recursive: true, force: true });
  }

  async removeRetiredMarketplace(codexHome: string, marketplaceDir: string): Promise<void> {
    const before = await this.probe(codexHome);
    if (before.error !== null) throw new CodexPluginInstallFailed(before.error);
    if (before.marketplaceRegistered) {
      if (before.marketplaceSource !== marketplaceDir) {
        throw new CodexPluginInstallFailed('refusing to remove a retired marketplace registered from another root');
      }
      await this.runner.run(['plugin', 'marketplace', 'remove', CODEX_MARKETPLACE_NAME], codexHome);
    }
  }

  private probe(codexHome: string): Promise<CodexPluginStatus> {
    return new FileCodexPluginProbe(
      codexHome,
      {
        nodePath: this.layout.nodePath,
        bridgeMainPath: this.layout.bridgeMainPath,
      },
      this.platformPolicy,
    ).probeCodexPlugin();
  }

  private recoverInterruptedRender(targetDir: string, stagingDir: string, previousDir: string): void {
    // Crash between target -> previous and staging -> target: restore the
    // last published tree first, then discard the incomplete staging tree.
    if (!existsSync(targetDir) && existsSync(previousDir)) {
      renameSync(previousDir, targetDir);
    }
    rmSync(stagingDir, { recursive: true, force: true });
    // Crash after staging -> target but before cleanup: the new target is the
    // published tree, so only the retired predecessor remains.
    if (existsSync(targetDir)) {
      rmSync(previousDir, { recursive: true, force: true });
    }
  }

  /**
   * Installs or repairs the plugin. Existing registrations are removed first
   * through the official CLI, including a same-name marketplace that points
   * somewhere else; the exact freshly rendered marketplace is then added.
   */
  async install(codexHome: string, marketplaceDir: string): Promise<CodexPluginStatus> {
    mkdirSync(codexHome, { recursive: true });
    this.renderMarketplace(marketplaceDir);
    const before = await this.probe(codexHome);
    if (before.error !== null) throw new CodexPluginInstallFailed(before.error);
    if (before.pluginRegistered) await this.runner.run(['plugin', 'remove', CODEX_PLUGIN_ID], codexHome);
    if (before.marketplaceRegistered) {
      await this.runner.run(['plugin', 'marketplace', 'remove', CODEX_MARKETPLACE_NAME], codexHome);
    }
    await this.runner.run(['plugin', 'marketplace', 'add', marketplaceDir], codexHome);
    await this.runner.run(['plugin', 'add', CODEX_PLUGIN_ID], codexHome);
    const after = await this.probe(codexHome);
    this.assertInstalled(after, marketplaceDir);
    return after;
  }

  async uninstall(codexHome: string): Promise<void> {
    const probe = new FileCodexPluginProbe(
      codexHome,
      {
        nodePath: this.layout.nodePath,
        bridgeMainPath: this.layout.bridgeMainPath,
      },
      this.platformPolicy,
    );
    const before = await probe.probeCodexPlugin();
    if (before.error !== null) {
      throw new CodexPluginInstallFailed(`cannot prove the pre-uninstall plugin state: ${before.error}`);
    }
    if (before.pluginRegistered) {
      await this.runner.run(['plugin', 'remove', CODEX_PLUGIN_ID], codexHome);
    }
    if (before.marketplaceRegistered) {
      await this.runner.run(['plugin', 'marketplace', 'remove', CODEX_MARKETPLACE_NAME], codexHome);
    }
    const after = await probe.probeCodexPlugin();
    if (after.error !== null) {
      throw new CodexPluginInstallFailed(`cannot verify plugin removal: ${after.error}`);
    }
    if (after.pluginRegistered || after.cachePresent || after.pluginInstalled || after.marketplaceRegistered) {
      throw new CodexPluginInstallFailed('plugin registration, cache or marketplace still present after uninstall');
    }
  }

  private assertInstalled(status: CodexPluginStatus, marketplaceDir: string): void {
    if (status.error !== null) {
      throw new CodexPluginInstallFailed(status.error);
    }
    if (!status.marketplaceRegistered) {
      throw new CodexPluginInstallFailed('marketplace is not registered after install');
    }
    if (status.marketplaceSource === null) {
      throw new CodexPluginInstallFailed('marketplace source is missing after install');
    }
    let observedMarketplace: string;
    let expectedMarketplace: string;
    try {
      observedMarketplace = canonicalPath(status.marketplaceSource);
      expectedMarketplace = canonicalPath(marketplaceDir);
    } catch (error) {
      throw new CodexPluginInstallFailed(`cannot resolve the registered marketplace source: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (observedMarketplace !== expectedMarketplace) {
      throw new CodexPluginInstallFailed(`marketplace source mismatch: expected ${expectedMarketplace}, got ${observedMarketplace}`);
    }
    if (!status.pluginInstalled) {
      throw new CodexPluginInstallFailed('plugin is not installed after install');
    }
    if (!status.pluginEnabled) {
      throw new CodexPluginInstallFailed('plugin is installed but disabled');
    }
    if (status.installedVersion !== this.pluginVersion) {
      throw new CodexPluginInstallFailed(`expected version ${this.pluginVersion}, got ${status.installedVersion ?? 'none'}`);
    }
    if (!status.mcpServerConfigured) {
      throw new CodexPluginInstallFailed('MCP server is not configured after install');
    }
    if (status.definitionDigest === null) {
      throw new CodexPluginInstallFailed('plugin manifest, Hook or MCP definition is invalid');
    }
  }
}
