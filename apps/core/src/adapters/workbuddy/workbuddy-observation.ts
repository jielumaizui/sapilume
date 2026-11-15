import { z } from 'zod';
import type { AgentConnectionReason, AgentConnectionState, AgentObservedState } from '../../gateway/local-agent-gateway/agent-connection-contract.js';
import type { AgentProviderLink, AgentProviderObservation } from '../../gateway/local-agent-gateway/agent-provider-registry.js';

const WORKBUDDY_CONNECTION_REASONS = {
  WORKBUDDY_NOT_FOUND: {
    zh: {
      title: '未检测到 WorkBuddy',
      impact: '不会采集对话或交付 Context。',
      action: '安装或启动 WorkBuddy 后重新检测。',
    },
    en: {
      title: 'WorkBuddy was not detected',
      impact: 'No conversation capture or Context delivery is active.',
      action: 'Install or start WorkBuddy, then detect again.',
    },
  },
  WORKBUDDY_PROBE_FAILED: {
    zh: {
      title: 'WorkBuddy 检测失败',
      impact: '当前安装状态无法可靠判断。',
      action: '检查安装目录和 Hook 设置后重新检测。',
    },
    en: {
      title: 'WorkBuddy probe failed',
      impact: 'The installation state cannot be determined reliably.',
      action: 'Check the installation and Hook settings, then detect again.',
    },
  },
  WORKBUDDY_HOOK_NOT_CONFIGURED: {
    zh: {
      title: 'Sapilume WorkBuddy Hook 未配置',
      impact: '不会采集对话、读取历史或提供 Context。',
      action: '在连接器设置中安装或修复隔离 Hook 配置。',
    },
    en: {
      title: 'Sapilume WorkBuddy Hook is not configured',
      impact: 'No conversation capture, history read or Context delivery is active.',
      action: 'Install or repair the isolated Hook configuration from connector settings.',
    },
  },
  WORKBUDDY_HOOK_DAMAGED: {
    zh: {
      title: 'Sapilume WorkBuddy Hook 已损坏',
      impact: '当前 Hook 定义与本版本 Sapilume 不一致。',
      action: '在连接器设置中修复 Hook 后重新绑定。',
    },
    en: {
      title: 'Sapilume WorkBuddy Hook is damaged',
      impact: 'Its Hook definition does not match this Sapilume build.',
      action: 'Repair the Hook from connector settings, then rebind.',
    },
  },
  WORKBUDDY_REBIND_REQUIRED: {
    zh: {
      title: 'WorkBuddy 需要重新绑定',
      impact: 'Hook 已配置，但当前安装尚未建立可用绑定。',
      action: '在连接器设置中重新绑定此 WorkBuddy 安装。',
    },
    en: {
      title: 'WorkBuddy needs rebinding',
      impact: 'The Hook is configured, but this installation has no active binding.',
      action: 'Rebind this WorkBuddy installation from connector settings.',
    },
  },
  BINDING_CONFLICT: {
    zh: {
      title: 'WorkBuddy 安装身份冲突',
      impact: '当前安装与已保存绑定不一致。',
      action: '确认安装身份后重新绑定。',
    },
    en: {
      title: 'WorkBuddy installation identity conflict',
      impact: 'This installation differs from the saved binding.',
      action: 'Confirm the installation identity, then rebind.',
    },
  },
} satisfies Record<string, Omit<AgentConnectionReason, 'code'>>;

function reason(code: keyof typeof WORKBUDDY_CONNECTION_REASONS): AgentConnectionReason {
  return { code, ...WORKBUDDY_CONNECTION_REASONS[code] };
}

export const WorkBuddySurfaceProbeSchema = z
  .object({
    version: z.string().min(1).nullable(),
    error: z.string().nullable(),
  })
  .strict();
export const WorkBuddyProbeResultSchema = z
  .object({
    desktop: WorkBuddySurfaceProbeSchema,
    installationId: z.string().min(1).nullable(),
    installationIdError: z.string().nullable(),
  })
  .strict();
export type WorkBuddyProbeResult = z.infer<typeof WorkBuddyProbeResultSchema>;

export interface WorkBuddyInstallationProbe {
  probeWorkBuddy(): Promise<WorkBuddyProbeResult>;
}

export const WorkBuddyHookStatusSchema = z
  .object({
    configured: z.boolean(),
    definitionDigest: z.string().min(1).nullable(),
    ownership: z.enum(['ABSENT', 'EXACT', 'PARTIAL_CONFLICT']).optional(),
    error: z.string().nullable(),
  })
  .strict();
export type WorkBuddyHookStatus = z.infer<typeof WorkBuddyHookStatusSchema>;

export interface WorkBuddyHookProbe {
  probeWorkBuddyHooks(): Promise<WorkBuddyHookStatus>;
}

export interface WorkBuddyProbes {
  readonly installation: WorkBuddyInstallationProbe;
  readonly hooks: WorkBuddyHookProbe;
}

export interface WorkBuddyProviderIntegration {
  readonly kind: 'workbuddy-vnext';
  readonly detection: WorkBuddyProbeResult;
  readonly hooks: WorkBuddyHookStatus;
}

const WorkBuddyProviderIntegrationSchema = z
  .object({
    kind: z.literal('workbuddy-vnext'),
    detection: WorkBuddyProbeResultSchema,
    hooks: WorkBuddyHookStatusSchema,
  })
  .strict();

export function workBuddyProviderIntegration(observation: AgentProviderObservation): WorkBuddyProviderIntegration {
  const parsed = WorkBuddyProviderIntegrationSchema.safeParse(observation.integration);
  if (!parsed.success) throw new Error('WORKBUDDY_PROVIDER_OBSERVATION_INVALID');
  return parsed.data;
}

export const WORKBUDDY_HOOK_NOT_PROBED: WorkBuddyHookStatus = {
  configured: false,
  definitionDigest: null,
  error: 'hook probe has not run',
};

export function workBuddyObservedState(detection: WorkBuddyProbeResult, hooks: WorkBuddyHookStatus, link: AgentProviderLink): AgentObservedState {
  const base = {
    surfaces: [
      {
        surfaceId: 'desktop',
        displayName: 'Desktop',
        version: detection.desktop.version,
        detected: detection.desktop.version !== null,
        error: detection.desktop.error,
      },
    ],
    integration: {
      kind: 'workbuddy-hooks',
      displayName: { zh: 'Sapilume Hook', en: 'Sapilume Hook' },
      configurationName: { zh: 'Hooks', en: 'Hooks' },
      installed: hooks.configured,
      version: detection.desktop.version,
      configured: hooks.definitionDigest !== null,
    },
  };
  const result = (state: AgentConnectionState, reasonCode: keyof typeof WORKBUDDY_CONNECTION_REASONS | null): AgentObservedState => ({
    ...base,
    state,
    reason: reasonCode === null ? null : reason(reasonCode),
  });
  if (detection.installationIdError !== null || detection.desktop.error !== null || hooks.error !== null) {
    return result('ERROR', 'WORKBUDDY_PROBE_FAILED');
  }
  if (detection.desktop.version === null) return result('WAITING_FOR_AGENT', 'WORKBUDDY_NOT_FOUND');
  // Native field validation decides compatibility; evidence versions impose no runtime cap.
  if (!hooks.configured) return result('CONNECTING', 'WORKBUDDY_HOOK_NOT_CONFIGURED');
  if (hooks.definitionDigest === null) return result('ERROR', 'WORKBUDDY_HOOK_DAMAGED');
  if (link.binding === null) return result('CONNECTING', 'WORKBUDDY_REBIND_REQUIRED');
  if (detection.installationId !== null && link.binding.agentInstallationId !== detection.installationId) {
    return result('REBIND_REQUIRED', 'BINDING_CONFLICT');
  }
  if (link.binding.observedPluginDefinitionDigest !== hooks.definitionDigest) {
    return result('CONNECTING', 'WORKBUDDY_HOOK_DAMAGED');
  }
  return (link.session?.activeNativeSessionIds.length ?? 0) > 0 ? result('CONNECTED', null) : result('DETACHED', null);
}
