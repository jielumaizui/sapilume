import { z } from 'zod';
import { isOpenClawConfigPathAbsent, type OpenClawCommandResult, type OpenClawCommandRunner, processOpenClawCommandRunner } from './openclaw-cli.js';
import { OPENCLAW_PLUGIN_ID, type OpenClawPluginExpectation } from './openclaw-plugin-definition.js';
import { OpenClawPluginInstallFailed, OpenClawPluginRootInstaller, type OpenClawPluginRootState } from './openclaw-plugin-root-installer.js';
import {
  OPENCLAW_PROMPT_PERMISSION_KEYS,
  OPENCLAW_PUBLIC_CONFIG_HOOKS_PATH,
  type OpenClawPublicConfigCommandOptions,
  type OpenClawPublicConfigPluginState,
  OpenClawRegistrationInstanceSchema,
  OpenClawRegistryStorageSchemaUnsupported,
  openClawPublicConfigOwnedPathReferences,
  openClawPublicConfigPluginStateError,
  queryOpenClawPublicConfigPluginState,
} from './openclaw-public-config-plugin-observation.js';

const hookPolicySchema = z.object({
  properties: z.object({
    plugins: z.object({
      properties: z.object({
        entries: z.object({
          additionalProperties: z.object({
            properties: z.object({ hooks: z.object({ properties: z.record(z.string(), z.unknown()) }) }),
          }),
        }),
      }),
    }),
  }),
});

const booleanOption = z.object({ type: z.literal('boolean') });

const uninstallResultSchema = z
  .object({
    operationKey: z.uuidv4(),
    expectedInstance: OpenClawRegistrationInstanceSchema,
    pluginId: z.literal(OPENCLAW_PLUGIN_ID),
    status: z.enum(['PENDING', 'APPLIED', 'INSTANCE_MISMATCH']),
  })
  .nullable();

const registrationStateSchema = z
  .object({
    schema: z.literal('OPENCLAW_REGISTRATION_STATE_V1'),
    state: z
      .object({
        pluginPolicy: z
          .object({
            enabled: z.boolean().nullable(),
            allow: z.array(z.string()).nullable(),
            deny: z.array(z.string()).nullable(),
            slots: z
              .object({ memory: z.string().optional(), contextEngine: z.string().optional() })
              .strict()
              .transform((slots) => ({
                ...(slots.memory === undefined ? {} : { memory: slots.memory }),
                ...(slots.contextEngine === undefined ? {} : { contextEngine: slots.contextEngine }),
              }))
              .nullable(),
          })
          .strict(),
        installRecord: z.record(z.string(), z.string()).nullable(),
        loadPaths: z.array(z.string()).nullable(),
        entryPresent: z.boolean(),
        configuredEnabled: z.boolean().nullable(),
        registered: z.boolean(),
        exactRegistration: z.boolean(),
        enabled: z.boolean(),
        hooks: z.object({ allowConversationAccess: z.boolean(), allowPromptInjection: z.boolean() }).strict().nullable(),
      })
      .strict(),
  })
  .strict();

/** Owns OpenClaw's public config lifecycle on every supported native platform; the file owner only manages the linked files. */
export class OpenClawPublicConfigPluginInstaller {
  private readonly files: OpenClawPluginRootInstaller;

  constructor(
    private readonly expectation: OpenClawPluginExpectation,
    private readonly options: OpenClawPublicConfigCommandOptions = {},
  ) {
    this.files = new OpenClawPluginRootInstaller(expectation);
  }

  pluginRoot(): string {
    return this.files.pluginRoot();
  }

  pluginRootDefinition(): ReturnType<OpenClawPluginRootInstaller['pluginRootDefinition']> {
    return this.files.pluginRootDefinition();
  }

  registrationDefinition(): ReturnType<OpenClawPluginRootInstaller['registrationDefinition']> {
    return this.files.registrationDefinition();
  }

  installationIdentityDefinition(): ReturnType<OpenClawPluginRootInstaller['installationIdentityDefinition']> {
    return this.files.installationIdentityDefinition();
  }

  applyPluginRoot(): void {
    this.files.capturePluginRootState();
    this.files.applyPluginRoot();
  }

  queryPluginRoot(): boolean {
    return this.files.capturePluginRootState().presentFiles.length === this.files.pluginRootDefinition().files.length;
  }

  capturePluginRootState(): OpenClawPluginRootState {
    return this.files.capturePluginRootState();
  }

  restorePluginRootState(state: unknown): void {
    this.files.restorePluginRootState(state);
  }

  removePluginRoot(): void {
    this.files.restorePluginRootState({ schema: 'OPENCLAW_PLUGIN_ROOT_STATE_V1', presentFiles: [] });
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

  private async state(): Promise<OpenClawPublicConfigPluginState> {
    try {
      return await queryOpenClawPublicConfigPluginState(this.files.pluginRoot(), this.options);
    } catch (error) {
      throw new OpenClawPluginInstallFailed(error instanceof Error ? error : String(error));
    }
  }

  private async assertNoForeignChannelConfiguration(): Promise<void> {
    const path = `channels.${OPENCLAW_PLUGIN_ID}`;
    const result = await this.command(['config', 'get', path, '--json']);
    if (result.exitCode === 0) throw new OpenClawPluginInstallFailed('refusing to change foreign OpenClaw channel configuration');
    if (!isOpenClawConfigPathAbsent(result, path))
      throw new OpenClawPluginInstallFailed('could not establish absence of foreign OpenClaw channel configuration');
  }

  private async promptPermissionKey(): Promise<(typeof OPENCLAW_PROMPT_PERMISSION_KEYS)[number]> {
    const result = await this.command(['config', 'schema']);
    if (result.exitCode !== 0) throw new OpenClawPluginInstallFailed('OpenClaw cannot report its native configuration schema');
    let schema: unknown;
    try {
      schema = JSON.parse(result.stdout);
    } catch {
      throw new OpenClawPluginInstallFailed('OpenClaw configuration schema is invalid JSON');
    }
    const parsed = hookPolicySchema.safeParse(schema);
    if (!parsed.success) throw new OpenClawPluginInstallFailed('OpenClaw configuration schema does not declare hooks');
    const hooks = parsed.data.properties.plugins.properties.entries.additionalProperties.properties.hooks.properties;
    const keys = OPENCLAW_PROMPT_PERMISSION_KEYS.filter((key) => booleanOption.safeParse(hooks[key]).success);
    if (keys.length !== 1 || keys[0] === undefined || !booleanOption.safeParse(hooks['allowConversationAccess']).success) {
      throw new OpenClawPluginInstallFailed('OpenClaw configuration schema does not declare one supported prompt hook permission');
    }
    return keys[0];
  }

  private async ensureHooks(hooks: OpenClawPublicConfigPluginState['hooks']): Promise<void> {
    const key = hooks?.allowPromptInjection ? null : await this.promptPermissionKey();
    if (!hooks?.allowConversationAccess)
      await this.requireSuccess(['config', 'set', `${OPENCLAW_PUBLIC_CONFIG_HOOKS_PATH}.allowConversationAccess`, 'true', '--strict-json']);
    if (key !== null) await this.requireSuccess(['config', 'set', `${OPENCLAW_PUBLIC_CONFIG_HOOKS_PATH}.${key}`, 'true', '--strict-json']);
  }

  private async removeHooks(hooks: OpenClawPublicConfigPluginState['hooks']): Promise<void> {
    if (hooks === null) return;
    const key = hooks.allowPromptInjection ? await this.promptPermissionKey() : null;
    if (hooks?.allowConversationAccess) {
      await this.requireSuccess(['config', 'unset', `${OPENCLAW_PUBLIC_CONFIG_HOOKS_PATH}.allowConversationAccess`]);
    }
    if (key !== null) {
      await this.requireSuccess(['config', 'unset', `${OPENCLAW_PUBLIC_CONFIG_HOOKS_PATH}.${key}`]);
    }
    const remaining = (await this.state()).hooks;
    if (remaining === null) return;
    if (remaining.allowConversationAccess || remaining.allowPromptInjection)
      throw new OpenClawPluginInstallFailed('OpenClaw retained its Sapilume hooks after removal');
    await this.requireSuccess(['config', 'unset', OPENCLAW_PUBLIC_CONFIG_HOOKS_PATH]);
  }

  async applyRegistration(): Promise<void> {
    return this.applyRegistrationFrom(await this.state());
  }

  private async applyRegistrationFrom(before: OpenClawPublicConfigPluginState): Promise<void> {
    if (before.pluginPolicy.enabled === false) throw new OpenClawPluginInstallFailed('OpenClaw plugins are globally disabled');
    if (!this.files.queryPluginRoot()) throw new OpenClawPluginInstallFailed('exact plugin root is required before registration');
    const beforeError = openClawPublicConfigPluginStateError(before);
    if (beforeError !== null) {
      if (before.registered || before.installRecord !== null) {
        if (before.registered && !before.exactRegistration) throw new OpenClawPluginInstallFailed('existing registration points to another plugin root');
        if (!before.enabled) await this.requireSuccess(['plugins', 'enable', OPENCLAW_PLUGIN_ID]);
      } else {
        await this.assertNoForeignChannelConfiguration();
        await this.requireSuccess(['plugins', 'install', '--accept-capabilities', '--force', '--link', this.files.pluginRoot()]);
      }
      await this.ensureHooks(before.hooks);
      const error = openClawPublicConfigPluginStateError(await this.state());
      if (error !== null) throw new OpenClawPluginInstallFailed(error);
    }
  }

  async installOrRepair(): Promise<string> {
    let rootBefore: OpenClawPluginRootState | null = null;
    let removeCreatedIdentity = false;
    let registrationBefore: OpenClawPublicConfigPluginState | null = null;
    try {
      const identityPresent = this.queryInstallationIdentity();
      const observedRoot = this.files.capturePluginRootState();
      let before: OpenClawPublicConfigPluginState;
      try {
        before = await this.state();
      } catch (error) {
        if (!(error instanceof OpenClawPluginInstallFailed) || !(error.cause instanceof OpenClawRegistryStorageSchemaUnsupported)) {
          throw error;
        }
        const registry = await this.command(['plugins', 'registry', '--json']);
        if (registry.exitCode !== 0) throw error;
        let state: unknown;
        try {
          state = JSON.parse(registry.stdout);
        } catch {
          throw error;
        }
        if (typeof state !== 'object' || state === null || Array.isArray(state)) throw error;
        const observed = state as Record<string, unknown>;
        if (observed['state'] === 'missing' && observed['persisted'] === null) {
          await this.requireSuccess(['plugins', 'registry', '--refresh', '--json']);
        } else if (!['fresh', 'stale'].includes(String(observed['state'])) || typeof observed['persisted'] !== 'object' || observed['persisted'] === null) {
          throw error;
        }
        before = await this.state();
      }
      if (before.registered && !before.exactRegistration) throw new OpenClawPluginInstallFailed('existing registration points to another plugin root');
      if (JSON.stringify(this.files.capturePluginRootState()) !== JSON.stringify(observedRoot)) {
        throw new OpenClawPluginInstallFailed('plugin root changed after installation preflight');
      }
      rootBefore = observedRoot;
      this.applyPluginRoot();
      registrationBefore = before;
      await this.applyRegistrationFrom(before);
      removeCreatedIdentity = !identityPresent;
      this.applyInstallationIdentity();
      if (!this.queryPluginRoot() || !this.queryInstallationIdentity()) throw new OpenClawPluginInstallFailed('installed plugin files are incomplete');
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
      if (rootBefore !== null) {
        try {
          this.files.restorePluginRootState(rootBefore);
        } catch (rollbackError) {
          rollbackFailures.push(rollbackError);
        }
      }
      if (registrationBefore !== null && rollbackFailures.length === 0) {
        try {
          if (JSON.stringify(await this.state()) !== JSON.stringify(registrationBefore)) {
            throw new OpenClawPluginInstallFailed('OpenClaw rollback did not restore discovery after restoring files');
          }
        } catch (rollbackError) {
          rollbackFailures.push(rollbackError);
        }
      }
      if (rollbackFailures.length > 0) {
        throw new OpenClawPluginInstallFailed(
          new AggregateError([error, ...rollbackFailures], 'installation failed and created objects could not be rolled back'),
        );
      }
      if (error instanceof OpenClawPluginInstallFailed) throw error;
      throw new OpenClawPluginInstallFailed(error instanceof Error ? error.message : String(error));
    }
  }

  async queryRegistration(): Promise<boolean> {
    return openClawPublicConfigPluginStateError(await this.state()) === null;
  }

  private registrationResidue(state: OpenClawPublicConfigPluginState): readonly string[] {
    return [
      ...(state.registered ? [`registration:${OPENCLAW_PLUGIN_ID}`] : []),
      ...(state.installRecord === null ? [] : [`install-record:${OPENCLAW_PLUGIN_ID}`]),
      ...openClawPublicConfigOwnedPathReferences(state, this.files.pluginRoot()).map(({ index, path }) => `configured-root:${index}:${path}`),
      ...(state.entryPresent ? [`plugins.entries.${OPENCLAW_PLUGIN_ID}`] : []),
      ...(state.hooks === null ? [] : [OPENCLAW_PUBLIC_CONFIG_HOOKS_PATH]),
      ...(state.pluginPolicy.allow?.includes(OPENCLAW_PLUGIN_ID) ? [`plugins.allow:${OPENCLAW_PLUGIN_ID}`] : []),
      ...(state.pluginPolicy.deny?.includes(OPENCLAW_PLUGIN_ID) ? [`plugins.deny:${OPENCLAW_PLUGIN_ID}`] : []),
      ...(['memory', 'contextEngine'] as const).filter((key) => state.pluginPolicy.slots?.[key] === OPENCLAW_PLUGIN_ID).map((key) => `plugins.slots.${key}`),
    ];
  }

  async queryRegistrationCleanupState(): Promise<'ABSENT' | 'EXACT' | 'PARTIAL_CONFLICT'> {
    const state = await this.state();
    if (state.registered && !state.exactRegistration) throw new OpenClawPluginInstallFailed('existing registration points to another plugin root');
    if (openClawPublicConfigPluginStateError(state) === null) return 'EXACT';
    return this.registrationResidue(state).length > 0 ? 'PARTIAL_CONFLICT' : 'ABSENT';
  }

  async captureRegistrationState(): Promise<z.infer<typeof registrationStateSchema>> {
    const state = await this.state();
    if (state.registered && !state.exactRegistration) throw new OpenClawPluginInstallFailed('existing registration points to another plugin root');
    return registrationStateSchema.parse({ schema: 'OPENCLAW_REGISTRATION_STATE_V1', state });
  }

  async restoreRegistrationState(saved: unknown): Promise<void> {
    const { state } = registrationStateSchema.parse(saved);
    if (state.registered && !state.exactRegistration) throw new OpenClawPluginInstallFailed('saved registration is not Sapilume-owned');
    await this.rollbackRegistration(state);
  }

  private async rollbackRegistration(before: OpenClawPublicConfigPluginState): Promise<void> {
    const current = await this.state();
    if (current.registered && !current.exactRegistration) throw new OpenClawPluginInstallFailed('refusing to restore an unverified OpenClaw registration');
    if (before.installRecord === null && current.installRecord !== null) {
      await this.assertNoForeignChannelConfiguration();
      await this.requireSuccess(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);
    }
    const entryState = (state: OpenClawPublicConfigPluginState) =>
      state.entryPresent
        ? {
            ...(state.configuredEnabled === null ? {} : { enabled: state.configuredEnabled }),
            ...(state.hooks === null
              ? {}
              : {
                  hooks: {
                    ...(state.hooks.allowConversationAccess ? { allowConversationAccess: true } : {}),
                    ...(state.hooks.allowPromptInjection ? { allowPromptInjection: true } : {}),
                  },
                }),
          }
        : null;
    const savedEntry = entryState(before);
    const afterRegistration = await this.state();
    if (JSON.stringify(entryState(afterRegistration)) !== JSON.stringify(savedEntry)) {
      const entryPath = `plugins.entries.${OPENCLAW_PLUGIN_ID}`;
      if (savedEntry === null) await this.requireSuccess(['config', 'unset', entryPath]);
      else {
        const nativeEntry = before.hooks?.allowPromptInjection
          ? {
              ...savedEntry,
              hooks: {
                ...(before.hooks.allowConversationAccess ? { allowConversationAccess: true } : {}),
                [await this.promptPermissionKey()]: true,
              },
            }
          : savedEntry;
        await this.requireSuccess(['config', 'set', entryPath, JSON.stringify(nativeEntry), '--strict-json']);
      }
    }
    const afterEntry = await this.state();
    const restoreList = async (
      path: string,
      saved: readonly string[] | null,
      live: readonly string[] | null,
      owned: (value: string) => boolean,
    ): Promise<void> => {
      if (JSON.stringify(saved) === JSON.stringify(live)) return;
      if (JSON.stringify((saved ?? []).filter((value) => !owned(value))) !== JSON.stringify((live ?? []).filter((value) => !owned(value)))) {
        throw new OpenClawPluginInstallFailed(`foreign OpenClaw list changed before rollback: ${path}`);
      }
      await this.requireSuccess(saved === null ? ['config', 'unset', path] : ['config', 'set', path, JSON.stringify(saved), '--strict-json']);
    };
    for (const key of ['allow', 'deny'] as const) {
      await restoreList(`plugins.${key}`, before.pluginPolicy[key], afterEntry.pluginPolicy[key], (value) => value === OPENCLAW_PLUGIN_ID);
    }
    const ownedPaths = new Set(
      [
        ...openClawPublicConfigOwnedPathReferences(before, this.files.pluginRoot()),
        ...openClawPublicConfigOwnedPathReferences(afterEntry, this.files.pluginRoot()),
      ].map(({ path }) => path),
    );
    await restoreList('plugins.load.paths', before.loadPaths, afterEntry.loadPaths, (path) => ownedPaths.has(path));
    for (const key of ['memory', 'contextEngine'] as const) {
      const saved = before.pluginPolicy.slots?.[key];
      const live = afterEntry.pluginPolicy.slots?.[key];
      if (saved === live) continue;
      const uninstallDefault = key === 'memory' ? 'memory-core' : 'legacy';
      const resetByUninstall = saved === OPENCLAW_PLUGIN_ID && before.installRecord === null && live === uninstallDefault;
      if ((saved !== undefined && saved !== OPENCLAW_PLUGIN_ID) || (live !== undefined && live !== OPENCLAW_PLUGIN_ID && !resetByUninstall)) {
        throw new OpenClawPluginInstallFailed(`foreign OpenClaw slot changed before rollback: ${key}`);
      }
      await this.requireSuccess(
        saved === undefined ? ['config', 'unset', `plugins.slots.${key}`] : ['config', 'set', `plugins.slots.${key}`, JSON.stringify(saved), '--strict-json'],
      );
    }
    if (before.pluginPolicy.slots === null) {
      const slots = (await this.state()).pluginPolicy.slots;
      if (slots !== null && Object.keys(slots).length === 0) await this.requireSuccess(['config', 'unset', 'plugins.slots']);
    }
    const restored = await this.state();
    if (
      JSON.stringify(restored.installRecord) !== JSON.stringify(before.installRecord) ||
      JSON.stringify(restored.pluginPolicy) !== JSON.stringify(before.pluginPolicy) ||
      JSON.stringify(restored.loadPaths) !== JSON.stringify(before.loadPaths) ||
      restored.entryPresent !== before.entryPresent ||
      restored.configuredEnabled !== before.configuredEnabled ||
      restored.hooks?.allowConversationAccess !== before.hooks?.allowConversationAccess ||
      restored.hooks?.allowPromptInjection !== before.hooks?.allowPromptInjection
    )
      throw new OpenClawPluginInstallFailed('OpenClaw publication rollback did not restore its preflight state');
  }

  private async readNativeJson(args: readonly string[]): Promise<unknown> {
    const result = await this.command(args);
    if (result.exitCode !== 0) throw new OpenClawPluginInstallFailed(`${args.join(' ')} failed: ${(result.stderr || result.stdout).trim()}`);
    return JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '');
  }

  private async registrationInstance(): Promise<string | null> {
    return OpenClawRegistrationInstanceSchema.nullable().parse(await this.readNativeJson(['plugins', 'registration', OPENCLAW_PLUGIN_ID]));
  }

  async captureResetInstance(): Promise<string | undefined> {
    const help = await this.command(['plugins', '--help']);
    if (help.exitCode !== 0 || !/^\s+registration\s/mu.test(help.stdout) || !/^\s+uninstall-result\s/mu.test(help.stdout)) return undefined;
    const state = await this.state();
    const instance = await this.registrationInstance();
    if (instance === null && state.installRecord === null) return undefined;
    if (instance === null || !state.exactRegistration || state.installRecord?.['registrationId'] !== instance) {
      throw new OpenClawPluginInstallFailed('OpenClaw registration changed during reset planning');
    }
    return instance;
  }

  async retireResetInstance(instance: string, operationKey: string): Promise<void> {
    const status = async () => {
      const result = uninstallResultSchema.parse(await this.readNativeJson(['plugins', 'uninstall-result', operationKey]));
      if (result === null) return null;
      if (result.operationKey !== operationKey || result.expectedInstance !== instance) {
        throw new OpenClawPluginInstallFailed('OpenClaw native uninstall result differs from the reset intent');
      }
      if (result.status === 'INSTANCE_MISMATCH') throw new OpenClawPluginInstallFailed('OpenClaw native registration instance changed');
      return result.status;
    };
    if ((await status()) !== 'APPLIED') {
      await this.assertNoForeignChannelConfiguration();
      const response = await this.command([
        'plugins',
        'uninstall',
        OPENCLAW_PLUGIN_ID,
        '--keep-files',
        '--force',
        '--expected-instance',
        instance,
        '--operation-key',
        operationKey,
      ]);
      if ((await status()) !== 'APPLIED') {
        const diagnostic = (response.stderr || response.stdout).trim();
        throw new OpenClawPluginInstallFailed(
          response.exitCode === 0 || diagnostic.length === 0 ? 'OpenClaw native uninstall has no completed result' : diagnostic,
        );
      }
    }
    if ((await this.registrationInstance()) !== null) throw new OpenClawPluginInstallFailed('OpenClaw registration reappeared after reset removal');
  }

  async removeRegistration(onRemovalSettled?: () => void): Promise<void> {
    const before = await this.state();
    if (before.registered && !before.exactRegistration) throw new OpenClawPluginInstallFailed('refusing to remove an unverified OpenClaw registration');
    if (before.installRecord !== null) await this.assertNoForeignChannelConfiguration();
    await this.removeHooks(before.hooks);
    if (this.registrationResidue(before).length > 0) await this.requireSuccess(['plugins', 'uninstall', OPENCLAW_PLUGIN_ID, '--force']);
    const after = await this.state();
    const entryPath = `plugins.entries.${OPENCLAW_PLUGIN_ID}`;
    const residue = this.registrationResidue(after);
    if (after.entryPresent && after.configuredEnabled === false && after.hooks === null && residue.length === 1 && residue[0] === entryPath) {
      await this.requireSuccess(['config', 'unset', entryPath]);
    }
    if (this.registrationResidue(await this.state()).length > 0)
      throw new OpenClawPluginInstallFailed('OpenClaw retained its Sapilume plugin registration or hooks');
    onRemovalSettled?.();
  }

  async residue(): Promise<readonly string[]> {
    const files = this.files.capturePluginRootState().presentFiles;
    const identity = this.queryInstallationIdentity() ? [this.installationIdentityDefinition().path] : [];
    const state = await this.state();
    if (state.registered && !state.exactRegistration) throw new OpenClawPluginInstallFailed('existing registration points to another plugin root');
    return Object.freeze([...files, ...identity, ...this.registrationResidue(state)]);
  }

  async uninstall(): Promise<void> {
    try {
      this.files.capturePluginRootState();
      this.queryInstallationIdentity();
      await this.removeRegistration();
      this.removeInstallationIdentity();
      this.removePluginRoot();
      if (this.files.capturePluginRootState().presentFiles.length > 0 || this.queryInstallationIdentity()) {
        throw new OpenClawPluginInstallFailed('uninstall left Sapilume-owned residue');
      }
    } catch (error) {
      if (error instanceof OpenClawPluginInstallFailed) throw error;
      throw new OpenClawPluginInstallFailed(error instanceof Error ? error.message : String(error));
    }
  }
}
