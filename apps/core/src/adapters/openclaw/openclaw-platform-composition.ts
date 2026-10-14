import { join } from 'node:path';
import { OPENCLAW_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/openclaw-connector-extension-contract';
import { windowsCliResolutionInvocation } from '../agent-connector/cli-process-invocation.js';
import type { OpenClawCommandRunner } from './openclaw-cli.js';
import type { OpenClawInstallationProbe, OpenClawPluginProbe } from './openclaw-observation.js';
import type { OpenClawPluginExpectation } from './openclaw-plugin-definition.js';
import { OpenClawInstallationProbe as NativeOpenClawInstallationProbe } from './platform/openclaw-probe.js';
import { OpenClawPublicConfigPluginInstaller } from './openclaw-public-config-plugin-installer.js';
import { OpenClawPublicConfigPluginProbe } from './openclaw-public-config-plugin-probe.js';

export type OpenClawPluginLifecycle = OpenClawPublicConfigPluginInstaller;

export interface OpenClawPlatformComposition {
  readonly lifecycle: OpenClawPluginLifecycle;
  readonly probes: Readonly<{ installation: OpenClawInstallationProbe; plugin: OpenClawPluginProbe }>;
  readonly requireSupportedVersionForDefaultPreference: boolean;
}

function definedOpenClawOptions(input: {
  readonly executable?: string | undefined;
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly runner?: OpenClawCommandRunner | undefined;
  readonly timeoutMs: number;
}): {
  readonly executable?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly runner?: OpenClawCommandRunner;
  readonly timeoutMs: number;
} {
  return {
    ...(input.executable === undefined ? {} : { executable: input.executable }),
    ...(input.environment === undefined ? {} : { environment: input.environment }),
    ...(input.runner === undefined ? {} : { runner: input.runner }),
    timeoutMs: input.timeoutMs,
  };
}

/** The sole platform selection point for OpenClaw platform-specific behavior. */
export function openClawPublicConfigPlatform(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'darwin' || platform === 'win32';
}

export function openClawHistoryProcessPolicy(platform: NodeJS.Platform = process.platform) {
  return {
    platform,
    resolveExecutableInvocation: platform === 'win32' ? windowsCliResolutionInvocation : undefined,
  };
}

export function createOpenClawPlatformComposition(input: {
  readonly bridgePluginPath: string;
  readonly dataDir: string;
  readonly pluginRoot: string;
  readonly installationId: string;
  readonly timeoutMs: number;
  readonly executable?: string | undefined;
  readonly environment?: NodeJS.ProcessEnv | undefined;
  readonly runner?: OpenClawCommandRunner | undefined;
  readonly platform?: NodeJS.Platform | undefined;
}): OpenClawPlatformComposition {
  const expectation: OpenClawPluginExpectation = {
    bridgePluginPath: input.bridgePluginPath,
    dataDir: input.dataDir,
    installationIdPath: join(input.pluginRoot, OPENCLAW_INSTALLATION_ID_FILENAME),
    installationId: input.installationId,
  };
  const options = definedOpenClawOptions(input);
  const platform = input.platform ?? process.platform;
  if (!openClawPublicConfigPlatform(platform)) throw new Error(`OPENCLAW_PLATFORM_UNSUPPORTED:${platform}`);
  return Object.freeze({
    lifecycle: new OpenClawPublicConfigPluginInstaller(expectation, options),
    probes: Object.freeze({
      installation: new NativeOpenClawInstallationProbe(input.timeoutMs, {
        ...options,
        dataDir: input.dataDir,
        pluginRoot: input.pluginRoot,
      }),
      plugin: new OpenClawPublicConfigPluginProbe(expectation, options),
    }),
    requireSupportedVersionForDefaultPreference: true,
  });
}
