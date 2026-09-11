import { z } from 'zod';
import type { AgentConnectionReason, AgentConnectionState, AgentObservedState } from '../../gateway/local-agent-gateway/agent-connection-contract.js';
import type { AgentProviderLink, AgentProviderObservation } from '../../gateway/local-agent-gateway/agent-provider-registry.js';

export interface CodexCompatibilityPolicy {
  readonly minSupportedVersion: string;
  readonly expectedPluginVersion: string;
}

export const CODEX_COMPATIBILITY_POLICY: CodexCompatibilityPolicy = {
  minSupportedVersion: '0.142.0',
  expectedPluginVersion: '0.1.0',
};

const CODEX_CONNECTION_REASONS = {
  CODEX_NOT_FOUND: {
    zh: {
      title: '未检测到 Codex CLI 或桌面端',
      impact: 'Sapilume 不会采集对话或提供 Context。',
      action: '安装或启动 Codex CLI/桌面端后重启 Sapilume 重新检测。',
    },
    en: {
      title: 'No Codex CLI or desktop app detected',
      impact: 'Sapilume does not capture conversations or deliver context.',
      action: 'Install or start the Codex CLI/desktop app, then restart Sapilume to detect again.',
    },
  },
  CODEX_PROBE_FAILED: {
    zh: {
      title: 'Codex 检测失败',
      impact: '暂时无法判断本机 Codex 是否可接入。',
      action: '重启 Sapilume 以重新检测。',
    },
    en: {
      title: 'Codex detection failed',
      impact: 'Sapilume cannot tell whether Codex is available right now.',
      action: 'Restart Sapilume to probe again.',
    },
  },
  CODEX_VERSION_UNSUPPORTED: {
    zh: {
      title: 'Codex 版本不受支持',
      impact: '当前版本缺少 Sapilume 所需的稳定 Hook/Plugin 能力。',
      action: '升级 Codex 后重启 Sapilume 重新检测。',
    },
    en: {
      title: 'Unsupported Codex version',
      impact: 'This version lacks the stable Hook/Plugin surface Sapilume needs.',
      action: 'Upgrade Codex, then restart Sapilume to detect again.',
    },
  },
  CODEX_SURFACE_UNSUPPORTED: {
    zh: {
      title: '仅检测到不受支持的 Codex IDE 扩展',
      impact: 'IDE 扩展没有当前所需的 Hook 接入面。',
      action: '请使用 Codex CLI 或桌面端。',
    },
    en: {
      title: 'Only an unsupported Codex IDE extension was found',
      impact: 'The IDE extension lacks the Hook surface required by this adapter.',
      action: 'Use the Codex CLI or desktop app.',
    },
  },
  CODEX_PLUGIN_NOT_INSTALLED: {
    zh: {
      title: '等待安装 Sapilume Codex 插件',
      impact: '尚未建立连接，不会采集对话、读取历史或提供 Context。',
      action: '通过 Connector 设置安装插件并确认 Hook 信任。',
    },
    en: {
      title: 'Waiting for the Sapilume Codex plugin',
      impact: 'No conversation capture, history read or context delivery is active yet.',
      action: 'Install the plugin from connector setup and confirm Hook trust.',
    },
  },
  CODEX_PLUGIN_DAMAGED: {
    zh: {
      title: 'Sapilume Codex 插件不完整或被修改',
      impact: '插件清单、Hook 或 MCP 命令与当前 Sapilume 不一致。',
      action: '通过 Connector 设置修复插件并重新确认 Hook 信任。',
    },
    en: {
      title: 'Sapilume Codex plugin is incomplete or modified',
      impact: 'Its manifest, hooks or MCP command differs from this Sapilume build.',
      action: 'Repair the plugin from connector setup and confirm Hook trust again.',
    },
  },
  CODEX_PLUGIN_DISABLED: {
    zh: {
      title: 'Sapilume Codex 插件已被禁用',
      impact: 'Hook 不会运行，不会采集对话或提供 Context。',
      action: '在 Codex 的 /plugins 中重新启用 Sapilume 插件。',
    },
    en: {
      title: 'Sapilume Codex plugin is disabled',
      impact: 'Hooks do not run, so conversations are not captured and context is not delivered.',
      action: 'Re-enable the Sapilume plugin under /plugins in Codex.',
    },
  },
  CODEX_PLUGIN_VERSION_MISMATCH: {
    zh: {
      title: 'Sapilume Codex 插件版本不匹配',
      impact: '已安装版本与当前 Sapilume 预期版本不一致。',
      action: '通过 Connector 设置修复插件后重启 Sapilume。',
    },
    en: {
      title: 'Sapilume Codex plugin version mismatch',
      impact: 'The installed plugin version differs from this Sapilume build.',
      action: 'Repair the plugin from connector setup, then restart Sapilume.',
    },
  },
  CODEX_HOOK_TRUST_REQUIRED: {
    zh: {
      title: '需要在 Codex 中确认 Hook 信任',
      impact: '信任确认前 Codex 会跳过 Sapilume Hook。',
      action: '在 Codex 中打开 /hooks，审查并信任 Sapilume 插件的 Hook。',
    },
    en: {
      title: 'Hook trust confirmation required in Codex',
      impact: 'Codex skips Sapilume hooks until they are trusted.',
      action: 'Open /hooks in Codex, review the Sapilume hooks and trust them.',
    },
  },
  BINDING_CONFLICT: {
    zh: {
      title: 'Codex 安装身份冲突',
      impact: '当前安装与已保存的绑定不一致，自动重连已停止。',
      action: '确认安装身份后执行重新绑定。',
    },
    en: {
      title: 'Codex installation identity conflict',
      impact: 'This installation differs from the saved binding, so automatic reconnect is stopped.',
      action: 'Confirm the installation identity, then rebind it.',
    },
  },
} satisfies Record<string, Omit<AgentConnectionReason, 'code'>>;

function codexReason(code: keyof typeof CODEX_CONNECTION_REASONS): AgentConnectionReason {
  return { code, ...CODEX_CONNECTION_REASONS[code] };
}

export const CodexSurfaceProbeSchema = z
  .object({
    version: z.string().min(1).nullable(),
    error: z.string().nullable(),
  })
  .strict();
export type CodexSurfaceProbe = z.infer<typeof CodexSurfaceProbeSchema>;

export const CodexProbeResultSchema = z
  .object({
    cli: CodexSurfaceProbeSchema,
    desktop: CodexSurfaceProbeSchema,
    ideExtensionDetected: z.boolean(),
    ideExtensionError: z.string().nullable(),
    codexInstallationId: z.string().min(1).nullable(),
    codexInstallationIdError: z.string().nullable(),
  })
  .strict();
export type CodexProbeResult = z.infer<typeof CodexProbeResultSchema>;

export interface CodexInstallationProbe {
  probeCodex(): Promise<CodexProbeResult>;
}

export const CodexPluginStatusSchema = z
  .object({
    marketplaceRegistered: z.boolean(),
    marketplaceSource: z.string().nullable(),
    pluginRegistered: z.boolean(),
    cachePresent: z.boolean(),
    pluginInstalled: z.boolean(),
    pluginEnabled: z.boolean(),
    installedVersion: z.string().min(1).nullable(),
    mcpServerConfigured: z.boolean(),
    definitionDigest: z.string().min(1).nullable(),
    error: z.string().nullable(),
  })
  .strict();
export type CodexPluginStatus = z.infer<typeof CodexPluginStatusSchema>;

export interface CodexPluginProbe {
  probeCodexPlugin(): Promise<CodexPluginStatus>;
}

export interface CodexProbes {
  readonly installation: CodexInstallationProbe;
  readonly plugin: CodexPluginProbe;
}

export interface CodexProviderIntegration {
  readonly kind: 'codex-vnext';
  readonly detection: CodexProbeResult;
  readonly plugin: CodexPluginStatus;
}

const CodexProviderIntegrationSchema = z
  .object({
    kind: z.literal('codex-vnext'),
    detection: CodexProbeResultSchema,
    plugin: CodexPluginStatusSchema,
  })
  .strict();

export function codexProviderIntegration(observation: AgentProviderObservation): CodexProviderIntegration {
  const parsed = CodexProviderIntegrationSchema.safeParse(observation.integration);
  if (!parsed.success) throw new Error('CODEX_PROVIDER_OBSERVATION_INVALID');
  return parsed.data;
}

const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

export function compareVersions(left: string, right: string): number {
  const leftParts = left.split('.').map(Number);
  const rightParts = right.split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

type SurfaceStatus =
  | { readonly kind: 'usable'; readonly version: string }
  | { readonly kind: 'outdated'; readonly version: string }
  | { readonly kind: 'probe-error' }
  | { readonly kind: 'absent' };

function classifySurface(surface: CodexSurfaceProbe, policy: CodexCompatibilityPolicy): SurfaceStatus {
  if (surface.error !== null) return { kind: 'probe-error' };
  if (surface.version === null) return { kind: 'absent' };
  if (!VERSION_PATTERN.test(surface.version)) return { kind: 'probe-error' };
  return compareVersions(surface.version, policy.minSupportedVersion) >= 0
    ? { kind: 'usable', version: surface.version }
    : { kind: 'outdated', version: surface.version };
}

export function classifyCodexDetection(
  detection: CodexProbeResult,
  policy: CodexCompatibilityPolicy,
): { cli: SurfaceStatus; desktop: SurfaceStatus; usable: boolean } {
  const cli = classifySurface(detection.cli, policy);
  const desktop = classifySurface(detection.desktop, policy);
  return { cli, desktop, usable: cli.kind === 'usable' };
}

export const CODEX_PLUGIN_NOT_PROBED: CodexPluginStatus = {
  marketplaceRegistered: false,
  marketplaceSource: null,
  pluginRegistered: false,
  cachePresent: false,
  pluginInstalled: false,
  pluginEnabled: false,
  installedVersion: null,
  mcpServerConfigured: false,
  definitionDigest: null,
  error: 'plugin probe has not run',
};

export function codexObservedState(
  detection: CodexProbeResult,
  plugin: CodexPluginStatus,
  policy: CodexCompatibilityPolicy,
  link: AgentProviderLink,
): AgentObservedState {
  const base = {
    surfaces: [
      {
        surfaceId: 'cli',
        displayName: 'CLI',
        version: detection.cli.version,
        detected: detection.cli.version !== null,
        error: detection.cli.error,
      },
      {
        surfaceId: 'desktop',
        displayName: 'Desktop',
        version: detection.desktop.version,
        detected: detection.desktop.version !== null,
        error: detection.desktop.error,
      },
      {
        surfaceId: 'ide-extension',
        displayName: 'IDE extension',
        version: null,
        detected: detection.ideExtensionDetected,
        error: detection.ideExtensionError,
      },
    ],
    integration: {
      kind: 'codex-plugin',
      displayName: { zh: 'Sapilume 插件', en: 'Sapilume plugin' },
      configurationName: { zh: 'MCP', en: 'MCP' },
      installed: plugin.pluginInstalled,
      version: plugin.installedVersion,
      configured: plugin.pluginInstalled && plugin.mcpServerConfigured,
    },
  };
  const result = (state: AgentConnectionState, reasonCode: keyof typeof CODEX_CONNECTION_REASONS | null): AgentObservedState => ({
    ...base,
    state,
    reason: reasonCode === null ? null : codexReason(reasonCode),
  });
  const { cli, desktop, usable } = classifyCodexDetection(detection, policy);
  if (detection.codexInstallationIdError !== null) return result('ERROR', 'CODEX_PROBE_FAILED');
  if (usable) {
    if (plugin.error !== null) return result('ERROR', 'CODEX_PROBE_FAILED');
    if (!plugin.marketplaceRegistered || !plugin.pluginRegistered || plugin.installedVersion === null) {
      return result('CONNECTING', 'CODEX_PLUGIN_NOT_INSTALLED');
    }
    if (!plugin.pluginEnabled) return result('CONNECTING', 'CODEX_PLUGIN_DISABLED');
    if (plugin.installedVersion !== policy.expectedPluginVersion) {
      return result('INCOMPATIBLE', 'CODEX_PLUGIN_VERSION_MISMATCH');
    }
    if (!plugin.pluginInstalled || plugin.definitionDigest === null) {
      return result('ERROR', 'CODEX_PLUGIN_DAMAGED');
    }
    if (link.binding === null) return result('CONNECTING', 'CODEX_HOOK_TRUST_REQUIRED');
    if (detection.codexInstallationId !== null && link.binding.agentInstallationId !== detection.codexInstallationId) {
      return result('REBIND_REQUIRED', 'BINDING_CONFLICT');
    }
    if (link.binding.observedPluginDefinitionDigest !== plugin.definitionDigest) {
      return result('CONNECTING', 'CODEX_HOOK_TRUST_REQUIRED');
    }
    return (link.session?.activeNativeSessionIds.length ?? 0) > 0 ? result('CONNECTED', null) : result('DETACHED', null);
  }
  if (cli.kind === 'outdated') {
    return result('INCOMPATIBLE', 'CODEX_VERSION_UNSUPPORTED');
  }
  if (cli.kind === 'probe-error' || desktop.kind === 'probe-error') {
    return result('ERROR', 'CODEX_PROBE_FAILED');
  }
  if (detection.ideExtensionError !== null) return result('ERROR', 'CODEX_PROBE_FAILED');
  if (desktop.kind === 'usable' || desktop.kind === 'outdated' || detection.ideExtensionDetected) {
    return result('INCOMPATIBLE', 'CODEX_SURFACE_UNSUPPORTED');
  }
  return result('WAITING_FOR_AGENT', 'CODEX_NOT_FOUND');
}
