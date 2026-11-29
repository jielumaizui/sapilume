import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { NativeUnlinkIntent } from '@sapilume/agent-connector-bridge/secure-native-files';
import { ClaudeCodeHookInstaller } from '../adapters/claude-code/claude-code-hook-installer.js';
import { clineInstallationIdForDataDir } from '../adapters/cline/cline-plugin-definition.js';
import { ClinePluginInstaller } from '../adapters/cline/cline-plugin-installer.js';
import type { CodexCliRunner } from '../adapters/codex/codex-cli-process.js';
import type { CodexMarketplaceConfigurationRestorer } from '../adapters/codex/codex-marketplace-configuration.js';
import { createCodexPlatformPolicy } from '../adapters/codex/codex-platform-policy.js';
import { type CodexPluginConfigurationRestorer, CodexPluginInstaller } from '../adapters/codex/codex-plugin-installer.js';
import type { HermesCliRunner } from '../adapters/hermes/hermes-cli.js';
import { hermesInstallationIdForDataDir } from '../adapters/hermes/hermes-plugin-definition.js';
import { HermesPluginInstaller } from '../adapters/hermes/hermes-plugin-installer.js';
import type { OpenClawCommandRunner } from '../adapters/openclaw/openclaw-cli.js';
import { defaultOpenClawPluginRoot } from '../adapters/openclaw/openclaw-paths.js';
import { createOpenClawPlatformComposition, openClawPublicConfigPlatform } from '../adapters/openclaw/openclaw-platform-composition.js';
import { openClawInstallationIdForDataDir } from '../adapters/openclaw/openclaw-plugin-definition.js';
import { openCodeInstallationIdForDataDir } from '../adapters/opencode/opencode-plugin-definition.js';
import { OpenCodePluginInstaller } from '../adapters/opencode/opencode-plugin-installer.js';
import { WorkBuddyInstaller } from '../adapters/workbuddy/workbuddy-installation.js';
import { canonicalJsonScj1, parseCanonicalJsonScj1 } from '../support/canonical-json.js';
import { observeNativeFileDefinition, replaceNativeFileDefinition } from '../support/native-definition-files.js';
import { type InstallLayout, managedAgentPaths } from './install-layout.js';
import {
  type LifecycleExternalEffect,
  type LifecycleExternalEffectCleanupState,
  type LifecycleExternalEffectContext,
  type LifecycleExternalEffectNativeOwner,
  LifecycleExternalEffectRegistry,
  type NativeResetRegistration,
} from './lifecycle-external-effects.js';
import { defaultWorkBuddyBridgeMainPath } from './paths.js';

const invalid = (detail: string): Error => new Error(`PRODUCTION_LIFECYCLE_EXTERNAL_EFFECT_INVALID: ${detail}`);
const digest = (value: unknown): string => `sha256:${createHash('sha256').update(canonicalJsonScj1(value, invalid), 'utf8').digest('hex')}`;

interface EffectDefinition {
  readonly effect: LifecycleExternalEffect;
  readonly apply: () => void | Promise<void>;
  readonly query: () => boolean | LifecycleExternalEffectCleanupState | Promise<boolean | LifecycleExternalEffectCleanupState>;
  readonly queryCleanupState?: (() => LifecycleExternalEffectCleanupState | Promise<LifecycleExternalEffectCleanupState>) | undefined;
  readonly captureState?: (() => Promise<string>) | undefined;
  readonly restoreState?: ((beforeState: string) => Promise<void>) | undefined;
  readonly refresh?: {
    readonly observe: () => { readonly definition: unknown; readonly state?: unknown } | Promise<{ readonly definition: unknown; readonly state?: unknown }>;
    readonly apply: (snapshot: { readonly definition: unknown; readonly state?: unknown }) => void | Promise<void>;
  };
  readonly remove: (onRemovalSettled?: () => void) => void | Promise<void>;
  readonly resetRegistration?: NativeResetRegistration;
  readonly removeWithNativeIntent?: (intent: NativeUnlinkIntent) => void;
  readonly removeRetired?: (() => void | Promise<void>) | undefined;
}

function owner(
  kind: LifecycleExternalEffect['kind'],
  define: (context: LifecycleExternalEffectContext) => EffectDefinition,
  supportsRetiredCleanup = false,
  supportsNativePrestate = false,
): LifecycleExternalEffectNativeOwner {
  const cleanupState = (observed: boolean | LifecycleExternalEffectCleanupState): LifecycleExternalEffectCleanupState =>
    typeof observed === 'boolean' ? (observed ? 'EXACT' : 'ABSENT') : observed;
  const exact = (expected: LifecycleExternalEffect, context: LifecycleExternalEffectContext): EffectDefinition => {
    const definition = define(context);
    if (expected.kind !== kind || expected.objectRef !== definition.effect.objectRef || expected.definitionDigest !== definition.effect.definitionDigest) {
      throw invalid(`${kind} artifact differs from the current native definition`);
    }
    return definition;
  };
  return Object.freeze({
    kind,
    captureRefresh: async (previous: LifecycleExternalEffect, context: LifecycleExternalEffectContext) => {
      const current = define(context);
      if (previous.kind !== kind || previous.objectRef !== current.effect.objectRef || current.refresh === undefined)
        throw invalid('native refresh identity differs');
      const snapshot = await current.refresh.observe();
      if (digest(snapshot.definition) !== previous.definitionDigest) throw invalid('observed old native definition differs from its receipt');
      return canonicalJsonScj1(snapshot, invalid);
    },
    applyRefresh: async (
      replacement: { before: LifecycleExternalEffect; after: LifecycleExternalEffect; beforeState: string },
      context: LifecycleExternalEffectContext,
    ) => {
      const current = exact(replacement.after, context);
      if (replacement.before.kind !== kind || replacement.before.objectRef !== current.effect.objectRef || current.refresh === undefined)
        throw invalid('native refresh identity differs');
      const snapshot = parseCanonicalJsonScj1(replacement.beforeState, invalid, { maximumBytes: 4 * 1024 * 1024 }) as { definition: unknown; state?: unknown };
      if (snapshot === null || typeof snapshot !== 'object' || digest(snapshot.definition) !== replacement.before.definitionDigest)
        throw invalid('recorded old native definition differs from its receipt');
      await current.refresh.apply(snapshot);
    },
    plan: (context: LifecycleExternalEffectContext) => Promise.resolve(define(context).effect),
    apply: async (expected: LifecycleExternalEffect, context: LifecycleExternalEffectContext) => {
      await exact(expected, context).apply();
    },
    query: async (objectRef: string, context: LifecycleExternalEffectContext) => {
      const definition = define(context);
      if (objectRef !== definition.effect.objectRef) throw invalid(`${kind} object ref differs`);
      return cleanupState(await definition.query()) === 'EXACT' ? definition.effect : null;
    },
    queryCleanupState: async (objectRef: string, context: LifecycleExternalEffectContext) => {
      const definition = define(context);
      if (objectRef !== definition.effect.objectRef) throw invalid(`${kind} object ref differs`);
      return definition.queryCleanupState === undefined ? cleanupState(await definition.query()) : definition.queryCleanupState();
    },
    remove: async (expected: LifecycleExternalEffect, context: LifecycleExternalEffectContext, onRemovalSettled?: () => void) => {
      await exact(expected, context).remove(onRemovalSettled);
    },
    resetRegistration: (expected: LifecycleExternalEffect, context: LifecycleExternalEffectContext) => exact(expected, context).resetRegistration ?? null,
    prepareRemovalWithNativeIntent: (expected: LifecycleExternalEffect, context: LifecycleExternalEffectContext) =>
      exact(expected, context).removeWithNativeIntent ?? null,
    ...(supportsNativePrestate
      ? {
          captureState: async (expected: LifecycleExternalEffect, context: LifecycleExternalEffectContext) => {
            const definition = exact(expected, context);
            if (definition.captureState === undefined) throw invalid(`${kind} native prestate owner is absent`);
            return definition.captureState();
          },
          restoreState: async (expected: LifecycleExternalEffect, beforeState: string, context: LifecycleExternalEffectContext) => {
            const definition = exact(expected, context);
            if (definition.restoreState === undefined) throw invalid(`${kind} native prestate owner is absent`);
            await definition.restoreState(beforeState);
          },
        }
      : {}),
    ...(supportsRetiredCleanup
      ? {
          removeRetired: async (expected: LifecycleExternalEffect, context: LifecycleExternalEffectContext) => {
            const definition = exact(expected, context);
            if (definition.removeRetired === undefined) throw invalid(`${kind} retired cleanup definition is absent`);
            await definition.removeRetired();
          },
        }
      : {}),
  });
}

/** The one production registry for Agent-owned native effects. */
export function createProductionLifecycleExternalEffects(input: {
  readonly layout: InstallLayout;
  readonly codexRunner: CodexCliRunner;
  readonly codexPluginConfigurationRestorer?: CodexPluginConfigurationRestorer | undefined;
  readonly codexMarketplaceConfigurationRestorer?: CodexMarketplaceConfigurationRestorer | undefined;
  readonly hermesRunner?: HermesCliRunner | undefined;
  readonly openClawRunner?: OpenClawCommandRunner | undefined;
  readonly cliTimeoutMs: number;
  readonly surface?: 'managed' | 'legacy' | undefined;
}): LifecycleExternalEffectRegistry {
  const legacy = input.surface === 'legacy';
  const usesOpenClawPublicConfig = openClawPublicConfigPlatform();
  const managed = managedAgentPaths(input.layout);
  const legacyAssets = {
    'codex-marketplace': input.layout.templatesDir,
    'codex-connector/main.js': input.layout.bridgeMainPath,
    'claude-code-connector/main.js': input.layout.claudeCodeBridgeMainPath,
    'workbuddy-connector/main.js': defaultWorkBuddyBridgeMainPath,
    'opencode-connector/plugin.js': input.layout.openCodeBridgePluginPath,
    'hermes-connector/main.js': input.layout.hermesBridgeMainPath,
    'cline-connector/plugin.js': input.layout.clineBridgePluginPath,
    'openclaw-connector/plugin.js': input.layout.openClawBridgePluginPath,
  } as const;
  const asset = (relative: keyof typeof legacyAssets): string => (legacy ? legacyAssets[relative] : managed.assets[relative]);
  const codexMarketplace = legacy ? join(input.layout.dataDir, 'codex-marketplace') : managed.codexMarketplace;
  const nodePath = legacy ? input.layout.nodePath : managed.nodePath;
  // New bridges consume only the lifecycle-owned runtime/diagnostics root.
  // The active data generation remains Core-private and is never a discovery fallback.
  const effectDataDir = (_context: LifecycleExternalEffectContext): string => (legacy ? input.layout.dataDir : managed.dataDir);
  const codex = (context?: LifecycleExternalEffectContext) =>
    new CodexPluginInstaller(
      {
        templatesDir: context?.nativeAssetsSourceRoot === undefined ? asset('codex-marketplace') : join(context.nativeAssetsSourceRoot, 'codex-marketplace'),
        nodePath,
        bridgeMainPath: asset('codex-connector/main.js'),
      },
      input.codexRunner,
      createCodexPlatformPolicy(),
      input.codexPluginConfigurationRestorer,
      input.codexMarketplaceConfigurationRestorer,
    );
  const workBuddy = (context: LifecycleExternalEffectContext) =>
    new WorkBuddyInstaller({
      profileRoot: join(input.layout.homeDir, '.workbuddy'),
      nodePath,
      bridgeMainPath: asset('workbuddy-connector/main.js'),
      dataDir: effectDataDir(context),
    });
  const claude = () =>
    new ClaudeCodeHookInstaller(input.layout.claudeCodeHome, {
      nodePath,
      bridgeMainPath: asset('claude-code-connector/main.js'),
    });
  const openCode = (context: LifecycleExternalEffectContext) =>
    new OpenCodePluginInstaller(input.layout.openCodeConfigDir, {
      bridgePluginPath: asset('opencode-connector/plugin.js'),
      dataDir: effectDataDir(context),
      installationIdPath:
        !legacy && process.platform === 'win32'
          ? managed.openCodeInstallationIdPath
          : join(input.layout.openCodeConfigDir, 'plugins', 'sapilume-installation-id'),
      installationId: legacy ? openCodeInstallationIdForDataDir(input.layout.dataDir) : context.installationId,
    });
  const hermes = (context: LifecycleExternalEffectContext) =>
    new HermesPluginInstaller(
      input.layout.hermesHome,
      {
        nodePath,
        bridgeMainPath: asset('hermes-connector/main.js'),
        dataDir: effectDataDir(context),
        installationIdPath:
          !legacy && process.platform === 'win32'
            ? managed.hermesInstallationIdPath
            : join(input.layout.hermesHome, 'plugins', 'sapilume', 'sapilume-installation-id'),
        installationId: legacy ? hermesInstallationIdForDataDir(input.layout.dataDir) : context.installationId,
      },
      { runner: input.hermesRunner, timeoutMs: input.cliTimeoutMs },
    );
  const cline = (context: LifecycleExternalEffectContext) =>
    new ClinePluginInstaller(managed.clinePluginDir, {
      bridgePluginPath: asset('cline-connector/plugin.js'),
      dataDir: effectDataDir(context),
      installationIdPath: managed.clineInstallationIdPath,
      installationId: legacy ? clineInstallationIdForDataDir(input.layout.dataDir) : context.installationId,
    });
  const openClaw = (context: LifecycleExternalEffectContext) =>
    createOpenClawPlatformComposition({
      bridgePluginPath: asset('openclaw-connector/plugin.js'),
      dataDir: effectDataDir(context),
      pluginRoot: legacy ? defaultOpenClawPluginRoot(input.layout.dataDir) : managed.openClawPluginRoot,
      installationId: legacy ? openClawInstallationIdForDataDir(input.layout.dataDir) : context.installationId,
      environment: {
        ...process.env,
        OPENCLAW_STATE_DIR: input.layout.openClawStateDir,
        OPENCLAW_CONFIG_PATH: input.layout.openClawConfigPath,
      },
      timeoutMs: input.cliTimeoutMs,
      ...(input.openClawRunner === undefined ? {} : { runner: input.openClawRunner }),
    }).lifecycle;
  const effect = (kind: LifecycleExternalEffect['kind'], objectRef: string, definition: unknown): LifecycleExternalEffect =>
    Object.freeze({ kind, objectRef, definitionDigest: digest(definition) });

  return new LifecycleExternalEffectRegistry([
    owner(
      'codex-marketplace',
      (context) => {
        const adapter = codex(context);
        const definition = adapter.marketplaceDefinition(codexMarketplace);
        return {
          effect: effect('codex-marketplace', definition.objectRef, definition),
          refresh: {
            observe: () => ({ definition: observeNativeFileDefinition(definition) }),
            apply: ({ definition: before }) => adapter.refreshMarketplaceDefinition(input.layout.codexHome, codexMarketplace, before),
          },
          apply: () => adapter.applyMarketplace(input.layout.codexHome, codexMarketplace),
          query: () => adapter.queryMarketplace(input.layout.codexHome, codexMarketplace),
          ...(process.platform === 'win32'
            ? {
                queryCleanupState: () => adapter.queryMarketplaceCleanupState(input.layout.codexHome, codexMarketplace),
                captureState: () => adapter.captureMarketplaceState(input.layout.codexHome, codexMarketplace),
                restoreState: (beforeState: string) => adapter.restoreMarketplaceState(input.layout.codexHome, codexMarketplace, beforeState),
              }
            : {}),
          remove: (onRemovalSettled) => adapter.removeMarketplace(input.layout.codexHome, codexMarketplace, onRemovalSettled),
          ...(!legacy && process.platform === 'darwin'
            ? { resetRegistration: adapter.marketplaceResetRegistration(input.layout.codexHome, codexMarketplace) }
            : {}),
          removeRetired: () => adapter.removeRetiredMarketplace(input.layout.codexHome, codexMarketplace),
        };
      },
      true,
      process.platform === 'win32',
    ),
    owner(
      'codex-plugin',
      () => {
        const adapter = codex();
        const definition = adapter.pluginDefinition();
        return {
          effect: effect('codex-plugin', definition.objectRef, definition),
          apply: () => adapter.applyPlugin(input.layout.codexHome),
          query: () => adapter.queryPlugin(input.layout.codexHome),
          ...(process.platform === 'win32'
            ? {
                queryCleanupState: () => adapter.queryPluginCleanupState(input.layout.codexHome),
                captureState: () => adapter.capturePluginState(input.layout.codexHome),
                restoreState: (beforeState: string) => adapter.restorePluginState(input.layout.codexHome, beforeState),
              }
            : {}),
          remove: (onRemovalSettled) => adapter.removePlugin(input.layout.codexHome, onRemovalSettled),
          ...(!legacy && process.platform === 'darwin' ? { resetRegistration: adapter.pluginResetRegistration(input.layout.codexHome) } : {}),
          removeRetired: () => adapter.removePlugin(input.layout.codexHome),
        };
      },
      true,
      process.platform === 'win32',
    ),
    owner(
      'claude-code-hooks',
      () => {
        const adapter = claude();
        const definition = adapter.hookDefinition();
        return {
          effect: effect('claude-code-hooks', definition.path, definition),
          refresh: { observe: () => adapter.observeHookRefresh(), apply: ({ state }) => adapter.applyHookRefresh(state) },
          apply: () => adapter.applyHooks(),
          query: () => adapter.queryHooks(),
          remove: () => adapter.removeHooks(),
          ...(process.platform === 'win32'
            ? {
                captureState: () => adapter.captureHooksState(),
                restoreState: (beforeState: string) => adapter.restoreHooksState(beforeState),
              }
            : {}),
        };
      },
      false,
      process.platform === 'win32',
    ),
    owner('claude-code-installation-identity', (context) => {
      const adapter = claude();
      const definition = adapter.installationIdentityDefinition(context.installationId);
      return {
        effect: effect('claude-code-installation-identity', definition.path, definition),
        apply: () => adapter.applyInstallationIdentity(context.installationId),
        query: () => adapter.queryInstallationIdentity(context.installationId),
        remove: () => adapter.removeInstallationIdentity(context.installationId),
        ...(process.platform === 'darwin'
          ? { removeWithNativeIntent: (intent: NativeUnlinkIntent) => adapter.removeInstallationIdentity(context.installationId, intent) }
          : {}),
      };
    }),
    ...(process.platform === 'darwin' || process.platform === 'win32'
      ? [
          owner(
            'workbuddy-hooks',
            (context) => {
              const adapter = workBuddy(context);
              const definition = adapter.hookDefinition();
              return {
                effect: effect('workbuddy-hooks', definition.path, definition),
                apply: () => adapter.applyHooks(),
                query: () => adapter.queryHooks(),
                remove: () => adapter.removeHooks(),
                captureState: () => adapter.captureHooksState(),
                restoreState: (beforeState: string) => adapter.restoreHooksState(beforeState),
                refresh: { observe: () => adapter.observeHookRefresh(), apply: ({ state }) => adapter.applyHookRefresh(state) },
              };
            },
            false,
            true,
          ),
          owner('workbuddy-installation-identity', (context) => {
            const adapter = workBuddy(context);
            const definition = adapter.installationIdentityDefinition(context.installationId);
            return {
              effect: effect('workbuddy-installation-identity', definition.path, definition),
              apply: () => adapter.applyInstallationIdentity(context.installationId),
              query: () => adapter.queryInstallationIdentity(context.installationId),
              remove: () => adapter.removeInstallationIdentity(context.installationId),
              ...(process.platform === 'darwin'
                ? { removeWithNativeIntent: (intent: NativeUnlinkIntent) => adapter.removeInstallationIdentity(context.installationId, intent) }
                : {}),
            };
          }),
          owner(
            'workbuddy-mcp',
            (context) => {
              const adapter = workBuddy(context);
              const definition = adapter.mcpDefinition();
              return {
                effect: effect('workbuddy-mcp', definition.path, definition),
                apply: () => adapter.applyMcp(),
                query: () => adapter.queryMcp(),
                queryCleanupState: () => adapter.queryMcp(),
                remove: () => adapter.removeMcp(),
                captureState: () => adapter.captureMcpState(),
                restoreState: (beforeState: string) => adapter.restoreMcpState(beforeState),
                refresh: { observe: () => adapter.observeMcpRefresh(), apply: ({ state }) => adapter.applyMcpRefresh(state) },
              };
            },
            false,
            true,
          ),
        ]
      : []),
    owner('opencode-plugin', (context) => {
      const adapter = openCode(context);
      const definition = adapter.pluginDefinition();
      return {
        effect: effect('opencode-plugin', definition.path, definition),
        refresh: {
          observe: () => ({ definition: observeNativeFileDefinition(definition) }),
          apply: ({ definition: before }) => replaceNativeFileDefinition(before, definition),
        },
        apply: () => adapter.applyPluginDefinition(),
        query: () => adapter.queryPluginDefinition(),
        remove: () => adapter.removePluginDefinition(),
        ...(process.platform === 'darwin' ? { removeWithNativeIntent: (intent: NativeUnlinkIntent) => adapter.removePluginDefinition(intent) } : {}),
      };
    }),
    owner('opencode-installation-identity', (context) => {
      const adapter = openCode(context);
      const definition = adapter.installationIdentityDefinition();
      return {
        effect: effect('opencode-installation-identity', definition.path, definition),
        apply: () => adapter.applyInstallationIdentity(),
        query: () => adapter.queryInstallationIdentity(),
        remove: () => adapter.removeInstallationIdentity(),
        ...(process.platform === 'darwin' ? { removeWithNativeIntent: (intent: NativeUnlinkIntent) => adapter.removeInstallationIdentity(intent) } : {}),
      };
    }),
    owner(
      'hermes-plugin',
      (context) => {
        const adapter = hermes(context);
        const definition = adapter.pluginDefinition();
        return {
          effect: effect('hermes-plugin', definition.objectRef, definition),
          refresh: {
            observe: () => ({ definition: observeNativeFileDefinition(definition) }),
            apply: async ({ definition: before }) => {
              replaceNativeFileDefinition(before, definition);
              await adapter.applyPluginDefinition();
            },
          },
          apply: () => adapter.applyPluginDefinition(),
          query: () => adapter.queryPluginDefinition(),
          ...(process.platform === 'win32'
            ? {
                queryCleanupState: () => adapter.queryPluginCleanupState(),
                captureState: () => adapter.capturePluginState(),
                restoreState: (beforeState: string) => adapter.restorePluginState(beforeState),
              }
            : {}),
          ...(!legacy && process.platform === 'darwin'
            ? {
                resetRegistration: {
                  kind: 'hermes',
                  capture: () => adapter.captureResetInstance(),
                  retire: (instance, operationKey) => adapter.retireResetInstance(instance, operationKey),
                },
              }
            : {}),
          remove: () => adapter.removePluginDefinition(),
        };
      },
      false,
      process.platform === 'win32',
    ),
    owner('hermes-installation-identity', (context) => {
      const adapter = hermes(context);
      const definition = adapter.installationIdentityDefinition();
      return {
        effect: effect('hermes-installation-identity', definition.path, definition),
        apply: () => adapter.applyInstallationIdentity(),
        query: () => adapter.queryInstallationIdentity(),
        remove: () => adapter.removeInstallationIdentity(),
        ...(process.platform === 'darwin' ? { removeWithNativeIntent: (intent: NativeUnlinkIntent) => adapter.removeInstallationIdentity(intent) } : {}),
      };
    }),
    owner('cline-plugin', (context) => {
      const adapter = cline(context);
      const definition = adapter.pluginDefinition();
      return {
        effect: effect('cline-plugin', definition.path, definition),
        apply: () => adapter.applyPluginDefinition(),
        query: () => adapter.queryPluginDefinition(),
        remove: () => adapter.removePluginDefinition(),
        ...(process.platform === 'darwin' ? { removeWithNativeIntent: (intent: NativeUnlinkIntent) => adapter.removePluginDefinition(intent) } : {}),
      };
    }),
    owner('cline-session-shutdown-hook', (context) => {
      const adapter = cline(context);
      const definition = adapter.sessionShutdownHookDefinition();
      return {
        effect: effect('cline-session-shutdown-hook', definition.path, definition),
        apply: () => adapter.applySessionShutdownHook(),
        query: () => adapter.querySessionShutdownHook(),
        remove: () => adapter.removeSessionShutdownHook(),
        ...(process.platform === 'darwin' ? { removeWithNativeIntent: (intent: NativeUnlinkIntent) => adapter.removeSessionShutdownHook(intent) } : {}),
      };
    }),
    owner('cline-installation-identity', (context) => {
      const adapter = cline(context);
      const definition = adapter.installationIdentityDefinition();
      return {
        effect: effect('cline-installation-identity', definition.path, definition),
        apply: () => adapter.applyInstallationIdentity(),
        query: () => adapter.queryInstallationIdentity(),
        remove: () => adapter.removeInstallationIdentity(),
        ...(process.platform === 'darwin' ? { removeWithNativeIntent: (intent: NativeUnlinkIntent) => adapter.removeInstallationIdentity(intent) } : {}),
      };
    }),
    owner(
      'openclaw-plugin-root',
      (context) => {
        const adapter = openClaw(context);
        const definition = adapter.pluginRootDefinition();
        return {
          effect: effect('openclaw-plugin-root', definition.objectRef, definition),
          apply: () => adapter.applyPluginRoot(),
          query: () => adapter.queryPluginRoot(),
          ...(usesOpenClawPublicConfig
            ? {
                queryCleanupState: (): LifecycleExternalEffectCleanupState => {
                  const count = adapter.capturePluginRootState().presentFiles.length;
                  return count === 0 ? 'ABSENT' : count === definition.files.length ? 'EXACT' : 'PARTIAL_CONFLICT';
                },
                captureState: async () => canonicalJsonScj1(adapter.capturePluginRootState(), invalid),
                restoreState: async (beforeState: string) => adapter.restorePluginRootState(JSON.parse(beforeState)),
              }
            : {}),
          remove: () => adapter.removePluginRoot(),
        };
      },
      false,
      usesOpenClawPublicConfig,
    ),
    owner(
      'openclaw-plugin-registration',
      (context) => {
        const adapter = openClaw(context);
        const definition = adapter.registrationDefinition();
        return {
          effect: effect('openclaw-plugin-registration', definition.objectRef, definition),
          apply: () => adapter.applyRegistration(),
          query: () => adapter.queryRegistrationCleanupState(),
          remove: (onRemovalSettled) => adapter.removeRegistration(onRemovalSettled),
          ...(!legacy && usesOpenClawPublicConfig
            ? {
                resetRegistration: {
                  kind: 'openclaw',
                  capture: () => adapter.captureResetInstance(),
                  retire: (instance, operationKey) => adapter.retireResetInstance(instance, operationKey),
                },
              }
            : {}),
          ...(usesOpenClawPublicConfig
            ? {
                captureState: async () => {
                  return canonicalJsonScj1(await adapter.captureRegistrationState(), invalid);
                },
                restoreState: async (beforeState: string) => {
                  await adapter.restoreRegistrationState(JSON.parse(beforeState));
                },
              }
            : {}),
        };
      },
      false,
      usesOpenClawPublicConfig,
    ),
    owner('openclaw-installation-identity', (context) => {
      const adapter = openClaw(context);
      const definition = adapter.installationIdentityDefinition();
      return {
        effect: effect('openclaw-installation-identity', definition.path, definition),
        apply: () => adapter.applyInstallationIdentity(),
        query: () => adapter.queryInstallationIdentity(),
        remove: () => adapter.removeInstallationIdentity(),
      };
    }),
  ]);
}
