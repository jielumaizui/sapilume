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
import { runAllCleanups } from '../../support/resource-cleanup.js';

export class HermesPluginInstallFailed extends Error {
  readonly code = 'HERMES_PLUGIN_INSTALL_FAILED';

  constructor(detail: string | Error) {
    super(
      `Sapilume Hermes plugin installation failed: ${detail instanceof Error ? detail.message : detail}`,
      detail instanceof Error ? { cause: detail } : undefined,
    );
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
    const { files } = this.pluginDefinition();
    for (const { path, content } of files) {
      const current = optionalRegularFile(path, 256 * 1024);
      if (current !== null && current !== content) {
        throw new HermesPluginInstallFailed(`refusing to overwrite non-Sapilume plugin file: ${path}`);
      }
    }
    ensureNonSymlinkDirectory(this.hermesHome);
    ensureNonSymlinkDirectory(join(this.hermesHome, 'plugins'));
    ensureNonSymlinkDirectory(this.pluginDir());
    for (const { path, content } of files) {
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

  async queryPluginCleanupState(): Promise<'ABSENT' | 'EXACT' | 'PARTIAL_CONFLICT'> {
    const files = this.observePluginFiles();
    const present = files.filter((file) => file.present).length;
    const enabled = await this.pluginEnabled(true);
    if (present === 0 && !enabled) return 'ABSENT';
    return present === files.length && enabled ? 'EXACT' : 'PARTIAL_CONFLICT';
  }

  async capturePluginState(): Promise<string> {
    const mask = this.observePluginFiles().reduce((value, file, index) => value | (file.present ? 1 << index : 0), 0);
    return `HERMES_PLUGIN_STATE_V1:${mask}:${(await this.pluginEnabled(true)) ? 1 : 0}`;
  }

  async restorePluginState(beforeState: string): Promise<void> {
    const match = /^HERMES_PLUGIN_STATE_V1:([0-3]):([01])$/u.exec(beforeState);
    if (match === null) throw new HermesPluginInstallFailed('invalid native plugin prestate');
    const mask = Number(match[1]);
    const enabled = match[2] === '1';
    const files = this.observePluginFiles();
    const currentEnabled = await this.pluginEnabled(true);
    if (!enabled && currentEnabled) await this.disablePlugin();
    if (mask !== 0) {
      ensureNonSymlinkDirectory(this.hermesHome);
      ensureNonSymlinkDirectory(join(this.hermesHome, 'plugins'));
      ensureNonSymlinkDirectory(this.pluginDir());
      for (const [index, file] of files.entries()) {
        if ((mask & (1 << index)) !== 0) createUtf8RegularFileIfMissingOrExact(file.path, file.content);
      }
    }
    this.removeCreatedPluginFiles(files.filter((_file, index) => (mask & (1 << index)) === 0));
    if (enabled && !currentEnabled) await this.enablePlugin();
    if ((await this.capturePluginState()) !== beforeState) throw new HermesPluginInstallFailed('native plugin prestate was not restored');
  }

  private queryPluginFiles(): boolean {
    const files = this.observePluginFiles();
    if (files.every((file) => !file.present)) return false;
    if (files.some((file) => !file.present)) throw new HermesPluginInstallFailed('plugin files are incomplete');
    return true;
  }

  private observePluginFiles(): readonly Readonly<{ path: string; content: string; present: boolean }>[] {
    return this.pluginDefinition().files.map((file) => {
      const current = optionalRegularFile(file.path, 256 * 1024);
      if (current !== null && current !== file.content) throw new HermesPluginInstallFailed(`plugin file is not Sapilume-owned: ${file.path}`);
      return { ...file, present: current !== null };
    });
  }

  private async pluginEnabled(requireObservation = false): Promise<boolean> {
    const result = await this.run(['plugins', 'list', '--enabled', '--user', '--json']);
    if (result.error !== null) throw new HermesPluginInstallFailed(result.error);
    if (requireObservation && result.output === null) throw new HermesPluginInstallFailed('Hermes enablement could not be observed');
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
    if (present.every((content) => content === null)) {
      if (process.platform === 'win32' && (await this.pluginEnabled(true))) await this.disablePlugin();
      return;
    }
    for (let index = 0; index < definition.files.length; index += 1) {
      if (process.platform === 'win32' && present[index] === null) continue;
      if (present[index] !== definition.files[index]!.content) {
        throw new HermesPluginInstallFailed(`plugin file is not Sapilume-owned: ${definition.files[index]!.path}`);
      }
    }
    await this.disablePlugin();
    for (const [index, { path, content }] of definition.files.entries()) {
      if (process.platform === 'win32' && present[index] === null) continue;
      removeUtf8RegularFileIfExact(path, content);
    }
  }

  private removeCreatedPluginFiles(files: readonly Readonly<{ path: string; content: string }>[]): void {
    const cleanups = files.map(({ path, content }) => () => {
      if (optionalRegularFile(path, 256 * 1024) !== null) removeUtf8RegularFileIfExact(path, content);
    });
    if (process.platform === 'win32') runAllCleanups('created Hermes plugin files could not be removed', cleanups);
    else for (const cleanup of cleanups) cleanup();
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
    let createdFiles: readonly Readonly<{ path: string; content: string }>[] = [];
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
      const files = this.observePluginFiles();
      if (process.platform !== 'win32' && files.some((file) => file.present) && files.some((file) => !file.present)) {
        throw new HermesPluginInstallFailed('plugin files are incomplete');
      }
      const enabled = await this.pluginEnabled(process.platform === 'win32');
      createdFiles = files.filter((file) => !file.present);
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
      if (createdFiles.length > 0) {
        try {
          this.removeCreatedPluginFiles(createdFiles);
        } catch (rollbackError) {
          rollbackFailures.push(rollbackError);
        }
      }
      if (rollbackFailures.length > 0) {
        const failure = new AggregateError([error, ...rollbackFailures], 'installation failed and created objects could not be rolled back');
        throw new HermesPluginInstallFailed(process.platform === 'win32' ? failure : failure.message);
      }
      if (error instanceof HermesPluginInstallFailed) throw error;
      throw new HermesPluginInstallFailed(error instanceof Error ? error.message : String(error));
    }
  }

  async uninstall(): Promise<void> {
    try {
      if (process.platform === 'win32') {
        this.queryInstallationIdentity();
        await this.queryPluginCleanupState();
      }
      this.removeInstallationIdentity();
      await this.removePluginDefinition();
      const residue = this.residue();
      if (residue.length > 0) throw new HermesPluginInstallFailed(`uninstall left Sapilume-owned residue: ${residue.join(', ')}`);
      if (process.platform === 'win32' && (await this.queryPluginCleanupState()) !== 'ABSENT') {
        throw new HermesPluginInstallFailed('uninstall left native plugin enablement residue');
      }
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
