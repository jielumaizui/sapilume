import { join } from 'node:path';
import {
  createUtf8RegularFileIfMissingOrExact,
  ensureNonSymlinkDirectory,
  readUtf8RegularFileNoFollow,
  removeUtf8RegularFileIfExact,
} from '@sapilume/agent-connector-bridge/safe-files';
import { HERMES_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/hermes-connector-extension-contract';
import { type HermesCliRunner, ProcessHermesCliRunner } from './hermes-cli.js';
import { HERMES_SAPILUME_PLUGIN_NAME } from './hermes-paths.js';
import {
  HERMES_PLUGIN_ENTRY_FILENAME,
  HERMES_PLUGIN_MANIFEST_FILENAME,
  type HermesPluginExpectation,
  hermesPluginEntrySource,
  hermesPluginManifestSource,
  isHermesPluginExpectationAbsolute,
} from './hermes-plugin-definition.js';
import { enabledPluginNames } from './hermes-plugin-probe.js';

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

  pluginDefinition(): Readonly<{ objectRef: string; files: readonly Readonly<{ path: string; content: string }>[] }> {
    return Object.freeze({
      objectRef: this.pluginDir(),
      files: Object.freeze([
        Object.freeze({ path: this.manifestPath(), content: hermesPluginManifestSource() }),
        Object.freeze({ path: this.entryPath(), content: hermesPluginEntrySource(this.expectation) }),
      ]),
    });
  }

  installationIdentityDefinition(): Readonly<{ path: string; content: string }> {
    return Object.freeze({ path: this.installationIdPath(), content: `${this.expectation.installationId}\n` });
  }

  async applyPluginDefinition(): Promise<void> {
    this.applyPluginFiles();
    await this.enablePlugin();
  }

  private applyPluginFiles(): void {
    if (!isHermesPluginExpectationAbsolute(this.expectation)) {
      throw new HermesPluginInstallFailed('plugin expectation requires absolute runtime paths');
    }
    ensureNonSymlinkDirectory(this.hermesHome);
    ensureNonSymlinkDirectory(join(this.hermesHome, 'plugins'));
    ensureNonSymlinkDirectory(this.pluginDir());
    for (const { path, content } of this.pluginDefinition().files) {
      const current = optionalRegularFile(path, 256 * 1024);
      if (current !== null && current !== content) {
        throw new HermesPluginInstallFailed(`refusing to overwrite non-Sapilume plugin file: ${path}`);
      }
      createUtf8RegularFileIfMissingOrExact(path, content);
    }
  }

  private async enablePlugin(): Promise<void> {
    const result = await this.run(['plugins', 'enable', HERMES_SAPILUME_PLUGIN_NAME, '--no-allow-tool-override']);
    if (result.error !== null || result.output === null) {
      throw new HermesPluginInstallFailed(result.error ?? 'Hermes CLI was not found');
    }
  }

  applyInstallationIdentity(): void {
    ensureNonSymlinkDirectory(this.pluginDir());
    const definition = this.installationIdentityDefinition();
    const current = optionalRegularFile(definition.path, 4 * 1024);
    if (current !== null && current !== definition.content) {
      throw new HermesPluginInstallFailed(`installation identity is not owned by this installation: ${definition.path}`);
    }
    createUtf8RegularFileIfMissingOrExact(definition.path, definition.content);
  }

  async queryPluginDefinition(): Promise<boolean> {
    if (!this.queryPluginFiles()) return false;
    return this.pluginEnabled();
  }

  private queryPluginFiles(): boolean {
    let present = false;
    for (const { path, content } of this.pluginDefinition().files) {
      const current = optionalRegularFile(path, 256 * 1024);
      if (current !== null) present = true;
      if (current !== null && current !== content) throw new HermesPluginInstallFailed(`plugin file is not Sapilume-owned: ${path}`);
    }
    if (!present) return false;
    if (this.pluginDefinition().files.some(({ path }) => optionalRegularFile(path, 256 * 1024) === null))
      throw new HermesPluginInstallFailed('plugin files are incomplete');
    return true;
  }

  private async pluginEnabled(): Promise<boolean> {
    const result = await this.run(['plugins', 'list', '--enabled', '--user', '--json']);
    if (result.error !== null) throw new HermesPluginInstallFailed(result.error);
    return result.output !== null && enabledPluginNames(result.output).includes(HERMES_SAPILUME_PLUGIN_NAME);
  }

  queryInstallationIdentity(): boolean {
    const definition = this.installationIdentityDefinition();
    const current = optionalRegularFile(definition.path, 4 * 1024);
    if (current !== null && current !== definition.content) throw new HermesPluginInstallFailed(`installation identity differs: ${definition.path}`);
    return current !== null;
  }

  async removePluginDefinition(): Promise<void> {
    const definition = this.pluginDefinition();
    const present = definition.files.map(({ path }) => optionalRegularFile(path, 256 * 1024));
    if (present.every((content) => content === null)) return;
    for (let index = 0; index < definition.files.length; index += 1) {
      if (present[index] !== definition.files[index]!.content) {
        throw new HermesPluginInstallFailed(`plugin file is not Sapilume-owned: ${definition.files[index]!.path}`);
      }
    }
    await this.disablePlugin();
    for (const { path, content } of definition.files) removeUtf8RegularFileIfExact(path, content);
  }

  private removeCreatedPluginFiles(): void {
    for (const { path, content } of this.pluginDefinition().files) {
      if (optionalRegularFile(path, 256 * 1024) !== null) removeUtf8RegularFileIfExact(path, content);
    }
  }

  private async disablePlugin(): Promise<void> {
    const result = await this.run(['plugins', 'disable', HERMES_SAPILUME_PLUGIN_NAME]);
    if (result.error !== null || result.output === null) {
      throw new HermesPluginInstallFailed(result.error ?? 'Hermes CLI was not found');
    }
  }

  removeInstallationIdentity(): void {
    const definition = this.installationIdentityDefinition();
    const current = optionalRegularFile(definition.path, 4 * 1024);
    if (current !== null) removeUtf8RegularFileIfExact(definition.path, definition.content);
  }

  async installOrRepair(): Promise<string> {
    let removeCreatedFiles = false;
    let disableCreatedEnablement = false;
    let removeCreatedIdentity = false;
    try {
      if (!isHermesPluginExpectationAbsolute(this.expectation)) {
        throw new HermesPluginInstallFailed('plugin expectation requires absolute runtime paths');
      }
      if (this.expectation.installationIdPath !== this.installationIdPath()) {
        throw new HermesPluginInstallFailed('plugin expectation must use this plugin directory identity path');
      }
      const identityPresent = this.queryInstallationIdentity();
      const filesPresent = this.queryPluginFiles();
      const enabled = await this.pluginEnabled();
      removeCreatedFiles = !filesPresent;
      disableCreatedEnablement = !enabled;
      this.applyPluginFiles();
      if (!enabled) await this.enablePlugin();
      removeCreatedIdentity = !identityPresent;
      this.applyInstallationIdentity();
      return this.expectation.installationId;
    } catch (error) {
      const rollbackFailures: unknown[] = [];
      if (removeCreatedIdentity) {
        try {
          this.removeInstallationIdentity();
        } catch (rollbackError) {
          rollbackFailures.push(rollbackError);
        }
      }
      if (disableCreatedEnablement) {
        try {
          await this.disablePlugin();
        } catch (rollbackError) {
          rollbackFailures.push(rollbackError);
        }
      }
      if (removeCreatedFiles) {
        try {
          this.removeCreatedPluginFiles();
        } catch (rollbackError) {
          rollbackFailures.push(rollbackError);
        }
      }
      if (rollbackFailures.length > 0) {
        throw new HermesPluginInstallFailed(
          new AggregateError([error, ...rollbackFailures], 'installation failed and created objects could not be rolled back').message,
        );
      }
      if (error instanceof HermesPluginInstallFailed) throw error;
      throw new HermesPluginInstallFailed(error instanceof Error ? error.message : String(error));
    }
  }

  async uninstall(): Promise<void> {
    try {
      this.removeInstallationIdentity();
      await this.removePluginDefinition();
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
