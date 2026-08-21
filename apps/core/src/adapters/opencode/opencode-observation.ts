import { z } from 'zod';
import type { AgentConnectionReason, AgentConnectionState, AgentObservedState } from '../../gateway/local-agent-gateway/agent-connection-contract.js';
import type { AgentProviderLink, AgentProviderObservation } from '../../gateway/local-agent-gateway/agent-provider-registry.js';

export interface OpenCodeCompatibilityPolicy {
  readonly minSupportedVersion: string;
}

export const OPENCODE_COMPATIBILITY_POLICY: OpenCodeCompatibilityPolicy = {
  minSupportedVersion: '1.18.18',
};

const OPENCODE_CONNECTION_REASONS = {
  OPENCODE_NOT_FOUND: {
    zh: {
      title: '未检测到 OpenCode',
      impact: '不会采集对话或交付 Context。',
      action: '安装或启动 OpenCode 后重新检测。',
    },
    en: {
      title: 'OpenCode was not detected',
      impact: 'No conversation capture or Context delivery is active.',
      action: 'Install or start OpenCode, then detect again.',
    },
  },
  OPENCODE_PROBE_FAILED: {
    zh: {
      title: 'OpenCode 检测失败',
      impact: '当前安装状态无法可靠判断。',
      action: '检查 OpenCode 与插件目录后重新检测。',
    },
    en: {
      title: 'OpenCode probe failed',
      impact: 'The installation state cannot be determined reliably.',
      action: 'Check OpenCode and the plugin directory, then detect again.',
    },
  },
  OPENCODE_VERSION_UNSUPPORTED: {
    zh: {
      title: 'OpenCode 版本不受支持',
      impact: '该版本缺少所需的公开 plugin、system Context 或 TUI 通知面。',
      action: '升级 OpenCode 后重新检测。',
    },
    en: {
      title: 'Unsupported OpenCode version',
      impact: 'This version lacks the required public plugin, system Context, or TUI notice surface.',
      action: 'Upgrade OpenCode, then detect again.',
    },
  },
  OPENCODE_PLUGIN_NOT_CONFIGURED: {
    zh: {
      title: 'Sapilume OpenCode 插件未配置',
      impact: '不会采集对话、读取历史或提供 Context。',
      action: '在连接器设置中安装或修复隔离插件。',
    },
    en: {
      title: 'Sapilume OpenCode plugin is not configured',
      impact: 'No conversation capture, history read or Context delivery is active.',
      action: 'Install or repair the isolated plugin from connector settings.',
    },
  },
  OPENCODE_PLUGIN_DAMAGED: {
    zh: {
      title: 'Sapilume OpenCode 插件已损坏',
      impact: '当前插件定义与本版本 Sapilume 不一致。',
      action: '在连接器设置中修复插件后重新绑定。',
    },
    en: {
      title: 'Sapilume OpenCode plugin is damaged',
      impact: 'Its plugin definition does not match this Sapilume build.',
      action: 'Repair the plugin from connector settings, then rebind.',
    },
  },
  OPENCODE_REBIND_REQUIRED: {
    zh: {
      title: 'OpenCode 需要重新绑定',
      impact: '插件已配置，但当前安装尚未建立可用绑定。',
      action: '在连接器设置中重新绑定此 OpenCode 安装。',
    },
    en: {
      title: 'OpenCode needs rebinding',
      impact: 'The plugin is configured, but this installation has no active binding.',
      action: 'Rebind this OpenCode installation from connector settings.',
    },
  },
  BINDING_CONFLICT: {
    zh: { title: 'OpenCode 安装身份冲突', impact: '当前安装与已保存绑定不一致。', action: '确认安装身份后重新绑定。' },
    en: {
      title: 'OpenCode installation identity conflict',
      impact: 'This installation differs from the saved binding.',
      action: 'Confirm the installation identity, then rebind.',
    },
  },
} satisfies Record<string, Omit<AgentConnectionReason, 'code'>>;

function reason(code: keyof typeof OPENCODE_CONNECTION_REASONS): AgentConnectionReason {
  return { code, ...OPENCODE_CONNECTION_REASONS[code] };
}

export const OpenCodeSurfaceProbeSchema = z
  .object({
    version: z.string().min(1).nullable(),
    error: z.string().nullable(),
  })
  .strict();
export type OpenCodeSurfaceProbe = z.infer<typeof OpenCodeSurfaceProbeSchema>;

export const OpenCodeProbeResultSchema = z
  .object({
    cli: OpenCodeSurfaceProbeSchema,
    installationId: z.string().min(1).nullable(),
    installationIdError: z.string().nullable(),
  })
  .strict();
export type OpenCodeProbeResult = z.infer<typeof OpenCodeProbeResultSchema>;

export interface OpenCodeInstallationProbe {
  probeOpenCode(): Promise<OpenCodeProbeResult>;
}

export const OpenCodePluginStatusSchema = z
  .object({
    configured: z.boolean(),
    definitionDigest: z.string().min(1).nullable(),
    error: z.string().nullable(),
  })
  .strict();
export type OpenCodePluginStatus = z.infer<typeof OpenCodePluginStatusSchema>;

export interface OpenCodePluginProbe {
  probeOpenCodePlugin(): Promise<OpenCodePluginStatus>;
}

export interface OpenCodeProbes {
  readonly installation: OpenCodeInstallationProbe;
  readonly plugin: OpenCodePluginProbe;
}

export interface OpenCodeProviderIntegration {
  readonly kind: 'opencode-plugin';
  readonly detection: OpenCodeProbeResult;
  readonly plugin: OpenCodePluginStatus;
}

const OpenCodeProviderIntegrationSchema = z
  .object({
    kind: z.literal('opencode-plugin'),
    detection: OpenCodeProbeResultSchema,
    plugin: OpenCodePluginStatusSchema,
  })
  .strict();

export function openCodeProviderIntegration(observation: AgentProviderObservation): OpenCodeProviderIntegration {
  const parsed = OpenCodeProviderIntegrationSchema.safeParse(observation.integration);
  if (!parsed.success) throw new Error('OPENCODE_PROVIDER_OBSERVATION_INVALID');
  return parsed.data;
}

export const OPENCODE_PLUGIN_NOT_PROBED: OpenCodePluginStatus = {
  configured: false,
  definitionDigest: null,
  error: 'plugin probe has not run',
};

function compareVersions(left: string, right: string): number | null {
  const leftParts = /^(\d+)\.(\d+)\.(\d+)$/.exec(left);
  const rightParts = /^(\d+)\.(\d+)\.(\d+)$/.exec(right);
  if (leftParts === null || rightParts === null) return null;
  for (let index = 1; index <= 3; index += 1) {
    const difference = Number(leftParts[index]) - Number(rightParts[index]);
    if (difference !== 0) return difference;
  }
  return 0;
}

export function openCodeObservedState(
  detection: OpenCodeProbeResult,
  plugin: OpenCodePluginStatus,
  policy: OpenCodeCompatibilityPolicy,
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
      kind: 'opencode-plugin',
      displayName: { zh: 'Sapilume 插件', en: 'Sapilume plugin' },
      configurationName: { zh: 'Plugins', en: 'Plugins' },
      installed: plugin.configured,
      version: detection.cli.version,
      configured: plugin.definitionDigest !== null,
    },
  };
  const result = (state: AgentConnectionState, reasonCode: keyof typeof OPENCODE_CONNECTION_REASONS | null): AgentObservedState => ({
    ...base,
    state,
    reason: reasonCode === null ? null : reason(reasonCode),
  });
  if (detection.installationIdError !== null || detection.cli.error !== null || plugin.error !== null) {
    return result('ERROR', 'OPENCODE_PROBE_FAILED');
  }
  if (detection.cli.version === null) return result('WAITING_FOR_AGENT', 'OPENCODE_NOT_FOUND');
  const versionOrder = compareVersions(detection.cli.version, policy.minSupportedVersion);
  if (versionOrder === null || versionOrder < 0) return result('INCOMPATIBLE', 'OPENCODE_VERSION_UNSUPPORTED');
  if (!plugin.configured) return result('CONNECTING', 'OPENCODE_PLUGIN_NOT_CONFIGURED');
  if (plugin.definitionDigest === null) return result('ERROR', 'OPENCODE_PLUGIN_DAMAGED');
  if (detection.installationId === null) return result('ERROR', 'OPENCODE_PLUGIN_DAMAGED');
  if (link.binding === null) return result('CONNECTING', 'OPENCODE_REBIND_REQUIRED');
  if (detection.installationId !== null && link.binding.agentInstallationId !== detection.installationId) {
    return result('REBIND_REQUIRED', 'BINDING_CONFLICT');
  }
  if (link.binding.observedPluginDefinitionDigest !== plugin.definitionDigest) {
    return result('CONNECTING', 'OPENCODE_PLUGIN_DAMAGED');
  }
  return (link.session?.activeNativeSessionIds.length ?? 0) > 0 ? result('CONNECTED', null) : result('DETACHED', null);
}
