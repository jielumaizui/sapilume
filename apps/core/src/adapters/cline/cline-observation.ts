import { stableVersionAtLeast } from '../../support/stable-version.js';
import { z } from 'zod';
import type { AgentConnectionReason, AgentConnectionState, AgentObservedState } from '../../gateway/local-agent-gateway/agent-connection-contract.js';
import type { AgentProviderLink, AgentProviderObservation } from '../../gateway/local-agent-gateway/agent-provider-registry.js';

export interface ClineCompatibilityPolicy {
  readonly minSupportedVersion: string;
}
/** Stable release floor; native plugin and history payload contracts remain independently validated. */
export const CLINE_COMPATIBILITY_POLICY: ClineCompatibilityPolicy = { minSupportedVersion: '3.0.61' };

const reasons = {
  CLINE_NOT_FOUND: {
    zh: { title: '未检测到 Cline', impact: '不会采集对话或交付 Context。', action: '安装或启动 Cline 后重新检测。' },
    en: {
      title: 'Cline was not detected',
      impact: 'No conversation capture or Context delivery is active.',
      action: 'Install or start Cline, then detect again.',
    },
  },
  CLINE_PROBE_FAILED: {
    zh: { title: 'Cline 检测失败', impact: '当前安装状态无法可靠判断。', action: '检查 Cline 与插件目录后重新检测。' },
    en: {
      title: 'Cline probe failed',
      impact: 'The installation state cannot be determined reliably.',
      action: 'Check Cline and the plugin directory, then detect again.',
    },
  },
  CLINE_VERSION_UNSUPPORTED: {
    zh: {
      title: 'Cline 版本不受支持',
      impact: '该版本不是已验证的公开 plugin/session 格式。',
      action: '安装已验证版本后重新检测。',
    },
    en: {
      title: 'Unsupported Cline version',
      impact: 'This is not the verified public plugin/session format.',
      action: 'Install the verified version, then detect again.',
    },
  },
  CLINE_PLUGIN_NOT_CONFIGURED: {
    zh: {
      title: 'Sapilume Cline 插件未配置',
      impact: '不会采集对话、读取历史或提供 Context。',
      action: '在连接器设置中安装或修复隔离插件。',
    },
    en: {
      title: 'Sapilume Cline plugin is not configured',
      impact: 'No conversation capture, history read or Context delivery is active.',
      action: 'Install or repair the isolated plugin from connector settings.',
    },
  },
  CLINE_PLUGIN_DAMAGED: {
    zh: {
      title: 'Sapilume Cline 插件已损坏',
      impact: '当前插件定义与本版本 Sapilume 不一致。',
      action: '在连接器设置中修复插件后重新绑定。',
    },
    en: {
      title: 'Sapilume Cline plugin is damaged',
      impact: 'Its plugin definition does not match this Sapilume build.',
      action: 'Repair the plugin from connector settings, then rebind.',
    },
  },
  CLINE_REBIND_REQUIRED: {
    zh: {
      title: 'Cline 需要重新绑定',
      impact: '插件已配置，但当前安装尚未建立可用绑定。',
      action: '在连接器设置中重新绑定此 Cline 安装。',
    },
    en: {
      title: 'Cline needs rebinding',
      impact: 'The plugin is configured, but this installation has no active binding.',
      action: 'Rebind this Cline installation from connector settings.',
    },
  },
  BINDING_CONFLICT: {
    zh: { title: 'Cline 安装身份冲突', impact: '当前安装与已保存绑定不一致。', action: '确认安装身份后重新绑定。' },
    en: {
      title: 'Cline installation identity conflict',
      impact: 'This installation differs from the saved binding.',
      action: 'Confirm the installation identity, then rebind.',
    },
  },
} satisfies Record<string, Omit<AgentConnectionReason, 'code'>>;

function reason(code: keyof typeof reasons): AgentConnectionReason {
  return { code, ...reasons[code] };
}

export const ClineSurfaceProbeSchema = z.object({ version: z.string().min(1).nullable(), error: z.string().nullable() }).strict();
export const ClineProbeResultSchema = z
  .object({
    cli: ClineSurfaceProbeSchema,
    installationId: z.string().min(1).nullable(),
    installationIdError: z.string().nullable(),
  })
  .strict();
export type ClineProbeResult = z.infer<typeof ClineProbeResultSchema>;
export interface ClineInstallationProbe {
  probeCline(): Promise<ClineProbeResult>;
}
export const ClinePluginStatusSchema = z
  .object({ configured: z.boolean(), definitionDigest: z.string().min(1).nullable(), error: z.string().nullable() })
  .strict();
export type ClinePluginStatus = z.infer<typeof ClinePluginStatusSchema>;
export interface ClinePluginProbe {
  probeClinePlugin(): Promise<ClinePluginStatus>;
}
export interface ClineProbes {
  readonly installation: ClineInstallationProbe;
  readonly plugin: ClinePluginProbe;
}
export interface ClineProviderIntegration {
  readonly kind: 'cline-native-plugin';
  readonly detection: ClineProbeResult;
  readonly plugin: ClinePluginStatus;
}
const ClineProviderIntegrationSchema = z
  .object({
    kind: z.literal('cline-native-plugin'),
    detection: ClineProbeResultSchema,
    plugin: ClinePluginStatusSchema,
  })
  .strict();
export function clineProviderIntegration(observation: AgentProviderObservation): ClineProviderIntegration {
  const parsed = ClineProviderIntegrationSchema.safeParse(observation.integration);
  if (!parsed.success) throw new Error('CLINE_PROVIDER_OBSERVATION_INVALID');
  return parsed.data;
}
export const CLINE_PLUGIN_NOT_PROBED: ClinePluginStatus = {
  configured: false,
  definitionDigest: null,
  error: 'plugin probe has not run',
};

export function clineObservedState(
  detection: ClineProbeResult,
  plugin: ClinePluginStatus,
  policy: ClineCompatibilityPolicy,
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
      kind: 'cline-native-plugin',
      displayName: { zh: 'Sapilume 插件', en: 'Sapilume plugin' },
      configurationName: { zh: 'Plugins', en: 'Plugins' },
      installed: plugin.configured,
      version: detection.cli.version,
      configured: plugin.definitionDigest !== null,
    },
  };
  const result = (state: AgentConnectionState, code: keyof typeof reasons | null): AgentObservedState => ({
    ...base,
    state,
    reason: code === null ? null : reason(code),
  });
  if (detection.installationIdError !== null || detection.cli.error !== null || plugin.error !== null) return result('ERROR', 'CLINE_PROBE_FAILED');
  if (detection.cli.version === null) return result('WAITING_FOR_AGENT', 'CLINE_NOT_FOUND');
  if (!stableVersionAtLeast(detection.cli.version, policy.minSupportedVersion)) return result('INCOMPATIBLE', 'CLINE_VERSION_UNSUPPORTED');
  if (!plugin.configured) return result('CONNECTING', 'CLINE_PLUGIN_NOT_CONFIGURED');
  if (plugin.definitionDigest === null || detection.installationId === null) return result('ERROR', 'CLINE_PLUGIN_DAMAGED');
  if (link.binding === null) return result('CONNECTING', 'CLINE_REBIND_REQUIRED');
  if (link.binding.agentInstallationId !== detection.installationId) return result('REBIND_REQUIRED', 'BINDING_CONFLICT');
  if (link.binding.observedPluginDefinitionDigest !== plugin.definitionDigest) return result('CONNECTING', 'CLINE_PLUGIN_DAMAGED');
  return (link.session?.activeNativeSessionIds.length ?? 0) > 0 ? result('CONNECTED', null) : result('DETACHED', null);
}
