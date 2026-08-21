import { z } from 'zod';
import type { AgentConnectionReason, AgentConnectionState, AgentObservedState } from '../../gateway/local-agent-gateway/agent-connection-contract.js';
import type { AgentProviderLink, AgentProviderObservation } from '../../gateway/local-agent-gateway/agent-provider-registry.js';

export interface HermesCompatibilityPolicy {
  readonly minSupportedVersion: string;
}

export const HERMES_COMPATIBILITY_POLICY: HermesCompatibilityPolicy = {
  minSupportedVersion: '0.20.0',
};

const HERMES_CONNECTION_REASONS = {
  HERMES_NOT_FOUND: {
    zh: { title: '未检测到 Hermes', impact: '不会采集对话或交付 Context。', action: '安装或启动 Hermes 后重新检测。' },
    en: {
      title: 'Hermes was not detected',
      impact: 'No conversation capture or Context delivery is active.',
      action: 'Install or start Hermes, then detect again.',
    },
  },
  HERMES_PROBE_FAILED: {
    zh: {
      title: 'Hermes 检测失败',
      impact: '当前安装状态无法可靠判断。',
      action: '检查 Hermes profile 和插件目录后重新检测。',
    },
    en: {
      title: 'Hermes probe failed',
      impact: 'The installation state cannot be determined reliably.',
      action: 'Check the Hermes profile and plugin directory, then detect again.',
    },
  },
  HERMES_VERSION_UNSUPPORTED: {
    zh: {
      title: 'Hermes 版本不受支持',
      impact: '该版本缺少所需的公开 native plugin、Context 或输出变换面。',
      action: '升级 Hermes 后重新检测。',
    },
    en: {
      title: 'Unsupported Hermes version',
      impact: 'This version lacks the required public native-plugin, Context, or output-transform surface.',
      action: 'Upgrade Hermes, then detect again.',
    },
  },
  HERMES_PLUGIN_NOT_CONFIGURED: {
    zh: {
      title: 'Sapilume Hermes 插件未配置',
      impact: '不会采集对话、读取历史或提供 Context。',
      action: '在连接器设置中安装或修复隔离插件。',
    },
    en: {
      title: 'Sapilume Hermes plugin is not configured',
      impact: 'No conversation capture, history read or Context delivery is active.',
      action: 'Install or repair the isolated plugin from connector settings.',
    },
  },
  HERMES_PLUGIN_DAMAGED: {
    zh: {
      title: 'Sapilume Hermes 插件已损坏',
      impact: '当前插件定义与本版本 Sapilume 不一致。',
      action: '在连接器设置中修复插件后重新绑定。',
    },
    en: {
      title: 'Sapilume Hermes plugin is damaged',
      impact: 'Its plugin definition does not match this Sapilume build.',
      action: 'Repair the plugin from connector settings, then rebind.',
    },
  },
  HERMES_REBIND_REQUIRED: {
    zh: {
      title: 'Hermes 需要重新绑定',
      impact: '插件已配置，但当前安装尚未建立可用绑定。',
      action: '在连接器设置中重新绑定此 Hermes 安装。',
    },
    en: {
      title: 'Hermes needs rebinding',
      impact: 'The plugin is configured, but this installation has no active binding.',
      action: 'Rebind this Hermes installation from connector settings.',
    },
  },
  BINDING_CONFLICT: {
    zh: { title: 'Hermes 安装身份冲突', impact: '当前安装与已保存绑定不一致。', action: '确认安装身份后重新绑定。' },
    en: {
      title: 'Hermes installation identity conflict',
      impact: 'This installation differs from the saved binding.',
      action: 'Confirm the installation identity, then rebind.',
    },
  },
} satisfies Record<string, Omit<AgentConnectionReason, 'code'>>;

function reason(code: keyof typeof HERMES_CONNECTION_REASONS): AgentConnectionReason {
  return { code, ...HERMES_CONNECTION_REASONS[code] };
}

export const HermesSurfaceProbeSchema = z
  .object({
    version: z.string().min(1).nullable(),
    error: z.string().nullable(),
  })
  .strict();
export type HermesSurfaceProbe = z.infer<typeof HermesSurfaceProbeSchema>;

export const HermesProbeResultSchema = z
  .object({
    cli: HermesSurfaceProbeSchema,
    installationId: z.string().min(1).nullable(),
    installationIdError: z.string().nullable(),
  })
  .strict();
export type HermesProbeResult = z.infer<typeof HermesProbeResultSchema>;

export interface HermesInstallationProbe {
  probeHermes(): Promise<HermesProbeResult>;
}

export const HermesPluginStatusSchema = z
  .object({
    configured: z.boolean(),
    definitionDigest: z.string().min(1).nullable(),
    damaged: z.boolean(),
    error: z.string().nullable(),
  })
  .strict();
export type HermesPluginStatus = z.infer<typeof HermesPluginStatusSchema>;

export interface HermesPluginProbe {
  probeHermesPlugin(): Promise<HermesPluginStatus>;
}

export interface HermesProbes {
  readonly installation: HermesInstallationProbe;
  readonly plugin: HermesPluginProbe;
}

export interface HermesProviderIntegration {
  readonly kind: 'hermes-native-plugin';
  readonly detection: HermesProbeResult;
  readonly plugin: HermesPluginStatus;
}

const HermesProviderIntegrationSchema = z
  .object({
    kind: z.literal('hermes-native-plugin'),
    detection: HermesProbeResultSchema,
    plugin: HermesPluginStatusSchema,
  })
  .strict();

export function hermesProviderIntegration(observation: AgentProviderObservation): HermesProviderIntegration {
  const parsed = HermesProviderIntegrationSchema.safeParse(observation.integration);
  if (!parsed.success) throw new Error('HERMES_PROVIDER_OBSERVATION_INVALID');
  return parsed.data;
}

export const HERMES_PLUGIN_NOT_PROBED: HermesPluginStatus = {
  configured: false,
  definitionDigest: null,
  damaged: false,
  error: 'plugin probe has not run',
};

function compareVersions(left: string, right: string): number | null {
  const leftParts = /^(\d+)\.(\d+)\.(\d+)$/u.exec(left);
  const rightParts = /^(\d+)\.(\d+)\.(\d+)$/u.exec(right);
  if (leftParts === null || rightParts === null) return null;
  for (let index = 1; index <= 3; index += 1) {
    const difference = Number(leftParts[index]) - Number(rightParts[index]);
    if (difference !== 0) return difference;
  }
  return 0;
}

export function hermesObservedState(
  detection: HermesProbeResult,
  plugin: HermesPluginStatus,
  policy: HermesCompatibilityPolicy,
  link: AgentProviderLink,
): AgentObservedState {
  const base = {
    surfaces: [
      {
        surfaceId: 'tui',
        displayName: 'CLI/TUI',
        version: detection.cli.version,
        detected: detection.cli.version !== null,
        error: detection.cli.error,
      },
    ],
    integration: {
      kind: 'hermes-native-plugin',
      displayName: { zh: 'Sapilume 原生插件', en: 'Sapilume native plugin' },
      configurationName: { zh: 'Plugins', en: 'Plugins' },
      installed: plugin.configured,
      version: detection.cli.version,
      configured: plugin.definitionDigest !== null,
    },
  };
  const result = (state: AgentConnectionState, reasonCode: keyof typeof HERMES_CONNECTION_REASONS | null): AgentObservedState => ({
    ...base,
    state,
    reason: reasonCode === null ? null : reason(reasonCode),
  });
  if (detection.installationIdError !== null || detection.cli.error !== null || plugin.error !== null) {
    return result('ERROR', 'HERMES_PROBE_FAILED');
  }
  if (detection.cli.version === null) return result('WAITING_FOR_AGENT', 'HERMES_NOT_FOUND');
  const versionOrder = compareVersions(detection.cli.version, policy.minSupportedVersion);
  if (versionOrder === null || versionOrder < 0) return result('INCOMPATIBLE', 'HERMES_VERSION_UNSUPPORTED');
  if (plugin.damaged) return result('ERROR', 'HERMES_PLUGIN_DAMAGED');
  if (!plugin.configured) return result('CONNECTING', 'HERMES_PLUGIN_NOT_CONFIGURED');
  if (plugin.definitionDigest === null || detection.installationId === null) {
    return result('ERROR', 'HERMES_PLUGIN_DAMAGED');
  }
  if (link.binding === null) return result('CONNECTING', 'HERMES_REBIND_REQUIRED');
  if (link.binding.agentInstallationId !== detection.installationId) return result('REBIND_REQUIRED', 'BINDING_CONFLICT');
  if (link.binding.observedPluginDefinitionDigest !== plugin.definitionDigest) {
    return result('CONNECTING', 'HERMES_PLUGIN_DAMAGED');
  }
  return (link.session?.activeNativeSessionIds.length ?? 0) > 0 ? result('CONNECTED', null) : result('DETACHED', null);
}
