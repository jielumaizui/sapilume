import { dirname, join, resolve } from 'node:path';
import {
  createUtf8RegularFileIfMissingOrExact,
  ensureNonSymlinkDirectory,
  readUtf8RegularFileNoFollow,
  removeUtf8RegularFileIfExact,
} from '@sapilume/agent-connector-bridge/safe-files';
import { OPENCLAW_INSTALLATION_ID_PATTERN } from '@sapilume/contracts/openclaw-connector-extension-contract';
import { type OpenClawCommandResult, type OpenClawCommandRunner, processOpenClawCommandRunner } from './openclaw-cli.js';
import {
  isOpenClawPluginExpectationAbsolute,
  OPENCLAW_PLUGIN_ENTRY_FILENAME,
  OPENCLAW_PLUGIN_ID,
  OPENCLAW_PLUGIN_MANIFEST_FILENAME,
  OPENCLAW_PLUGIN_PACKAGE_FILENAME,
  type OpenClawPluginExpectation,
  openClawPluginEntrySource,
  openClawPluginManifestSource,
  openClawPluginPackageSource,
} from './openclaw-plugin-definition.js';
import { FileOpenClawPluginProbe } from './openclaw-plugin-probe.js';

export class OpenClawPluginInstallFailed extends Error {
  readonly code = 'OPENCLAW_PLUGIN_INSTALL_FAILED';
  constructor(detail: string) {
    super(`Sapilume OpenClaw plugin installation failed: ${detail}`);
  }
}

function optionalFile(path: string, maxBytes: number): string | null {
  try {
    return readUtf8RegularFileNoFollow(path, maxBytes).content;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function isExactOpenClawRegistration(result: OpenClawCommandResult, root: string): boolean {
  if (result.exitCode !== 0) return false;
  try {
    const value: unknown = JSON.parse(result.stdout);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    const plugin = record['plugin'];
    const install = record['install'];
    if (typeof plugin !== 'object' || plugin === null || Array.isArray(plugin) || typeof install !== 'object' || install === null || Array.isArray(install))
      return false;
    const pluginRecord = plugin as Record<string, unknown>;
    const installRecord = install as Record<string, unknown>;
    return (
      pluginRecord['id'] === OPENCLAW_PLUGIN_ID &&
      typeof pluginRecord['rootDir'] === 'string' &&
      typeof installRecord['installPath'] === 'string' &&
      resolve(pluginRecord['rootDir']) === resolve(root) &&
      resolve(installRecord['installPath']) === resolve(root)
    );
  } catch {
    return false;
  }
}

/**
 * Owns one linked package under Sapilume data and one documented OpenClaw
 * registration. It never edits the profile JSON directly and never copies a
 * bridge runtime into OpenClaw state.
 */
export class OpenClawPluginInstaller {
  constructor(
    private readonly expectation: OpenClawPluginExpectation,
    private readonly options: {
      readonly executable?: string;
      readonly environment?: NodeJS.ProcessEnv;
      readonly timeoutMs?: number;
      readonly runner?: OpenClawCommandRunner;
    } = {},
  ) {}

  pluginRoot(): string {
    return dirname(this.expectation.installationIdPath);
  }

  pluginRootDefinition(): Readonly<{
    objectRef: string;
    files: readonly Readonly<{ path: string; content: string }>[];
  }> {
    return Object.freeze({
      objectRef: this.pluginRoot(),
      files: Object.freeze(
        this.expectedFiles()
          .slice(0, 3)
          .map(([path, content]) => Object.freeze({ path, content })),
      ),
    });
  }

  registrationDefinition(): Readonly<{ objectRef: string; root: string }> {
    return Object.freeze({ objectRef: OPENCLAW_PLUGIN_ID, root: this.pluginRoot() });
  }

  installationIdentityDefinition(): Readonly<{ path: string; content: string }> {
    return Object.freeze({
      path: this.expectation.installationIdPath,
      content: `${this.expectation.installationId}\n`,
    });
  }

  private runner(): OpenClawCommandRunner {
    return this.options.runner ?? processOpenClawCommandRunner;
  }
  private environment(): NodeJS.ProcessEnv {
    return this.options.environment ?? process.env;
  }
  private async command(args: readonly string[]): Promise<OpenClawCommandResult> {
    return this.runner().run({
      executable: this.options.executable ?? 'openclaw',
      args,
      environment: this.environment(),
      timeoutMs: this.options.timeoutMs ?? 30_000,
    });
  }
  private async requireSuccess(args: readonly string[]): Promise<void> {
    const result = await this.command(args);
    if (result.exitCode !== 0) throw new OpenClawPluginInstallFailed(`${args.join(' ')} failed: ${(result.stderr || result.stdout).trim()}`);
  }
  private expectedFiles(): readonly [string, string][] {
    return [
      [join(this.pluginRoot(), OPENCLAW_PLUGIN_ENTRY_FILENAME), openClawPluginEntrySource(this.expectation)],
      [join(this.pluginRoot(), OPENCLAW_PLUGIN_PACKAGE_FILENAME), openClawPluginPackageSource()],
      [join(this.pluginRoot(), OPENCLAW_PLUGIN_MANIFEST_FILENAME), openClawPluginManifestSource()],
      [this.expectation.installationIdPath, `${this.expectation.installationId}\n`],
    ];
  }

  applyPluginRoot(): void {
    if (!isOpenClawPluginExpectationAbsolute(this.expectation)) throw new OpenClawPluginInstallFailed('plugin expectation requires absolute runtime paths');
    ensureNonSymlinkDirectory(this.pluginRoot());
    for (const { path, content } of this.pluginRootDefinition().files) {
      const current = optionalFile(path, 64 * 1024);
      if (current !== null && current !== content) throw new OpenClawPluginInstallFailed(`refusing to overwrite non-Sapilume plugin file: ${path}`);
      createUtf8RegularFileIfMissingOrExact(path, content);
    }
  }

  async applyRegistration(): Promise<void> {
    if (!this.queryPluginRoot()) throw new OpenClawPluginInstallFailed('exact plugin root is required before registration');
    const before = await this.command(['plugins', 'inspect', OPENCLAW_PLUGIN_ID, '--json']);
    if (before.exitCode === 0) {
      if (!isExactOpenClawRegistration(before, this.pluginRoot())) throw new OpenClawPluginInstallFailed('existing registration points to another plugin root');
    } else {
      if (!/Plugin not found/u.test(`${before.stdout}\n${before.stderr}`))
        throw new OpenClawPluginInstallFailed(`plugin inspect failed: ${(before.stderr || before.stdout).trim()}`);
      await this.requireSuccess(['plugins', 'install', '--link', this.pluginRoot()]);
    }
    await this.enableHooks();
  }

  applyInstallationIdentity(): void {
    ensureNonSymlinkDirectory(this.pluginRoot());
    const definition = this.installationIdentityDefinition();
    const current = optionalFile(definition.path, 4 * 1024);
    if (current !== null && current !== definition.content) throw new OpenClawPluginInstallFailed('installation identity belongs to another installation');
    createUtf8RegularFileIfMissingOrExact(definition.path, definition.content);
  }

  queryPluginRoot(): boolean {
    const definition = this.pluginRootDefinition();
    const current = definition.files.map(({ path }) => optionalFile(path, 64 * 1024));
    if (current.every((content) => content === null)) return false;
    for (let index = 0; index < definition.files.length; index += 1) {
      if (current[index] !== definition.files[index]!.content) throw new OpenClawPluginInstallFailed(`plugin root differs: ${definition.files[index]!.path}`);
    }
    return true;
  }

  async queryRegistration(): Promise<boolean> {
    const result = await this.command(['plugins', 'inspect', OPENCLAW_PLUGIN_ID, '--json']);
    if (result.exitCode !== 0) {
      if (/Plugin not found/u.test(`${result.stdout}\n${result.stderr}`)) return false;
      throw new OpenClawPluginInstallFailed(`plugin inspect failed: ${(result.stderr || result.stdout).trim()}`);
    }
    return isExactOpenClawRegistration(result, this.pluginRoot());
  }

  queryInstallationIdentity(): boolean {
    const definition = this.installationIdentityDefinition();
    const current = optionalFile(definition.path, 4 * 1024);
    if (current !== null && current !== definition.content) throw new OpenClawPluginInstallFailed('installation identity belongs to another installation');
    return current !== null;
  }

  removePluginRoot(): void {
    const definition = this.pluginRootDefinition();
    const present = definition.files.map(({ path }) => optionalFile(path, 64 * 1024));
    if (present.every((content) => content === null)) return;
    for (let index = 0; index < definition.files.length; index += 1) {
      if (present[index] !== definition.files[index]!.content)
        throw new OpenClawPluginInstallFailed(`plugin file is not Sapilume-owned: ${definition.files[index]!.path}`);
    }
    for (const { path, content } of definition.files) removeUtf8RegularFileIfExact(path, content);
  }

  async removeRegistration(): Promise<void> {
    if (!(await this.queryRegistration())) return;
    await this.requireSuccess(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);
    if (await this.queryRegistration()) throw new OpenClawPluginInstallFailed('OpenClaw retained its Sapilume plugin registration');
  }

  removeInstallationIdentity(): void {
    const definition = this.installationIdentityDefinition();
    const current = optionalFile(definition.path, 4 * 1024);
    if (current !== null) removeUtf8RegularFileIfExact(definition.path, definition.content);
  }
  private assertOwnedFiles(): void {
    if (!isOpenClawPluginExpectationAbsolute(this.expectation) || !OPENCLAW_INSTALLATION_ID_PATTERN.test(this.expectation.installationId)) {
      throw new OpenClawPluginInstallFailed('plugin expectation requires absolute runtime paths and a valid installation identity');
    }
    const expected = this.expectedFiles();
    const contents = expected.map(([path]) => optionalFile(path, 64 * 1024));
    if (contents.every((value) => value === null)) return;
    if (contents.some((value) => value === null))
      throw new OpenClawPluginInstallFailed('plugin package files and installation identity must be created and removed together');
    for (let index = 0; index < expected.length; index += 1) {
      const [path, source] = expected[index]!;
      if (contents[index] !== source) throw new OpenClawPluginInstallFailed(`refusing to overwrite non-Sapilume plugin file: ${path}`);
    }
  }

  async installOrRepair(): Promise<string> {
    try {
      if (!isOpenClawPluginExpectationAbsolute(this.expectation)) throw new OpenClawPluginInstallFailed('plugin expectation requires absolute runtime paths');
      this.applyPluginRoot();
      await this.applyRegistration();
      this.applyInstallationIdentity();
      const observed = await new FileOpenClawPluginProbe(this.expectation, this.options).probeOpenClawPlugin();
      if (!observed.configured || observed.definitionDigest === null || observed.error !== null)
        throw new OpenClawPluginInstallFailed(observed.error ?? 'linked OpenClaw plugin could not be verified');
      return this.expectation.installationId;
    } catch (error) {
      if (error instanceof OpenClawPluginInstallFailed) throw error;
      throw new OpenClawPluginInstallFailed(error instanceof Error ? error.message : String(error));
    }
  }

  private async enableHooks(): Promise<void> {
    await this.requireSuccess(['config', 'set', `plugins.entries.${OPENCLAW_PLUGIN_ID}.hooks.allowConversationAccess`, 'true', '--strict-json']);
    await this.requireSuccess(['config', 'set', `plugins.entries.${OPENCLAW_PLUGIN_ID}.hooks.allowPromptInjection`, 'true', '--strict-json']);
    await this.requireSuccess(['plugins', 'enable', OPENCLAW_PLUGIN_ID]);
  }

  async uninstall(): Promise<void> {
    try {
      this.assertOwnedFiles();
      const files = this.expectedFiles();
      if (files.every(([path]) => optionalFile(path, 64 * 1024) === null)) {
        const registration = await this.command(['plugins', 'inspect', OPENCLAW_PLUGIN_ID, '--json']);
        if (registration.exitCode !== 0 && /Plugin not found/u.test(`${registration.stdout}\n${registration.stderr}`)) return;
        if (!isExactOpenClawRegistration(registration, this.pluginRoot()))
          throw new OpenClawPluginInstallFailed('refusing to remove an unverified OpenClaw registration');
        await this.requireSuccess(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);
        const absent = await this.command(['plugins', 'inspect', OPENCLAW_PLUGIN_ID, '--json']);
        if (absent.exitCode === 0 || !/Plugin not found/u.test(`${absent.stdout}\n${absent.stderr}`))
          throw new OpenClawPluginInstallFailed('OpenClaw retained its Sapilume plugin registration');
        return;
      }
      this.removeInstallationIdentity();
      await this.removeRegistration();
      this.removePluginRoot();
      if (this.residue().length > 0) throw new OpenClawPluginInstallFailed('uninstall left Sapilume-owned residue');
    } catch (error) {
      if (error instanceof OpenClawPluginInstallFailed) throw error;
      throw new OpenClawPluginInstallFailed(error instanceof Error ? error.message : String(error));
    }
  }

  residue(): readonly string[] {
    this.assertOwnedFiles();
    return this.expectedFiles().flatMap(([path]) => (optionalFile(path, 64 * 1024) === null ? [] : [path]));
  }
}
