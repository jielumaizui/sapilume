import { execFile } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import type { CodexPluginStatus } from './local-agent-gateway.js';
import { MacosCodexPluginProbe } from '../../platform/macos-codex-plugin-probe.js';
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
    // Render into a clean tree so removed template files never linger.
    rmSync(targetDir, { recursive: true, force: true });
    cpSync(this.layout.templatesDir, targetDir, { recursive: true });
    this.substituteInTree(targetDir);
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
   * Installs or repairs the plugin: renders the marketplace, registers it if
   * needed, then always reinstalls the plugin (remove + add) so a damaged or
   * outdated cache copy is replaced with a fresh one.
   */
  async install(codexHome: string, marketplaceDir: string): Promise<CodexPluginStatus> {
    // The Codex CLI requires CODEX_HOME to exist; installing into a fresh
    // (e.g. isolated) home creates it first.
    mkdirSync(codexHome, { recursive: true });
    this.renderMarketplace(marketplaceDir);
    const probe = new MacosCodexPluginProbe(codexHome);
    const before = await probe.probeCodexPlugin();
    if (before.error !== null) {
      throw new CodexPluginInstallFailed(before.error);
    }
    if (!before.marketplaceRegistered) {
      await this.runner.run(['plugin', 'marketplace', 'add', marketplaceDir], codexHome);
    }
    if (before.pluginInstalled || before.marketplaceRegistered) {
      // Remove first so repair always replaces the cached copy.
      await this.runner.run(['plugin', 'remove', CODEX_PLUGIN_ID], codexHome).catch(() => undefined);
    }
    await this.runner.run(['plugin', 'add', CODEX_PLUGIN_ID], codexHome);
    const after = await probe.probeCodexPlugin();
    this.assertInstalled(after);
    return after;
  }

  async uninstall(codexHome: string): Promise<void> {
    const probe = new MacosCodexPluginProbe(codexHome);
    const before = await probe.probeCodexPlugin();
    if (before.pluginInstalled || before.marketplaceRegistered) {
      await this.runner.run(['plugin', 'remove', CODEX_PLUGIN_ID], codexHome).catch(() => undefined);
    }
    if (before.marketplaceRegistered) {
      await this.runner.run(['plugin', 'marketplace', 'remove', CODEX_MARKETPLACE_NAME], codexHome);
    }
    const after = await probe.probeCodexPlugin();
    if (after.pluginInstalled || after.marketplaceRegistered) {
      throw new CodexPluginInstallFailed('plugin or marketplace still present after uninstall');
    }
  }

  private assertInstalled(status: CodexPluginStatus): void {
    if (status.error !== null) {
      throw new CodexPluginInstallFailed(status.error);
    }
    if (!status.marketplaceRegistered) {
      throw new CodexPluginInstallFailed('marketplace is not registered after install');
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
  }
}
