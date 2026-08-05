import { execFile } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { CodexPluginStatus } from './local-agent-gateway.js';
import { MacosCodexPluginProbe } from '../../platform/macos-codex-plugin-probe.js';
import { cleanupAndRethrow } from '../../support/resource-cleanup.js';
import { CODEX_AGENT_DESCRIPTOR } from './catalog.js';
import {
  CODEX_MARKETPLACE_NAME,
  CODEX_PLUGIN_ID,
} from './codex-plugin-identity.js';

/** Runs the Codex CLI against a specific CODEX_HOME; mutations only. */
export interface CodexCliRunner {
  run(args: string[], codexHome: string): Promise<string>;
}

export class CodexCliFailed extends Error {
  readonly code = 'CODEX_CLI_FAILED';

  constructor(args: readonly string[], detail: string) {
    super(`codex ${args.join(' ')} failed: ${detail}`);
    this.name = 'CodexCliFailed';
  }
}

export class ProcessCodexCliRunner implements CodexCliRunner {
  constructor(private readonly timeoutMs: number) {}

  run(args: string[], codexHome: string): Promise<string> {
    return new Promise((resolveRun, rejectRun) => {
      execFile(
        'codex',
        args,
        { env: { ...process.env, CODEX_HOME: codexHome }, timeout: this.timeoutMs },
        (error, stdout, stderr) => {
          if (error) {
            rejectRun(new CodexCliFailed(args, stderr.trim() || error.message));
            return;
          }
          resolveRun(stdout);
        },
      );
    });
  }
}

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
  __SAPILUME_PLUGIN_VERSION__: (layout: CodexPluginLayout) => layout.pluginVersion ?? CODEX_AGENT_DESCRIPTOR.expectedPluginVersion,
} as const;

const RENDERING_SUFFIX = '.rendering';
const PREVIOUS_SUFFIX = '.previous';

/** Exact render-owned paths, including legacy UUID residues from older builds. */
export function marketplaceRenderArtifactPaths(targetDir: string): string[] {
  const parent = dirname(targetDir);
  const targetName = basename(targetDir);
  const paths = [targetDir, `${targetDir}${RENDERING_SUFFIX}`, `${targetDir}${PREVIOUS_SUFFIX}`];
  try {
    for (const entry of readdirSync(parent)) {
      if (
        entry.startsWith(`${targetName}.render-`) ||
        entry.startsWith(`${targetName}.previous-`)
      ) {
        paths.push(join(parent, entry));
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
  return [...new Set(paths)];
}

/**
 * Installs, repairs and removes the Sapilume Codex plugin strictly through
 * the official Codex command surface (marketplace add + plugin add/remove).
 * It never edits Codex config files directly.
 */
export class CodexPluginInstaller {
  private readonly pluginVersion: string;

  constructor(
    private readonly layout: CodexPluginLayout,
    private readonly runner: CodexCliRunner,
  ) {
    this.pluginVersion = layout.pluginVersion ?? CODEX_AGENT_DESCRIPTOR.expectedPluginVersion;
  }

  /** Renders the marketplace template tree with absolute bridge paths. */
  renderMarketplace(targetDir: string): void {
    const stagingDir = `${targetDir}${RENDERING_SUFFIX}`;
    const previousDir = `${targetDir}${PREVIOUS_SUFFIX}`;
    this.recoverInterruptedRender(targetDir, stagingDir, previousDir);
    try {
      cpSync(this.layout.templatesDir, stagingDir, { recursive: true });
      this.substituteInTree(stagingDir);
    } catch (error) {
      cleanupAndRethrow(error, 'marketplace render failed and its staging tree remained', [
        () => rmSync(stagingDir, { recursive: true, force: true }),
      ]);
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

  private recoverInterruptedRender(
    targetDir: string,
    stagingDir: string,
    previousDir: string,
  ): void {
    const artifacts = marketplaceRenderArtifactPaths(targetDir);
    const legacyPrevious = artifacts.filter((artifact) =>
      artifact.startsWith(`${targetDir}.previous-`),
    );
    // An old build may have crashed after moving the only published target
    // into its UUID predecessor. Recover the newest predecessor before sweep.
    if (!existsSync(targetDir) && !existsSync(previousDir) && legacyPrevious.length > 0) {
      const recoverable = [...legacyPrevious].sort(
        (left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs,
      )[0] as string;
      renameSync(recoverable, targetDir);
    }
    // Older builds used UUID suffixes. Once any last published tree is back,
    // the remaining UUID artifacts are non-authoritative and bounded away.
    for (const artifact of artifacts) {
      if (artifact !== targetDir && artifact !== stagingDir && artifact !== previousDir) {
        rmSync(artifact, { recursive: true, force: true });
      }
    }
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

  private substituteInTree(directory: string): void {
    for (const entry of readdirSync(directory)) {
      const path = join(directory, entry);
      if (statSync(path).isDirectory()) {
        this.substituteInTree(path);
        continue;
      }
      if (!entry.endsWith('.json')) {
        continue;
      }
      let content = readFileSync(path, 'utf8');
      for (const [placeholder, resolveValue] of Object.entries(PLACEHOLDERS)) {
        content = content.replaceAll(placeholder, resolveValue(this.layout));
      }
      writeFileSync(path, content);
    }
  }

  /**
   * Installs or repairs the plugin. Existing registrations are removed first
   * through the official CLI, including a same-name marketplace that points
   * somewhere else; the exact freshly rendered marketplace is then added.
   */
  async install(codexHome: string, marketplaceDir: string): Promise<CodexPluginStatus> {
    // The Codex CLI requires CODEX_HOME to exist; installing into a fresh
    // (e.g. isolated) home creates it first.
    mkdirSync(codexHome, { recursive: true });
    this.renderMarketplace(marketplaceDir);
    const probe = new MacosCodexPluginProbe(codexHome, {
      nodePath: this.layout.nodePath,
      bridgeMainPath: this.layout.bridgeMainPath,
    });
    const before = await probe.probeCodexPlugin();
    if (before.error !== null) {
      throw new CodexPluginInstallFailed(before.error);
    }
    if (before.pluginRegistered) {
      // Remove first so repair always replaces the cached copy.
      await this.runner.run(['plugin', 'remove', CODEX_PLUGIN_ID], codexHome);
    }
    if (before.marketplaceRegistered) {
      await this.runner.run(
        ['plugin', 'marketplace', 'remove', CODEX_MARKETPLACE_NAME],
        codexHome,
      );
    }
    await this.runner.run(['plugin', 'marketplace', 'add', marketplaceDir], codexHome);
    await this.runner.run(['plugin', 'add', CODEX_PLUGIN_ID], codexHome);
    const after = await probe.probeCodexPlugin();
    this.assertInstalled(after, marketplaceDir);
    return after;
  }

  async uninstall(codexHome: string): Promise<void> {
    const probe = new MacosCodexPluginProbe(codexHome, {
      nodePath: this.layout.nodePath,
      bridgeMainPath: this.layout.bridgeMainPath,
    });
    const before = await probe.probeCodexPlugin();
    if (before.error !== null) {
      throw new CodexPluginInstallFailed(
        `cannot prove the pre-uninstall plugin state: ${before.error}`,
      );
    }
    if (before.pluginRegistered) {
      await this.runner.run(['plugin', 'remove', CODEX_PLUGIN_ID], codexHome);
    }
    if (before.marketplaceRegistered) {
      await this.runner.run(['plugin', 'marketplace', 'remove', CODEX_MARKETPLACE_NAME], codexHome);
    }
    const after = await probe.probeCodexPlugin();
    if (after.error !== null) {
      throw new CodexPluginInstallFailed(
        `cannot verify plugin removal: ${after.error}`,
      );
    }
    if (
      after.pluginRegistered ||
      after.cachePresent ||
      after.pluginInstalled ||
      after.marketplaceRegistered
    ) {
      throw new CodexPluginInstallFailed(
        'plugin registration, cache or marketplace still present after uninstall',
      );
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
      observedMarketplace = realpathSync(status.marketplaceSource);
      expectedMarketplace = realpathSync(marketplaceDir);
    } catch (error) {
      throw new CodexPluginInstallFailed(
        `cannot resolve the registered marketplace source: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    if (observedMarketplace !== expectedMarketplace) {
      throw new CodexPluginInstallFailed(
        `marketplace source mismatch: expected ${expectedMarketplace}, got ${observedMarketplace}`,
      );
    }
    if (!status.pluginInstalled) {
      throw new CodexPluginInstallFailed('plugin is not installed after install');
    }
    if (!status.pluginEnabled) {
      throw new CodexPluginInstallFailed('plugin is installed but disabled');
    }
    if (status.installedVersion !== this.pluginVersion) {
      throw new CodexPluginInstallFailed(
        `expected version ${this.pluginVersion}, got ${status.installedVersion ?? 'none'}`,
      );
    }
    if (!status.mcpServerConfigured) {
      throw new CodexPluginInstallFailed('MCP server is not configured after install');
    }
    if (status.definitionDigest === null) {
      throw new CodexPluginInstallFailed('plugin manifest, Hook or MCP definition is invalid');
    }
  }
}
