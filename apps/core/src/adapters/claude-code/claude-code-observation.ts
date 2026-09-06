import { z } from 'zod';
import type { AgentConnectionReason, AgentConnectionState, AgentObservedState } from '../../gateway/local-agent-gateway/agent-connection-contract.js';
import type { AgentProviderLink, AgentProviderObservation } from '../../gateway/local-agent-gateway/agent-provider-registry.js';

export interface ClaudeCodeCompatibilityPolicy {
  readonly minSupportedVersion: string;
}

export const CLAUDE_CODE_COMPATIBILITY_POLICY: ClaudeCodeCompatibilityPolicy = {
  minSupportedVersion: '2.1.231',
};

const CLAUDE_CODE_CONNECTION_REASONS = {
  CLAUDE_CODE_NOT_FOUND: {
    zh: {
      title: '未检测到 Claude Code',
      impact: '不会采集对话或交付 Context。',
      action: '安装或启动 Claude Code 后重新检测。',
    },
    en: {
      title: 'Claude Code was not detected',
      impact: 'No conversation capture or Context delivery is active.',
      action: 'Install or start Claude Code, then detect again.',
    },
  },
  CLAUDE_CODE_PROBE_FAILED: {
    zh: {
      title: 'Claude Code 检测失败',
      impact: '当前安装状态无法可靠判断。',
      action: '检查安装目录和 Hook 设置后重新检测。',
    },
    en: {
      title: 'Claude Code probe failed',
      impact: 'The installation state cannot be determined reliably.',
      action: 'Check the installation and Hook settings, then detect again.',
    },
  },
  CLAUDE_CODE_VERSION_UNSUPPORTED: {
    zh: {
      title: 'Claude Code 版本不受支持',
      impact: '该版本缺少所需的原生 Hook 和 transcript 面。',
      action: '升级 Claude Code 后重新检测。',
    },
    en: {
      title: 'Unsupported Claude Code version',
      impact: 'This version lacks the required native Hook and transcript surface.',
      action: 'Upgrade Claude Code, then detect again.',
    },
  },
  CLAUDE_CODE_HOOK_NOT_CONFIGURED: {
    zh: {
      title: 'Sapilume Claude Code Hook 未配置',
      impact: '不会采集对话、读取历史或提供 Context。',
      action: '在连接器设置中安装或修复隔离 Hook 配置。',
    },
    en: {
      title: 'Sapilume Claude Code Hook is not configured',
      impact: 'No conversation capture, history read or Context delivery is active.',
      action: 'Install or repair the isolated Hook configuration from connector settings.',
    },
  },
  CLAUDE_CODE_HOOK_DAMAGED: {
    zh: {
      title: 'Sapilume Claude Code Hook 已损坏',
      impact: '当前 Hook 定义与本版本 Sapilume 不一致。',
      action: '在连接器设置中修复 Hook 后重新绑定。',
    },
    en: {
      title: 'Sapilume Claude Code Hook is damaged',
      impact: 'Its Hook definition does not match this Sapilume build.',
      action: 'Repair the Hook from connector settings, then rebind.',
    },
  },
  CLAUDE_CODE_REBIND_REQUIRED: {
    zh: {
      title: 'Claude Code 需要重新绑定',
      impact: 'Hook 已配置，但当前安装尚未建立可用绑定。',
      action: '在连接器设置中重新绑定此 Claude Code 安装。',
    },
    en: {
      title: 'Claude Code needs rebinding',
      impact: 'The Hook is configured, but this installation has no active binding.',
      action: 'Rebind this Claude Code installation from connector settings.',
    },
  },
  BINDING_CONFLICT: {
    zh: {
      title: 'Claude Code 安装身份冲突',
      impact: '当前安装与已保存绑定不一致。',
      action: '确认安装身份后重新绑定。',
    },
    en: {
      title: 'Claude Code installation identity conflict',
      impact: 'This installation differs from the saved binding.',
      action: 'Confirm the installation identity, then rebind.',
    },
  },
} satisfies Record<string, Omit<AgentConnectionReason, 'code'>>;

function reason(code: keyof typeof CLAUDE_CODE_CONNECTION_REASONS): AgentConnectionReason {
  return { code, ...CLAUDE_CODE_CONNECTION_REASONS[code] };
}

export const ClaudeCodeSurfaceProbeSchema = z
  .object({
    version: z.string().min(1).nullable(),
    error: z.string().nullable(),
  })
  .strict();
export type ClaudeCodeSurfaceProbe = z.infer<typeof ClaudeCodeSurfaceProbeSchema>;

export const ClaudeCodeProbeResultSchema = z
  .object({
    cli: ClaudeCodeSurfaceProbeSchema,
    installationId: z.string().min(1).nullable(),
    installationIdError: z.string().nullable(),
  })
  .strict();
export type ClaudeCodeProbeResult = z.infer<typeof ClaudeCodeProbeResultSchema>;

export interface ClaudeCodeInstallationProbe {
  probeClaudeCode(): Promise<ClaudeCodeProbeResult>;
}

export const ClaudeCodeHookStatusSchema = z
  .object({
    configured: z.boolean(),
    definitionDigest: z.string().min(1).nullable(),
    ownership: z.enum(['ABSENT', 'EXACT', 'PARTIAL_CONFLICT']).optional(),
    error: z.string().nullable(),
  })
  .strict();
export type ClaudeCodeHookStatus = z.infer<typeof ClaudeCodeHookStatusSchema>;

export interface ClaudeCodeHookProbe {
  probeClaudeCodeHooks(): Promise<ClaudeCodeHookStatus>;
}

export interface ClaudeCodeProbes {
  readonly installation: ClaudeCodeInstallationProbe;
  readonly hooks: ClaudeCodeHookProbe;
}

export interface ClaudeCodeProviderIntegration {
  readonly kind: 'claude-code-vnext';
  readonly detection: ClaudeCodeProbeResult;
  readonly hooks: ClaudeCodeHookStatus;
}

const ClaudeCodeProviderIntegrationSchema = z
  .object({
    kind: z.literal('claude-code-vnext'),
    detection: ClaudeCodeProbeResultSchema,
    hooks: ClaudeCodeHookStatusSchema,
  })
  .strict();

export function claudeCodeProviderIntegration(observation: AgentProviderObservation): ClaudeCodeProviderIntegration {
  const parsed = ClaudeCodeProviderIntegrationSchema.safeParse(observation.integration);
  if (!parsed.success) throw new Error('CLAUDE_CODE_PROVIDER_OBSERVATION_INVALID');
  return parsed.data;
}

export const CLAUDE_CODE_HOOK_NOT_PROBED: ClaudeCodeHookStatus = {
  configured: false,
  definitionDigest: null,
  error: 'hook probe has not run',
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

export function claudeCodeObservedState(
  detection: ClaudeCodeProbeResult,
  hooks: ClaudeCodeHookStatus,
  policy: ClaudeCodeCompatibilityPolicy,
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
      kind: 'claude-code-hooks',
      displayName: { zh: 'Sapilume Hook', en: 'Sapilume Hook' },
      configurationName: { zh: 'Hooks', en: 'Hooks' },
      installed: hooks.configured,
      version: detection.cli.version,
      configured: hooks.definitionDigest !== null,
    },
  };
  const result = (state: AgentConnectionState, reasonCode: keyof typeof CLAUDE_CODE_CONNECTION_REASONS | null): AgentObservedState => ({
    ...base,
    state,
    reason: reasonCode === null ? null : reason(reasonCode),
  });
  if (detection.installationIdError !== null || detection.cli.error !== null || hooks.error !== null) {
    return result('ERROR', 'CLAUDE_CODE_PROBE_FAILED');
  }
  if (detection.cli.version === null) return result('WAITING_FOR_AGENT', 'CLAUDE_CODE_NOT_FOUND');
  const versionOrder = compareVersions(detection.cli.version, policy.minSupportedVersion);
  if (versionOrder === null || versionOrder < 0) return result('INCOMPATIBLE', 'CLAUDE_CODE_VERSION_UNSUPPORTED');
  if (!hooks.configured) return result('CONNECTING', 'CLAUDE_CODE_HOOK_NOT_CONFIGURED');
  if (hooks.definitionDigest === null) return result('ERROR', 'CLAUDE_CODE_HOOK_DAMAGED');
  if (link.binding === null) return result('CONNECTING', 'CLAUDE_CODE_REBIND_REQUIRED');
  if (detection.installationId !== null && link.binding.agentInstallationId !== detection.installationId) {
    return result('REBIND_REQUIRED', 'BINDING_CONFLICT');
  }
  if (link.binding.observedPluginDefinitionDigest !== hooks.definitionDigest) {
    return result('CONNECTING', 'CLAUDE_CODE_HOOK_DAMAGED');
  }
  return (link.session?.activeNativeSessionIds.length ?? 0) > 0 ? result('CONNECTED', null) : result('DETACHED', null);
}
