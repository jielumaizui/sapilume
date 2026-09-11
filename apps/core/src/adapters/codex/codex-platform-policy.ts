import { type CodexAppServerProcessLifecycle, PosixCodexAppServerProcessLifecycle } from './codex-app-server-process-lifecycle.js';
import type { SupportedCodexThreadCliVersion } from './codex-native-history-source.js';
import type { CodexInstallationProbe } from './codex-observation.js';
import type { ProcessStartMarkerProbe } from './codex-session-end-watcher.js';
import { PosixCodexProbe } from './platform/posix-codex-probe.js';
import { PosixProcessStartMarkerProbe } from './platform/posix-process-identity.js';
import { WindowsCodexAppServerProcessLifecycle } from './platform/windows-codex-app-server-process-lifecycle.js';
import { WindowsCodexProbe } from './platform/windows-codex-probe.js';
import { WindowsProcessStartMarkerProbe } from './platform/windows-process-identity.js';

export interface CodexPluginHookCommand {
  readonly command: string;
  readonly commandWindows?: string;
}

export interface CodexPlatformPolicy {
  readonly verifyMarketplaceTreeOwnership: boolean;
  readonly inspectCompletePluginCache: boolean;
  readonly processLifecycle: CodexAppServerProcessLifecycle;
  readonly supportedThreadCliVersion: SupportedCodexThreadCliVersion;
  createInstallationProbe(timeoutMs: number): CodexInstallationProbe;
  createProcessStartMarkerProbe(timeoutMs: number): ProcessStartMarkerProbe;
  pluginHookCommand(command: string): CodexPluginHookCommand;
}

function posixInstallationPlatform(platform: NodeJS.Platform): 'darwin' | 'linux' {
  if (platform === 'darwin' || platform === 'linux') return platform;
  throw new Error(`CODEX_POSIX_PLATFORM_UNSUPPORTED: ${platform}`);
}

/** Owns Codex lifecycle, schema, host-exit and plugin-definition platform selection. */
export function createCodexPlatformPolicy(platform: NodeJS.Platform = process.platform): CodexPlatformPolicy {
  if (platform === 'win32') {
    return {
      verifyMarketplaceTreeOwnership: true,
      inspectCompletePluginCache: true,
      processLifecycle: new WindowsCodexAppServerProcessLifecycle(),
      supportedThreadCliVersion: '0.146.0',
      createInstallationProbe: (timeoutMs) => new WindowsCodexProbe(timeoutMs),
      createProcessStartMarkerProbe: () => new WindowsProcessStartMarkerProbe(),
      pluginHookCommand: (command) => ({ command, commandWindows: `& ${command}` }),
    };
  }
  return {
    verifyMarketplaceTreeOwnership: false,
    inspectCompletePluginCache: false,
    processLifecycle: new PosixCodexAppServerProcessLifecycle(),
    supportedThreadCliVersion: '0.147.0',
    createInstallationProbe: (timeoutMs) => new PosixCodexProbe(timeoutMs, { platform: posixInstallationPlatform(platform) }),
    createProcessStartMarkerProbe: (timeoutMs) => new PosixProcessStartMarkerProbe(timeoutMs),
    pluginHookCommand: (command) => ({ command }),
  };
}
