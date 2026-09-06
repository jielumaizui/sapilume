import type { OpenClawCommandResult, OpenClawCommandRunner } from './openclaw-cli.js';
import { processOpenClawCommandRunner } from './openclaw-cli.js';
import { OPENCLAW_PLUGIN_ID, type OpenClawPluginExpectation } from './openclaw-plugin-definition.js';
import { OpenClawPluginInstaller, OpenClawPluginInstallFailed } from './openclaw-plugin-installer.js';
import {
  queryWindowsOpenClawPluginState,
  WINDOWS_OPENCLAW_HOOKS_PATH,
  type WindowsOpenClawCommandOptions,
  type WindowsOpenClawPluginState,
  windowsOpenClawPluginStateError,
} from './windows-openclaw-plugin-observation.js';

/** Windows owns OpenClaw's public config lifecycle; shared installer owns only the linked files. */
export class WindowsOpenClawPluginInstaller {
  private readonly files: OpenClawPluginInstaller;

  constructor(
    private readonly expectation: OpenClawPluginExpectation,
    private readonly options: WindowsOpenClawCommandOptions = {},
  ) {
    this.files = new OpenClawPluginInstaller(expectation, options);
  }

  pluginRoot(): string {
    return this.files.pluginRoot();
  }

  pluginRootDefinition(): ReturnType<OpenClawPluginInstaller['pluginRootDefinition']> {
    return this.files.pluginRootDefinition();
  }

  registrationDefinition(): ReturnType<OpenClawPluginInstaller['registrationDefinition']> {
    return this.files.registrationDefinition();
  }

  installationIdentityDefinition(): ReturnType<OpenClawPluginInstaller['installationIdentityDefinition']> {
    return this.files.installationIdentityDefinition();
  }

  applyPluginRoot(): void {
    this.files.applyPluginRoot();
  }

  queryPluginRoot(): boolean {
    return this.files.queryPluginRoot();
  }

  removePluginRoot(): void {
    this.files.removePluginRoot();
  }

  applyInstallationIdentity(): void {
    this.files.applyInstallationIdentity();
  }

  queryInstallationIdentity(): boolean {
    return this.files.queryInstallationIdentity();
  }

  removeInstallationIdentity(): void {
    this.files.removeInstallationIdentity();
  }

  private runner(): OpenClawCommandRunner {
    return this.options.runner ?? processOpenClawCommandRunner;
  }

  private command(args: readonly string[]): Promise<OpenClawCommandResult> {
    return this.runner().run({
      executable: this.options.executable ?? 'openclaw',
      args,
      environment: this.options.environment ?? process.env,
      timeoutMs: this.options.timeoutMs ?? 30_000,
    });
  }

  private async requireSuccess(args: readonly string[]): Promise<void> {
    const result = await this.command(args);
    if (result.exitCode !== 0) throw new OpenClawPluginInstallFailed(`${args.join(' ')} failed: ${(result.stderr || result.stdout).trim()}`);
  }

  private async state(): Promise<WindowsOpenClawPluginState> {
    try {
      return await queryWindowsOpenClawPluginState(this.files.pluginRoot(), this.options);
    } catch (error) {
      throw new OpenClawPluginInstallFailed(error instanceof Error ? error.message : String(error));
    }
  }

  private async ensureHooks(hooks: WindowsOpenClawPluginState['hooks']): Promise<void> {
    if (!hooks?.allowConversationAccess)
      await this.requireSuccess(['config', 'set', `${WINDOWS_OPENCLAW_HOOKS_PATH}.allowConversationAccess`, 'true', '--strict-json']);
    if (!hooks?.allowPromptInjection)
      await this.requireSuccess(['config', 'set', `${WINDOWS_OPENCLAW_HOOKS_PATH}.allowPromptInjection`, 'true', '--strict-json']);
  }

  private async removeHooks(hooks: WindowsOpenClawPluginState['hooks']): Promise<void> {
    if (hooks?.allowConversationAccess) {
      await this.requireSuccess(['config', 'unset', `${WINDOWS_OPENCLAW_HOOKS_PATH}.allowConversationAccess`]);
    }
    if (hooks?.allowPromptInjection) {
      await this.requireSuccess(['config', 'unset', `${WINDOWS_OPENCLAW_HOOKS_PATH}.allowPromptInjection`]);
    }
  }

  async applyRegistration(): Promise<void> {
    return this.applyRegistrationFrom(await this.state());
  }

  private async applyRegistrationFrom(before: WindowsOpenClawPluginState): Promise<void> {
    if (!this.files.queryPluginRoot()) throw new OpenClawPluginInstallFailed('exact plugin root is required before registration');
    const beforeError = windowsOpenClawPluginStateError(before);
    if (beforeError !== null) {
      if (before.registered) {
        if (!before.exactRegistration) throw new OpenClawPluginInstallFailed('existing registration points to another plugin root');
        if (!before.enabled) await this.requireSuccess(['plugins', 'enable', OPENCLAW_PLUGIN_ID]);
      } else {
        await this.requireSuccess(['plugins', 'install', '--link', this.files.pluginRoot()]);
      }
      await this.ensureHooks(before.hooks);
      const error = windowsOpenClawPluginStateError(await this.state());
      if (error !== null) throw new OpenClawPluginInstallFailed(error);
    }
  }

  async installOrRepair(): Promise<string> {
    let removeCreatedRoot = false;
    let removeCreatedIdentity = false;
    let registrationBefore: WindowsOpenClawPluginState | null = null;
    try {
      const identityPresent = this.queryInstallationIdentity();
      const rootPresent = this.queryPluginRoot();
      const before = await this.state();
      if (before.registered && !before.exactRegistration) throw new OpenClawPluginInstallFailed('existing registration points to another plugin root');
      removeCreatedRoot = !rootPresent;
      this.applyPluginRoot();
      registrationBefore = before;
      await this.applyRegistrationFrom(before);
      removeCreatedIdentity = !identityPresent;
      this.applyInstallationIdentity();
      this.files.residue();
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
      if (registrationBefore !== null) {
        try {
          await this.rollbackRegistration(registrationBefore);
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

  async queryRegistration(): Promise<boolean> {
    return windowsOpenClawPluginStateError(await this.state()) === null;
  }

  private async rollbackRegistration(before: WindowsOpenClawPluginState): Promise<void> {
    const current = await this.state();
    if (!before.hooks?.allowConversationAccess && current.hooks?.allowConversationAccess)
      await this.requireSuccess(['config', 'unset', `${WINDOWS_OPENCLAW_HOOKS_PATH}.allowConversationAccess`]);
    if (!before.hooks?.allowPromptInjection && current.hooks?.allowPromptInjection)
      await this.requireSuccess(['config', 'unset', `${WINDOWS_OPENCLAW_HOOKS_PATH}.allowPromptInjection`]);
    if (!before.registered && current.registered) await this.requireSuccess(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);
    else if (before.registered && !before.enabled && current.enabled) await this.requireSuccess(['plugins', 'disable', OPENCLAW_PLUGIN_ID]);
    const restored = await this.state();
    if (
      restored.registered !== before.registered ||
      restored.exactRegistration !== before.exactRegistration ||
      restored.enabled !== before.enabled ||
      restored.hooks?.allowConversationAccess !== before.hooks?.allowConversationAccess ||
      restored.hooks?.allowPromptInjection !== before.hooks?.allowPromptInjection
    )
      throw new OpenClawPluginInstallFailed('OpenClaw publication rollback did not restore its preflight state');
  }

  async removeRegistration(): Promise<void> {
    const before = await this.state();
    if (before.registered && !before.exactRegistration) throw new OpenClawPluginInstallFailed('refusing to remove an unverified OpenClaw registration');
    await this.removeHooks(before.hooks);
    if (before.registered) await this.requireSuccess(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);
    const after = await this.state();
    if (after.registered || after.hooks !== null) throw new OpenClawPluginInstallFailed('OpenClaw retained its Sapilume plugin registration or hooks');
  }

  async residue(): Promise<readonly string[]> {
    const files = this.files.residue();
    const state = await this.state();
    if (state.registered && !state.exactRegistration) throw new OpenClawPluginInstallFailed('existing registration points to another plugin root');
    return Object.freeze([
      ...files,
      ...(state.registered ? [`registration:${OPENCLAW_PLUGIN_ID}`] : []),
      ...(state.hooks === null ? [] : [WINDOWS_OPENCLAW_HOOKS_PATH]),
    ]);
  }

  async uninstall(): Promise<void> {
    try {
      const files = this.files.residue();
      await this.removeRegistration();
      if (files.length > 0) {
        this.files.removeInstallationIdentity();
        this.files.removePluginRoot();
      }
      if ((await this.residue()).length > 0) throw new OpenClawPluginInstallFailed('uninstall left Sapilume-owned residue');
    } catch (error) {
      if (error instanceof OpenClawPluginInstallFailed) throw error;
      throw new OpenClawPluginInstallFailed(error instanceof Error ? error.message : String(error));
    }
  }
}
