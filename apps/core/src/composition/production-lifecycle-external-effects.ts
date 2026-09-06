import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { CLINE_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/cline-connector-extension-contract';
import { ClaudeCodeHookInstaller } from '../adapters/claude-code/claude-code-hook-installer.js';
import { clineInstallationIdForDataDir } from '../adapters/cline/cline-plugin-definition.js';
import { ClinePluginInstaller } from '../adapters/cline/cline-plugin-installer.js';
import type { CodexCliRunner } from '../adapters/codex/codex-cli-process.js';
import { CodexPluginInstaller } from '../adapters/codex/codex-plugin-installer.js';
import type { HermesCliRunner } from '../adapters/hermes/hermes-cli.js';
import { hermesInstallationIdForDataDir } from '../adapters/hermes/hermes-plugin-definition.js';
import { HermesPluginInstaller } from '../adapters/hermes/hermes-plugin-installer.js';
import type { OpenClawCommandRunner } from '../adapters/openclaw/openclaw-cli.js';
import { defaultOpenClawPluginRoot } from '../adapters/openclaw/openclaw-paths.js';
import { createOpenClawPlatformComposition } from '../adapters/openclaw/openclaw-platform-composition.js';
import { openClawInstallationIdForDataDir } from '../adapters/openclaw/openclaw-plugin-definition.js';
import { openCodeInstallationIdForDataDir } from '../adapters/opencode/opencode-plugin-definition.js';
import { OpenCodePluginInstaller } from '../adapters/opencode/opencode-plugin-installer.js';
import { canonicalJsonScj1 } from '../support/canonical-json.js';
import type { InstallLayout } from './install-layout.js';
import {
  type LifecycleExternalEffect,
  type LifecycleExternalEffectCleanupState,
  type LifecycleExternalEffectContext,
  type LifecycleExternalEffectNativeOwner,
  LifecycleExternalEffectRegistry,
} from './lifecycle-external-effects.js';

const invalid = (detail: string): Error => new Error(`PRODUCTION_LIFECYCLE_EXTERNAL_EFFECT_INVALID: ${detail}`);
const digest = (value: unknown): string => `sha256:${createHash('sha256').update(canonicalJsonScj1(value, invalid), 'utf8').digest('hex')}`;

interface EffectDefinition {
  readonly effect: LifecycleExternalEffect;
  readonly apply: () => void | Promise<void>;
  readonly query: () => boolean | LifecycleExternalEffectCleanupState | Promise<boolean | LifecycleExternalEffectCleanupState>;
  readonly remove: () => void | Promise<void>;
  readonly removeRetired?: (() => void | Promise<void>) | undefined;
}

function owner(
  kind: LifecycleExternalEffect['kind'],
  define: (context: LifecycleExternalEffectContext) => EffectDefinition,
  supportsRetiredCleanup = false,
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
      return cleanupState(await definition.query());
    },
    remove: async (expected: LifecycleExternalEffect, context: LifecycleExternalEffectContext) => {
      await exact(expected, context).remove();
    },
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

/** The one production registry for all 14 Agent-owned native effects. */
export function createProductionLifecycleExternalEffects(input: {
  readonly layout: InstallLayout;
  readonly codexRunner: CodexCliRunner;
  readonly hermesRunner?: HermesCliRunner | undefined;
  readonly openClawRunner?: OpenClawCommandRunner | undefined;
  readonly cliTimeoutMs: number;
  readonly surface?: 'managed' | 'legacy' | undefined;
}): LifecycleExternalEffectRegistry {
  const legacy = input.surface === 'legacy';
  const legacyAssets = {
    'codex-marketplace': input.layout.templatesDir,
    'codex-connector/main.js': input.layout.bridgeMainPath,
    'claude-code-connector/main.js': input.layout.claudeCodeBridgeMainPath,
    'opencode-connector/plugin.js': input.layout.openCodeBridgePluginPath,
    'hermes-connector/main.js': input.layout.hermesBridgeMainPath,
    'cline-connector/plugin.js': input.layout.clineBridgePluginPath,
    'openclaw-connector/plugin.js': input.layout.openClawBridgePluginPath,
  } as const;
  const asset = (relative: keyof typeof legacyAssets): string =>
    legacy ? legacyAssets[relative] : join(input.layout.externalAssetsRoot, ...relative.split('/'));
  const codexMarketplace = legacy ? join(input.layout.dataDir, 'codex-marketplace') : join(input.layout.controlRoot, 'codex-marketplace');
  const nodePath = legacy ? input.layout.nodePath : input.layout.stableRuntimeEntrypointPath;
  // New bridges consume only the lifecycle-owned runtime/diagnostics root.
  // The active data generation remains Core-private and is never a discovery fallback.
  const effectDataDir = (_context: LifecycleExternalEffectContext): string => (legacy ? input.layout.dataDir : join(input.layout.controlRoot, 'runtime'));
  const codex = () =>
    new CodexPluginInstaller(
      {
        templatesDir: asset('codex-marketplace'),
        nodePath,
        bridgeMainPath: asset('codex-connector/main.js'),
      },
      input.codexRunner,
    );
  const claude = () =>
    new ClaudeCodeHookInstaller(input.layout.claudeCodeHome, {
      nodePath,
      bridgeMainPath: asset('claude-code-connector/main.js'),
    });
  const openCode = (context: LifecycleExternalEffectContext) =>
    new OpenCodePluginInstaller(input.layout.openCodeConfigDir, {
      bridgePluginPath: asset('opencode-connector/plugin.js'),
      installationIdPath: join(input.layout.openCodeConfigDir, 'plugins', 'sapilume-installation-id'),
      installationId: legacy ? openCodeInstallationIdForDataDir(input.layout.dataDir) : context.installationId,
    });
  const hermes = (context: LifecycleExternalEffectContext) =>
    new HermesPluginInstaller(
      input.layout.hermesHome,
      {
        nodePath,
        bridgeMainPath: asset('hermes-connector/main.js'),
        dataDir: effectDataDir(context),
        installationIdPath: join(input.layout.hermesHome, 'plugins', 'sapilume', 'sapilume-installation-id'),
        installationId: legacy ? hermesInstallationIdForDataDir(input.layout.dataDir) : context.installationId,
      },
      { runner: input.hermesRunner, timeoutMs: input.cliTimeoutMs },
    );
  const cline = (context: LifecycleExternalEffectContext) =>
    new ClinePluginInstaller(join(input.layout.clineHome, 'plugins'), {
      bridgePluginPath: asset('cline-connector/plugin.js'),
      dataDir: effectDataDir(context),
      installationIdPath: join(input.layout.clineHome, 'plugins', CLINE_INSTALLATION_ID_FILENAME),
      installationId: legacy ? clineInstallationIdForDataDir(input.layout.dataDir) : context.installationId,
    });
  const openClaw = (context: LifecycleExternalEffectContext) =>
    createOpenClawPlatformComposition({
      bridgePluginPath: asset('openclaw-connector/plugin.js'),
      dataDir: effectDataDir(context),
      pluginRoot: legacy ? defaultOpenClawPluginRoot(input.layout.dataDir) : join(input.layout.controlRoot, 'openclaw-plugin'),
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
      () => {
        const adapter = codex();
        const definition = adapter.marketplaceDefinition(codexMarketplace);
        return {
          effect: effect('codex-marketplace', definition.objectRef, definition),
          apply: () => adapter.applyMarketplace(input.layout.codexHome, codexMarketplace),
          query: () => adapter.queryMarketplace(input.layout.codexHome, codexMarketplace),
          remove: () => adapter.removeMarketplace(input.layout.codexHome, codexMarketplace),
          removeRetired: () => adapter.removeRetiredMarketplace(input.layout.codexHome, codexMarketplace),
        };
      },
      true,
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
          remove: () => adapter.removePlugin(input.layout.codexHome),
          removeRetired: () => adapter.removeRetiredPlugin(input.layout.codexHome),
        };
      },
      true,
    ),
    owner('claude-code-hooks', () => {
      const adapter = claude();
      const definition = adapter.hookDefinition();
      return {
        effect: effect('claude-code-hooks', definition.path, definition),
        apply: () => adapter.applyHooks(),
        query: () => adapter.queryHooks(),
        remove: () => adapter.removeHooks(),
      };
    }),
    owner('claude-code-installation-identity', (context) => {
      const adapter = claude();
      const definition = adapter.installationIdentityDefinition(context.installationId);
      return {
        effect: effect('claude-code-installation-identity', definition.path, definition),
        apply: () => adapter.applyInstallationIdentity(context.installationId),
        query: () => adapter.queryInstallationIdentity(context.installationId),
        remove: () => adapter.removeInstallationIdentity(context.installationId),
      };
    }),
    owner('opencode-plugin', (context) => {
      const adapter = openCode(context);
      const definition = adapter.pluginDefinition();
      return {
        effect: effect('opencode-plugin', definition.path, definition),
        apply: () => adapter.applyPluginDefinition(),
        query: () => adapter.queryPluginDefinition(),
        remove: () => adapter.removePluginDefinition(),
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
      };
    }),
    owner('hermes-plugin', (context) => {
      const adapter = hermes(context);
      const definition = adapter.pluginDefinition();
      return {
        effect: effect('hermes-plugin', definition.objectRef, definition),
        apply: () => adapter.applyPluginDefinition(),
        query: () => adapter.queryPluginDefinition(),
        remove: () => adapter.removePluginDefinition(),
      };
    }),
    owner('hermes-installation-identity', (context) => {
      const adapter = hermes(context);
      const definition = adapter.installationIdentityDefinition();
      return {
        effect: effect('hermes-installation-identity', definition.path, definition),
        apply: () => adapter.applyInstallationIdentity(),
        query: () => adapter.queryInstallationIdentity(),
        remove: () => adapter.removeInstallationIdentity(),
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
      };
    }),
    owner('openclaw-plugin-root', (context) => {
      const adapter = openClaw(context);
      const definition = adapter.pluginRootDefinition();
      return {
        effect: effect('openclaw-plugin-root', definition.objectRef, definition),
        apply: () => adapter.applyPluginRoot(),
        query: () => adapter.queryPluginRoot(),
        remove: () => adapter.removePluginRoot(),
      };
    }),
    owner('openclaw-plugin-registration', (context) => {
      const adapter = openClaw(context);
      const definition = adapter.registrationDefinition();
      return {
        effect: effect('openclaw-plugin-registration', definition.objectRef, definition),
        apply: () => adapter.applyRegistration(),
        query: () => adapter.queryRegistration(),
        remove: () => adapter.removeRegistration(),
      };
    }),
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
