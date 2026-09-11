import { join } from 'node:path';
import { OPENCLAW_INSTALLATION_ID_FILENAME } from '@sapilume/contracts/openclaw-connector-extension-contract';
import type { OpenClawCommandRunner } from './openclaw-cli.js';
import type { OpenClawInstallationProbe, OpenClawPluginProbe } from './openclaw-observation.js';
import type { OpenClawPluginExpectation } from './openclaw-plugin-definition.js';
import { OpenClawPluginInstaller } from './openclaw-plugin-installer.js';
import { FileOpenClawPluginProbe } from './openclaw-plugin-probe.js';
import { OpenClawInstallationProbe as NativeOpenClawInstallationProbe } from './platform/openclaw-probe.js';
import { WindowsOpenClawPluginInstaller } from './windows-openclaw-plugin-installer.js';
import { WindowsOpenClawPluginProbe } from './windows-openclaw-plugin-probe.js';

export type OpenClawPluginLifecycle = OpenClawPluginInstaller | WindowsOpenClawPluginInstaller;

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
export function openClawWindowsPlatform(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32';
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
  const windows = openClawWindowsPlatform(input.platform);
  return Object.freeze({
    lifecycle: windows ? new WindowsOpenClawPluginInstaller(expectation, options) : new OpenClawPluginInstaller(expectation, options),
    probes: Object.freeze({
      installation: new NativeOpenClawInstallationProbe(input.timeoutMs, {
        ...options,
        dataDir: input.dataDir,
        pluginRoot: input.pluginRoot,
      }),
      plugin: windows ? new WindowsOpenClawPluginProbe(expectation, options) : new FileOpenClawPluginProbe(expectation, options),
    }),
    requireSupportedVersionForDefaultPreference: windows,
  });
}
