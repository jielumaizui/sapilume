import { dirname, join, resolve } from 'node:path';
import { createUtf8RegularFileIfMissingOrExact, ensureNonSymlinkDirectory, readUtf8RegularFileNoFollow, removeUtf8RegularFileIfExact } from '@sapilume/agent-connector-bridge/safe-files';
import { OPENCLAW_INSTALLATION_ID_PATTERN } from '@sapilume/contracts/openclaw-connector-extension-contract';
import { processOpenClawCommandRunner, type OpenClawCommandResult, type OpenClawCommandRunner } from './openclaw-cli.js';
import { OPENCLAW_PLUGIN_ENTRY_FILENAME, OPENCLAW_PLUGIN_ID, OPENCLAW_PLUGIN_MANIFEST_FILENAME, OPENCLAW_PLUGIN_PACKAGE_FILENAME, isOpenClawPluginExpectationAbsolute, openClawPluginEntrySource, openClawPluginManifestSource, openClawPluginPackageSource, type OpenClawPluginExpectation } from './openclaw-plugin-definition.js';
import { FileOpenClawPluginProbe } from './openclaw-plugin-probe.js';

export class OpenClawPluginInstallFailed extends Error {
  readonly code = 'OPENCLAW_PLUGIN_INSTALL_FAILED';
  constructor(detail: string) { super(`Sapilume OpenClaw plugin installation failed: ${detail}`); }
}

function optionalFile(path: string, maxBytes: number): string | null {
  try { return readUtf8RegularFileNoFollow(path, maxBytes).content; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}

function isExactRegistration(result: OpenClawCommandResult, root: string): boolean {
  if (result.exitCode !== 0) return false;
  try {
    const value: unknown = JSON.parse(result.stdout);
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    const plugin = record['plugin']; const install = record['install'];
    if (typeof plugin !== 'object' || plugin === null || Array.isArray(plugin)
      || typeof install !== 'object' || install === null || Array.isArray(install)) return false;
    const pluginRecord = plugin as Record<string, unknown>;
    const installRecord = install as Record<string, unknown>;
    return pluginRecord['id'] === OPENCLAW_PLUGIN_ID
      && typeof pluginRecord['rootDir'] === 'string'
      && typeof installRecord['installPath'] === 'string'
      && resolve(pluginRecord['rootDir']) === resolve(root)
      && resolve(installRecord['installPath']) === resolve(root);
  } catch { return false; }
}

/**
 * Owns one linked package under Sapilume data and one documented OpenClaw
 * registration. It never edits the profile JSON directly and never copies a
 * bridge runtime into OpenClaw state.
 */
export class OpenClawPluginInstaller {
  constructor(
    private readonly expectation: OpenClawPluginExpectation,
    private readonly options: { readonly executable?: string; readonly environment?: NodeJS.ProcessEnv; readonly timeoutMs?: number; readonly runner?: OpenClawCommandRunner } = {},
  ) {}

  pluginRoot(): string { return dirname(this.expectation.installationIdPath); }

  private runner(): OpenClawCommandRunner { return this.options.runner ?? processOpenClawCommandRunner; }
  private environment(): NodeJS.ProcessEnv { return this.options.environment ?? process.env; }
  private async command(args: readonly string[]): Promise<OpenClawCommandResult> {
    return this.runner().run({ executable: this.options.executable ?? 'openclaw', args, environment: this.environment(), timeoutMs: this.options.timeoutMs ?? 30_000 });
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
  private assertOwnedFiles(): void {
    if (!isOpenClawPluginExpectationAbsolute(this.expectation) || !OPENCLAW_INSTALLATION_ID_PATTERN.test(this.expectation.installationId)) {
      throw new OpenClawPluginInstallFailed('plugin expectation requires absolute runtime paths and a valid installation identity');
    }
    const expected = this.expectedFiles();
    const contents = expected.map(([path]) => optionalFile(path, 64 * 1024));
    if (contents.every((value) => value === null)) return;
    if (contents.some((value) => value === null)) throw new OpenClawPluginInstallFailed('plugin package files and installation identity must be created and removed together');
    for (let index = 0; index < expected.length; index += 1) {
      const [path, source] = expected[index]!;
      if (contents[index] !== source) throw new OpenClawPluginInstallFailed(`refusing to overwrite non-Sapilume plugin file: ${path}`);
    }
  }

  async installOrRepair(): Promise<string> {
    try {
      if (!isOpenClawPluginExpectationAbsolute(this.expectation)) throw new OpenClawPluginInstallFailed('plugin expectation requires absolute runtime paths');
      const before = await this.command(['plugins', 'inspect', OPENCLAW_PLUGIN_ID, '--json']);
      if (before.exitCode === 0) {
        const observed = await new FileOpenClawPluginProbe(this.expectation, this.options).probeOpenClawPlugin();
        if (!observed.configured || observed.definitionDigest === null || observed.error !== null) throw new OpenClawPluginInstallFailed(observed.error ?? 'an existing OpenClaw registration is not this Sapilume plugin');
        await this.enableHooks();
        return this.expectation.installationId;
      }
      if (!/Plugin not found/u.test(`${before.stdout}\n${before.stderr}`)) throw new OpenClawPluginInstallFailed(`plugin inspect failed: ${(before.stderr || before.stdout).trim()}`);
      ensureNonSymlinkDirectory(this.pluginRoot());
      this.assertOwnedFiles();
      const created: [string, string][] = [];
      try {
        for (const [path, source] of this.expectedFiles()) if (createUtf8RegularFileIfMissingOrExact(path, source)) created.push([path, source]);
        await this.requireSuccess(['plugins', 'install', '--link', this.pluginRoot()]);
        await this.enableHooks();
        const observed = await new FileOpenClawPluginProbe(this.expectation, this.options).probeOpenClawPlugin();
        if (!observed.configured || observed.definitionDigest === null || observed.error !== null) throw new OpenClawPluginInstallFailed(observed.error ?? 'linked OpenClaw plugin could not be verified');
      } catch (error) {
        try {
          const observed = await new FileOpenClawPluginProbe(this.expectation, this.options).probeOpenClawPlugin();
          if (observed.configured) await this.requireSuccess(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);
        } catch { /* Preserve a foreign or concurrently changed registration for explicit repair. */ }
        for (const [path, source] of created.reverse()) {
          try { removeUtf8RegularFileIfExact(path, source); } catch { /* Preserve a concurrent or tampered file. */ }
        }
        throw error;
      }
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
        if (!isExactRegistration(registration, this.pluginRoot())) throw new OpenClawPluginInstallFailed('refusing to remove an unverified OpenClaw registration');
        await this.requireSuccess(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);
        const absent = await this.command(['plugins', 'inspect', OPENCLAW_PLUGIN_ID, '--json']);
        if (absent.exitCode === 0 || !/Plugin not found/u.test(`${absent.stdout}\n${absent.stderr}`)) throw new OpenClawPluginInstallFailed('OpenClaw retained its Sapilume plugin registration');
        return;
      }
      const observed = await new FileOpenClawPluginProbe(this.expectation, this.options).probeOpenClawPlugin();
      if (!observed.configured || observed.error !== null) throw new OpenClawPluginInstallFailed(observed.error ?? 'refusing to remove an unverified OpenClaw registration');
      await this.requireSuccess(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);
      const absent = await this.command(['plugins', 'inspect', OPENCLAW_PLUGIN_ID, '--json']);
      if (absent.exitCode === 0 || !/Plugin not found/u.test(`${absent.stdout}\n${absent.stderr}`)) throw new OpenClawPluginInstallFailed('OpenClaw retained its Sapilume plugin registration');
      for (const [path, source] of files) removeUtf8RegularFileIfExact(path, source);
      if (this.residue().length > 0) throw new OpenClawPluginInstallFailed('uninstall left Sapilume-owned residue');
    } catch (error) {
      if (error instanceof OpenClawPluginInstallFailed) throw error;
      throw new OpenClawPluginInstallFailed(error instanceof Error ? error.message : String(error));
    }
  }

  residue(): readonly string[] {
    this.assertOwnedFiles();
    return this.expectedFiles().flatMap(([path]) => optionalFile(path, 64 * 1024) === null ? [] : [path]);
  }
}
