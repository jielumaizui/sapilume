import { z } from 'zod';
import type { AgentConnectionReason, AgentConnectionState, AgentObservedState } from '../../gateway/local-agent-gateway/agent-connection-contract.js';
import type { AgentProviderLink, AgentProviderObservation } from '../../gateway/local-agent-gateway/agent-provider-registry.js';
import { stableVersionAtLeast } from '../../support/stable-version.js';

export const OPENCLAW_COMPATIBILITY_POLICY = { minSupportedVersion: '2026.9.9' } as const;

/** OpenClaw publishes numeric -N hotfixes as stable calendar releases. */
export function openClawVersionSupported(version: string | null): boolean {
  const match = version === null ? null : /^(\d{4}\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:-([1-9]\d*))?$/u.exec(version);
  return (
    match !== null &&
    (match[2] === undefined || Number.isSafeInteger(Number(match[2]))) &&
    stableVersionAtLeast(match[1]!, OPENCLAW_COMPATIBILITY_POLICY.minSupportedVersion)
  );
}

const REASONS = {
  OPENCLAW_NOT_FOUND: {
    zh: {
      title: '未检测到 OpenClaw',
      impact: '不会采集 IM/Gateway 对话或交付 Context。',
      action: '安装或启动 OpenClaw 后重新检测。',
    },
    en: {
      title: 'OpenClaw was not detected',
      impact: 'No IM/Gateway capture or Context delivery is active.',
      action: 'Install or start OpenClaw, then detect again.',
    },
  },
  OPENCLAW_PROBE_FAILED: {
    zh: {
      title: 'OpenClaw 检测失败',
      impact: '当前安装状态无法可靠判断。',
      action: '检查 OpenClaw 与 Sapilume 插件后重新检测。',
    },
    en: {
      title: 'OpenClaw probe failed',
      impact: 'The installation state cannot be determined reliably.',
      action: 'Check OpenClaw and the Sapilume plugin, then detect again.',
    },
  },
  OPENCLAW_VERSION_UNSUPPORTED: {
    zh: {
      title: 'OpenClaw 版本不受支持',
      impact: '该版本没有经过本连接器的公开 hook 与历史格式验证。',
      action: '升级到受支持版本后重新检测。',
    },
    en: {
      title: 'Unsupported OpenClaw version',
      impact: 'Its public hook and history format were not verified by this connector.',
      action: 'Upgrade to the supported version, then detect again.',
    },
  },
  OPENCLAW_PLUGIN_NOT_CONFIGURED: {
    zh: {
      title: 'Sapilume OpenClaw 插件未配置',
      impact: '不会采集对话、读取历史或提供 Context。',
      action: '在连接器设置中安装或修复插件。',
    },
    en: {
      title: 'Sapilume OpenClaw plugin is not configured',
      impact: 'No conversation capture, history read, or Context delivery is active.',
      action: 'Install or repair the plugin from connector settings.',
    },
  },
  OPENCLAW_PLUGIN_DAMAGED: {
    zh: {
      title: 'Sapilume OpenClaw 插件已损坏',
      impact: '插件注册或定义与本版本 Sapilume 不一致。',
      action: '在连接器设置中修复插件后重新绑定。',
    },
    en: {
      title: 'Sapilume OpenClaw plugin is damaged',
      impact: 'Its registration or definition does not match this Sapilume build.',
      action: 'Repair the plugin from connector settings, then rebind.',
    },
  },
  OPENCLAW_REBIND_REQUIRED: {
    zh: {
      title: 'OpenClaw 需要重新绑定',
      impact: '插件已配置，但当前安装尚未建立可用绑定。',
      action: '在连接器设置中重新绑定此安装。',
    },
    en: {
      title: 'OpenClaw needs rebinding',
      impact: 'The plugin is configured, but this installation has no active binding.',
      action: 'Rebind this installation from connector settings.',
    },
  },
  BINDING_CONFLICT: {
    zh: {
      title: 'OpenClaw 安装身份冲突',
      impact: '当前插件身份与已保存绑定不一致。',
      action: '确认安装身份后重新绑定。',
    },
    en: {
      title: 'OpenClaw installation identity conflict',
      impact: 'The current plugin identity differs from the saved binding.',
      action: 'Confirm the installation identity, then rebind.',
    },
  },
} satisfies Record<string, Omit<AgentConnectionReason, 'code'>>;

function reason(code: keyof typeof REASONS): AgentConnectionReason {
  return { code, ...REASONS[code] };
}

export const OpenClawProbeResultSchema = z
  .object({
    cli: z.object({ version: z.string().min(1).nullable(), error: z.string().nullable() }).strict(),
    installationId: z.string().min(1).nullable(),
    installationIdError: z.string().nullable(),
  })
  .strict();
export type OpenClawProbeResult = z.infer<typeof OpenClawProbeResultSchema>;
export interface OpenClawInstallationProbe {
  probeOpenClaw(): Promise<OpenClawProbeResult>;
}
export const OpenClawPluginStatusSchema = z
  .object({ configured: z.boolean(), definitionDigest: z.string().min(1).nullable(), error: z.string().nullable() })
  .strict();
export type OpenClawPluginStatus = z.infer<typeof OpenClawPluginStatusSchema>;
export interface OpenClawPluginProbe {
  probeOpenClawPlugin(): Promise<OpenClawPluginStatus>;
}
export interface OpenClawProbes {
  readonly installation: OpenClawInstallationProbe;
  readonly plugin: OpenClawPluginProbe;
}
export const OPENCLAW_PLUGIN_NOT_PROBED: OpenClawPluginStatus = {
  configured: false,
  definitionDigest: null,
  error: 'plugin probe has not run',
};

interface OpenClawProviderIntegration {
  readonly kind: 'openclaw-native-plugin';
  readonly detection: OpenClawProbeResult;
  readonly plugin: OpenClawPluginStatus;
}
const OpenClawProviderIntegrationSchema = z
  .object({
    kind: z.literal('openclaw-native-plugin'),
    detection: OpenClawProbeResultSchema,
    plugin: OpenClawPluginStatusSchema,
  })
  .strict();
export function openClawProviderIntegration(observation: AgentProviderObservation): OpenClawProviderIntegration {
  const parsed = OpenClawProviderIntegrationSchema.safeParse(observation.integration);
  if (!parsed.success) throw new Error('OPENCLAW_PROVIDER_OBSERVATION_INVALID');
  return parsed.data;
}

export function openClawObservedState(detection: OpenClawProbeResult, plugin: OpenClawPluginStatus, link: AgentProviderLink): AgentObservedState {
  const base = {
    surfaces: [
      {
        surfaceId: 'im-gateway',
        displayName: 'IM/Gateway',
        version: detection.cli.version,
        detected: detection.cli.version !== null,
        error: detection.cli.error,
      },
    ],
    integration: {
      kind: 'openclaw-native-plugin',
      displayName: { zh: 'Sapilume 插件', en: 'Sapilume plugin' },
      configurationName: { zh: 'OpenClaw Plugins', en: 'OpenClaw Plugins' },
      installed: plugin.configured,
      version: detection.cli.version,
      configured: plugin.definitionDigest !== null,
    },
  };
  const result = (state: AgentConnectionState, code: keyof typeof REASONS | null): AgentObservedState => ({
    ...base,
    state,
    reason: code === null ? null : reason(code),
  });
  if (detection.installationIdError !== null || detection.cli.error !== null || plugin.error !== null) return result('ERROR', 'OPENCLAW_PROBE_FAILED');
  if (detection.cli.version === null) return result('WAITING_FOR_AGENT', 'OPENCLAW_NOT_FOUND');
  if (!openClawVersionSupported(detection.cli.version)) return result('INCOMPATIBLE', 'OPENCLAW_VERSION_UNSUPPORTED');
  if (!plugin.configured) return result('CONNECTING', 'OPENCLAW_PLUGIN_NOT_CONFIGURED');
  if (plugin.definitionDigest === null || detection.installationId === null) return result('ERROR', 'OPENCLAW_PLUGIN_DAMAGED');
  if (link.binding === null) return result('CONNECTING', 'OPENCLAW_REBIND_REQUIRED');
  if (link.binding.agentInstallationId !== detection.installationId) return result('REBIND_REQUIRED', 'BINDING_CONFLICT');
  if (link.binding.observedPluginDefinitionDigest !== plugin.definitionDigest) return result('CONNECTING', 'OPENCLAW_PLUGIN_DAMAGED');
  return (link.session?.activeNativeSessionIds.length ?? 0) > 0 ? result('CONNECTED', null) : result('DETACHED', null);
}
