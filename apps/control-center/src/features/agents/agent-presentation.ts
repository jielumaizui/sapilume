import type { DataUseOverview } from '@sapilume/core/control-center/data-lifecycle-contract';
import {
  dataUseGrantCovers,
  exactDataUseScope,
  type DataUseKind,
} from '@sapilume/core/data-lifecycle-contract';
import type {
  AgentEvidenceGrade,
  AgentEvidenceLimitation,
  AgentListEntry,
  ProviderAgentListEntry,
} from '@sapilume/core/agent-connection-contract';
import type { Locale } from '@sapilume/core/user-control-contract';
import type { StatusTone } from '../../components/StatusBadge';

interface LocalizedText {
  readonly zh: string;
  readonly en: string;
}

const EVIDENCE_TEXT: Record<AgentEvidenceGrade, LocalizedText> = {
  NATIVE_FULL_VERIFIED: { zh: '原生界面完整验证', en: 'Native surface fully verified' },
  MANAGED_SURFACE_FULL_VERIFIED: { zh: '托管界面完整验证', en: 'Managed surface fully verified' },
  IMPLEMENTED_VERIFICATION_PENDING: { zh: '实现或验证尚未闭合', en: 'Implementation or verification pending' },
  UPSTREAM_SURFACE_BLOCKED: { zh: '受上游界面阻断', en: 'Blocked by the upstream surface' },
  UNSUPPORTED_PLATFORM_UPSTREAM: { zh: '上游明确不支持', en: 'Unsupported by upstream' },
  UPSTREAM_PLATFORM_SUPPORT_UNVERIFIED: { zh: '上游平台支持尚未实证', en: 'Upstream platform support unverified' },
  INSTALLATION_REPAIR_REQUIRED: { zh: '安装需要修复', en: 'Installation repair required' },
  NATIVE_TUI_CONTEXT_AND_HOST_NOTICE_VERIFIED: {
    zh: '原生 TUI Context 与宿主提示已验证',
    en: 'Native TUI Context and host notice verified',
  },
  NATIVE_TUI_CONTEXT_AND_BEHAVIOR_VERIFIED: {
    zh: '原生 TUI Context 与行为改变已验证',
    en: 'Native TUI Context and behavior verified',
  },
  NATIVE_GATEWAY_CONTEXT_VERIFIED: {
    zh: '原生 Gateway Context 已验证',
    en: 'Native Gateway Context verified',
  },
  NATIVE_TUI_CONTEXT_VERIFIED: {
    zh: '原生 TUI Context 已验证',
    en: 'Native TUI Context verified',
  },
};

const LIMITATION_TEXT: Record<AgentEvidenceLimitation, LocalizedText> = {
  FULL_ADAPTER_PENDING: { zh: '完整 adapter 尚未交付', en: 'Full adapter pending' },
  HISTORY_VERSION_PINNED: { zh: '历史读取绑定已验证版本', en: 'History reader is version-pinned' },
  USER_NOTICE_MODEL_MEDIATED: { zh: '用户提示由模型响应承载', en: 'User notice is model-mediated' },
  WINDOWS_REAL_VALIDATION_PENDING: { zh: '真实 Windows 验收待执行', en: 'Real Windows validation pending' },
  WINDOWS_EARLY_BETA: { zh: 'Windows 支持为上游早期 Beta', en: 'Upstream Windows support is early beta' },
  WINDOWS_REQUIRES_GIT_BASH: { zh: 'Windows 需要 Git Bash', en: 'Windows requires Git Bash' },
  WINDOWS_CLI_UNSUPPORTED_UPSTREAM: { zh: '上游 CLI 不支持 Windows', en: 'Upstream CLI does not support Windows' },
  UPSTREAM_RUNTIME_BLOCKED: { zh: '上游运行时限制阻断实证', en: 'Upstream runtime blocks verification' },
  NATIVE_RUNTIME_PACKAGE_UNAVAILABLE: { zh: '原生运行时包当前不可获得', en: 'Native runtime package is currently unavailable' },
  NATIVE_TURN_IDENTITY_UNAVAILABLE: { zh: '原生界面没有可验证的 turn 身份', en: 'Native surface has no verifiable turn identity' },
  WSL_OPTION_AVAILABLE: { zh: 'Windows 可使用 WSL 路径', en: 'WSL path is available on Windows' },
  SESSION_LIFECYCLE_PARTIAL: { zh: '部分 session 生命周期仍待闭合', en: 'Some session lifecycle evidence is pending' },
};

export interface AgentEvidenceSummary {
  readonly key: string;
  readonly surface: string;
  readonly version: string;
  readonly contractVersion: string | null;
  readonly grade: string;
  readonly platforms: string;
  readonly limitations: readonly string[];
}

function platformText(platform: {
  os: string;
  arch: string;
  environment: string;
}): string {
  const environment = platform.environment === 'NATIVE' ? '' : ` ${platform.environment}`;
  return `${platform.os} ${platform.arch}${environment}`;
}

export function agentEvidenceSummaries(
  agent: AgentListEntry,
  locale: Locale,
): readonly AgentEvidenceSummary[] {
  const groups = new Map<string, AgentEvidenceSummary & { platformValues: string[] }>();
  for (const surface of agent.surfaces) {
    for (const evidence of surface.evidence) {
      const contractVersion = evidence.contractVersion;
      const limitations = evidence.limitations.map((code) => LIMITATION_TEXT[code][locale]);
      const identity = JSON.stringify([
        surface.surfaceId,
        evidence.productVersionRange,
        contractVersion,
        evidence.evidenceGrade,
        evidence.limitations,
      ]);
      const existing = groups.get(identity);
      const platform = platformText(evidence.platform);
      if (existing !== undefined) {
        existing.platformValues.push(platform);
        continue;
      }
      const { minimumInclusive, maximumInclusive } = evidence.productVersionRange;
      groups.set(identity, {
        key: identity,
        surface: `${surface.kind} · ${surface.surfaceId}`,
        version: minimumInclusive === maximumInclusive
          ? minimumInclusive
          : `${minimumInclusive}–${maximumInclusive}`,
        contractVersion,
        grade: EVIDENCE_TEXT[evidence.evidenceGrade][locale],
        platforms: '',
        platformValues: [platform],
        limitations,
      });
    }
  }
  return [...groups.values()].map(({ platformValues, ...group }) => ({
    ...group,
    platforms: platformValues.join(' · '),
  }));
}

export function agentAvailableVersion(agent: ProviderAgentListEntry): string | null {
  return agent.provider.observed.surfaces.find(
    (surface) => surface.detected && surface.version !== null,
  )
    ?.version ?? null;
}

export function agentReason(agent: ProviderAgentListEntry, locale: Locale) {
  return agent.provider.observed.reason?.[locale] ?? null;
}

export function agentObservedTone(
  state: ProviderAgentListEntry['provider']['observed']['state'],
): StatusTone {
  if (state === 'CONNECTED') return 'healthy';
  if (state === 'CONNECTING') return 'progress';
  if (state === 'INCOMPATIBLE' || state === 'ERROR' || state === 'REBIND_REQUIRED') {
    return 'attention';
  }
  return 'limited';
}

function eligible(
  dataUses: readonly DataUseOverview[],
  useKind: DataUseKind,
  agentRegistrationId: string,
): boolean {
  const request = exactDataUseScope({ agent: agentRegistrationId });
  return dataUses
    .find((overview) => overview.useKind === useKind)
    ?.grants.some((grant) =>
      grant.state === 'granted' && dataUseGrantCovers(useKind, grant.scope, request))
    ?? false;
}

export function agentPermissionSummary(
  dataUses: readonly DataUseOverview[],
  agentRegistrationId: string,
): { readonly capture: boolean; readonly historyRead: boolean; readonly contextDelivery: boolean } {
  return {
    capture: eligible(dataUses, 'NEW_CONVERSATION_CAPTURE', agentRegistrationId),
    historyRead: eligible(dataUses, 'CONVERSATION_HISTORY_READ', agentRegistrationId),
    contextDelivery: eligible(dataUses, 'CONTEXT_DELIVERY', agentRegistrationId),
  };
}

export function agentGapCount(
  agent: ProviderAgentListEntry,
): number {
  return agent.provider.openGapCount;
}
