import { join } from 'node:path';
import {
  createUtf8RegularFileIfMissingOrExact,
  ensureNonSymlinkDirectory,
  readUtf8RegularFileNoFollow,
  removeUtf8RegularFileIfExact,
} from '@sapilume/agent-connector-bridge/safe-files';
import { HERMES_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/hermes-connector-extension-contract';
import {
  hermesPluginEntrySource,
  hermesPluginManifestSource,
  isHermesPluginExpectationAbsolute,
  type HermesPluginExpectation,
  HERMES_PLUGIN_ENTRY_FILENAME,
  HERMES_PLUGIN_MANIFEST_FILENAME,
} from './hermes-plugin-definition.js';
import { ProcessHermesCliRunner, type HermesCliRunner } from './hermes-cli.js';
import { HERMES_SAPILUME_PLUGIN_NAME } from './hermes-paths.js';

export class HermesPluginInstallFailed extends Error {
  readonly code = 'HERMES_PLUGIN_INSTALL_FAILED';

  constructor(detail: string) {
    super(`Sapilume Hermes plugin installation failed: ${detail}`);
  }
}

function optionalRegularFile(path: string, maxBytes: number): string | null {
  try {
    return readUtf8RegularFileNoFollow(path, maxBytes).content;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Owns exactly one documented Hermes native-plugin directory and its enablement. */
export class HermesPluginInstaller {
  constructor(
    private readonly hermesHome: string,
    private readonly expectation: HermesPluginExpectation,
    private readonly options: {
      readonly executable?: string | undefined;
      readonly runner?: HermesCliRunner | undefined;
      readonly timeoutMs?: number | undefined;
    } = {},
  ) {}

  pluginDir(): string {
    return join(this.hermesHome, 'plugins', HERMES_SAPILUME_PLUGIN_NAME);
  }

  manifestPath(): string {
    return join(this.pluginDir(), HERMES_PLUGIN_MANIFEST_FILENAME);
  }

  entryPath(): string {
    return join(this.pluginDir(), HERMES_PLUGIN_ENTRY_FILENAME);
  }

  installationIdPath(): string {
    return join(this.pluginDir(), HERMES_INSTALLATION_ID_FILENAME);
  }

  async installOrRepair(): Promise<string> {
    try {
      if (!isHermesPluginExpectationAbsolute(this.expectation)) {
        throw new HermesPluginInstallFailed('plugin expectation requires absolute runtime paths');
      }
      if (this.expectation.installationIdPath !== this.installationIdPath()) {
        throw new HermesPluginInstallFailed('plugin expectation must use this plugin directory identity path');
      }
      const expected = this.expectedFiles();
      ensureNonSymlinkDirectory(this.hermesHome);
      ensureNonSymlinkDirectory(join(this.hermesHome, 'plugins'));
      ensureNonSymlinkDirectory(this.pluginDir());
      for (const [path, source] of Object.entries(expected)) {
        const current = optionalRegularFile(path, 256 * 1024);
        if (current !== null && current !== source) {
          throw new HermesPluginInstallFailed(`refusing to overwrite non-Sapilume plugin file: ${path}`);
        }
      }
      for (const [path, source] of Object.entries(expected)) {
        createUtf8RegularFileIfMissingOrExact(path, source);
      }
      const result = await this.run(['plugins', 'enable', HERMES_SAPILUME_PLUGIN_NAME, '--no-allow-tool-override']);
      if (result.error !== null || result.output === null) {
        throw new HermesPluginInstallFailed(result.error ?? 'Hermes CLI was not found');
      }
      return this.expectation.installationId;
    } catch (error) {
      if (error instanceof HermesPluginInstallFailed) throw error;
      throw new HermesPluginInstallFailed(error instanceof Error ? error.message : String(error));
    }
  }

  async uninstall(): Promise<void> {
    try {
      const expected = this.expectedFiles();
      const current = Object.fromEntries(
        Object.keys(expected).map((path) => [path, optionalRegularFile(path, 256 * 1024)]),
      ) as Record<string, string | null>;
      if (Object.values(current).every((value) => value === null)) return;
      for (const [path, source] of Object.entries(expected)) {
        if (current[path] !== source) {
          throw new HermesPluginInstallFailed(`plugin file is not Sapilume-owned: ${path}`);
        }
      }
      const result = await this.run(['plugins', 'disable', HERMES_SAPILUME_PLUGIN_NAME]);
      if (result.error !== null || result.output === null) {
        throw new HermesPluginInstallFailed(result.error ?? 'Hermes CLI was not found');
      }
      for (const [path, source] of Object.entries(expected)) {
        removeUtf8RegularFileIfExact(path, source);
      }
      const residue = this.residue();
      if (residue.length > 0) throw new HermesPluginInstallFailed(`uninstall left Sapilume-owned residue: ${residue.join(', ')}`);
    } catch (error) {
      if (error instanceof HermesPluginInstallFailed) throw error;
      throw new HermesPluginInstallFailed(error instanceof Error ? error.message : String(error));
    }
  }

  residue(): readonly string[] {
    const expected = this.expectedFiles();
    const present = Object.entries(expected).flatMap(([path, source]) => {
      const current = optionalRegularFile(path, 256 * 1024);
      if (current === null) return [];
      if (current !== source) throw new HermesPluginInstallFailed(`plugin file is not Sapilume-owned: ${path}`);
      return [path];
    });
    if (present.length !== 0 && present.length !== Object.keys(expected).length) {
      throw new HermesPluginInstallFailed('plugin files are incomplete');
    }
    return present.map((path) => path.slice(this.pluginDir().length + 1));
  }

  private expectedFiles(): Readonly<Record<string, string>> {
    return {
      [this.manifestPath()]: hermesPluginManifestSource(),
      [this.entryPath()]: hermesPluginEntrySource(this.expectation),
      [this.installationIdPath()]: `${this.expectation.installationId}\n`,
    };
  }

  private run(args: readonly string[]) {
    return (this.options.runner ?? new ProcessHermesCliRunner()).run({
      executable: this.options.executable ?? 'hermes',
      args,
      hermesHome: this.hermesHome,
      timeoutMs: this.options.timeoutMs ?? 10_000,
    });
  }
}
