import { dirname, join, resolve } from 'node:path';
import {
  createUtf8RegularFileIfMissingOrExact,
  ensureNonSymlinkDirectory,
  readUtf8RegularFileNoFollow,
  removeUtf8RegularFileIfExact,
} from '@sapilume/agent-connector-bridge/safe-files';
import { OPENCLAW_INSTALLATION_ID_PATTERN } from '@sapilume/contracts/openclaw-connector-extension-contract';
import { isOpenClawConfigPathAbsent, type OpenClawCommandResult, type OpenClawCommandRunner, processOpenClawCommandRunner } from './openclaw-cli.js';
import {
  isOpenClawPluginExpectationAbsolute,
  OPENCLAW_HOOKS_PATH,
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
  constructor(detail: string | Error) {
    super(
      `Sapilume OpenClaw plugin installation failed: ${detail instanceof Error ? detail.message : detail}`,
      detail instanceof Error ? { cause: detail } : undefined,
    );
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

interface OpenClawPublicationState {
  readonly registered: boolean;
  readonly exactRegistration: boolean;
  readonly enabled: boolean;
  readonly hooks: Readonly<{ allowConversationAccess: boolean; allowPromptInjection: boolean }> | null;
}

export interface OpenClawPluginRootState {
  readonly schema: 'OPENCLAW_PLUGIN_ROOT_STATE_V1';
  readonly presentFiles: readonly string[];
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

  capturePluginRootState(): OpenClawPluginRootState {
    const presentFiles = this.pluginRootDefinition().files.flatMap(({ path, content }) => {
      const current = optionalFile(path, 64 * 1024);
      if (current === null) return [];
      if (current !== content) throw new OpenClawPluginInstallFailed(`plugin file is not Sapilume-owned: ${path}`);
      return [path];
    });
    return Object.freeze({ schema: 'OPENCLAW_PLUGIN_ROOT_STATE_V1', presentFiles: Object.freeze(presentFiles) });
  }

  restorePluginRootState(value: unknown): void {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new OpenClawPluginInstallFailed('plugin root state is not bound to the owned file set');
    }
    const state = value as OpenClawPluginRootState;
    const files = this.pluginRootDefinition().files;
    if (
      Object.keys(state).sort().join(',') !== 'presentFiles,schema' ||
      state.schema !== 'OPENCLAW_PLUGIN_ROOT_STATE_V1' ||
      !Array.isArray(state.presentFiles) ||
      new Set(state.presentFiles).size !== state.presentFiles.length ||
      state.presentFiles.some((path) => !files.some((file) => file.path === path)) ||
      files.filter(({ path }) => state.presentFiles.includes(path)).some(({ path }, index) => state.presentFiles[index] !== path)
    )
      throw new OpenClawPluginInstallFailed('plugin root state is not bound to the owned file set');
    const current = this.capturePluginRootState();
    if (state.presentFiles.length > 0) ensureNonSymlinkDirectory(this.pluginRoot());
    for (const { path, content } of files) {
      if (state.presentFiles.includes(path)) createUtf8RegularFileIfMissingOrExact(path, content);
      else if (current.presentFiles.includes(path)) removeUtf8RegularFileIfExact(path, content);
    }
    if (JSON.stringify(this.capturePluginRootState().presentFiles) !== JSON.stringify(state.presentFiles)) {
      throw new OpenClawPluginInstallFailed('plugin root restoration did not reproduce its owned file state');
    }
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
    return this.applyRegistrationFrom(await this.publicationState());
  }

  private async applyRegistrationFrom(before: OpenClawPublicationState): Promise<void> {
    if (!this.queryPluginRoot()) throw new OpenClawPluginInstallFailed('exact plugin root is required before registration');
    if (before.registered) {
      if (!before.exactRegistration) throw new OpenClawPluginInstallFailed('existing registration points to another plugin root');
    } else {
      await this.requireSuccess(['plugins', 'install', '--accept-capabilities', '--force', '--link', this.pluginRoot()]);
    }
    await this.enableHooks(before.hooks);
    if (!before.enabled) await this.requireSuccess(['plugins', 'enable', OPENCLAW_PLUGIN_ID]);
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
    const state = await this.publicationState();
    return state.registered && state.exactRegistration;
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
    const before = await this.publicationState();
    if (before.registered && !before.exactRegistration) throw new OpenClawPluginInstallFailed('refusing to remove an unverified OpenClaw registration');
    await this.removeHooks(before.hooks);
    if (before.registered) await this.requireSuccess(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);
    const after = await this.publicationState();
    if (after.registered || after.hooks !== null) throw new OpenClawPluginInstallFailed('OpenClaw retained its Sapilume plugin registration or hooks');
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
    let removeCreatedRoot = false;
    let removeCreatedIdentity = false;
    let publicationBefore: OpenClawPublicationState | null = null;
    try {
      if (!isOpenClawPluginExpectationAbsolute(this.expectation)) throw new OpenClawPluginInstallFailed('plugin expectation requires absolute runtime paths');
      const identityPresent = this.queryInstallationIdentity();
      const rootPresent = this.queryPluginRoot();
      const before = await this.publicationState();
      if (before.registered && !before.exactRegistration) throw new OpenClawPluginInstallFailed('existing registration points to another plugin root');
      removeCreatedRoot = !rootPresent;
      this.applyPluginRoot();
      publicationBefore = before;
      await this.applyRegistrationFrom(before);
      removeCreatedIdentity = !identityPresent;
      this.applyInstallationIdentity();
      const observed = await new FileOpenClawPluginProbe(this.expectation, this.options).probeOpenClawPlugin();
      if (!observed.configured || observed.definitionDigest === null || observed.error !== null)
        throw new OpenClawPluginInstallFailed(observed.error ?? 'linked OpenClaw plugin could not be verified');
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
      if (publicationBefore !== null) {
        try {
          await this.rollbackPublication(publicationBefore);
        } catch (rollbackError) {
          rollbackFailures.push(rollbackError);
        }
      }
      if (removeCreatedRoot) {
        try {
          this.removePluginRoot();
        } catch (rollbackError) {
          rollbackFailures.push(rollbackError);
        }
      }
      if (rollbackFailures.length > 0) {
        throw new OpenClawPluginInstallFailed(
          new AggregateError([error, ...rollbackFailures], 'installation failed and created objects could not be rolled back').message,
        );
      }
      if (error instanceof OpenClawPluginInstallFailed) throw error;
      throw new OpenClawPluginInstallFailed(error instanceof Error ? error.message : String(error));
    }
  }

  private async enableHooks(hooks: OpenClawPublicationState['hooks']): Promise<void> {
    if (!hooks?.allowConversationAccess)
      await this.requireSuccess(['config', 'set', `${OPENCLAW_HOOKS_PATH}.allowConversationAccess`, 'true', '--strict-json']);
    if (!hooks?.allowPromptInjection) await this.requireSuccess(['config', 'set', `${OPENCLAW_HOOKS_PATH}.allowPromptInjection`, 'true', '--strict-json']);
  }

  private async removeHooks(hooks: OpenClawPublicationState['hooks']): Promise<void> {
    if (hooks?.allowConversationAccess) await this.requireSuccess(['config', 'unset', `${OPENCLAW_HOOKS_PATH}.allowConversationAccess`]);
    if (hooks?.allowPromptInjection) await this.requireSuccess(['config', 'unset', `${OPENCLAW_HOOKS_PATH}.allowPromptInjection`]);
  }

  private async publicationState(): Promise<OpenClawPublicationState> {
    const inspected = await this.command(['plugins', 'inspect', OPENCLAW_PLUGIN_ID, '--json']);
    let registered = false;
    let exactRegistration = false;
    let enabled = false;
    if (inspected.exitCode === 0) {
      registered = true;
      exactRegistration = isExactOpenClawRegistration(inspected, this.pluginRoot());
      try {
        const parsed = JSON.parse(inspected.stdout) as { readonly plugin?: { readonly enabled?: unknown } };
        enabled = parsed.plugin?.enabled === true;
      } catch {
        throw new OpenClawPluginInstallFailed('OpenClaw plugin inspect output is invalid');
      }
    } else if (!/Plugin not found/u.test(`${inspected.stdout}\n${inspected.stderr}`)) {
      throw new OpenClawPluginInstallFailed(`plugin inspect failed: ${(inspected.stderr || inspected.stdout).trim()}`);
    }
    if (registered && !exactRegistration) return { registered, exactRegistration, enabled, hooks: null };
    const result = await this.command(['config', 'get', OPENCLAW_HOOKS_PATH, '--json']);
    if (result.exitCode !== 0) {
      if (isOpenClawConfigPathAbsent(result, OPENCLAW_HOOKS_PATH)) return { registered, exactRegistration, enabled, hooks: null };
      throw new OpenClawPluginInstallFailed(`OpenClaw hook query failed: ${(result.stderr || result.stdout).trim()}`);
    }
    let value: unknown;
    try {
      value = JSON.parse(result.stdout) as unknown;
    } catch {
      throw new OpenClawPluginInstallFailed('OpenClaw hook query returned invalid JSON');
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value))
      throw new OpenClawPluginInstallFailed('OpenClaw hook settings are not Sapilume-owned');
    const hooks = value as Record<string, unknown>;
    if (
      Object.keys(hooks).some((key) => key !== 'allowConversationAccess' && key !== 'allowPromptInjection') ||
      Object.values(hooks).some((entry) => entry !== true)
    )
      throw new OpenClawPluginInstallFailed('OpenClaw hook settings are not Sapilume-owned');
    return {
      registered,
      exactRegistration,
      enabled,
      hooks: {
        allowConversationAccess: hooks['allowConversationAccess'] === true,
        allowPromptInjection: hooks['allowPromptInjection'] === true,
      },
    };
  }

  private async rollbackPublication(before: OpenClawPublicationState): Promise<void> {
    const current = await this.publicationState();
    if (!before.hooks?.allowConversationAccess && current.hooks?.allowConversationAccess)
      await this.requireSuccess(['config', 'unset', `${OPENCLAW_HOOKS_PATH}.allowConversationAccess`]);
    if (!before.hooks?.allowPromptInjection && current.hooks?.allowPromptInjection)
      await this.requireSuccess(['config', 'unset', `${OPENCLAW_HOOKS_PATH}.allowPromptInjection`]);
    if (!before.registered && current.registered) await this.requireSuccess(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);
    else if (before.registered && !before.enabled && current.enabled) await this.requireSuccess(['plugins', 'disable', OPENCLAW_PLUGIN_ID]);
    const restored = await this.publicationState();
    if (
      restored.registered !== before.registered ||
      restored.exactRegistration !== before.exactRegistration ||
      restored.enabled !== before.enabled ||
      restored.hooks?.allowConversationAccess !== before.hooks?.allowConversationAccess ||
      restored.hooks?.allowPromptInjection !== before.hooks?.allowPromptInjection
    )
      throw new OpenClawPluginInstallFailed('OpenClaw publication rollback did not restore its preflight state');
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
