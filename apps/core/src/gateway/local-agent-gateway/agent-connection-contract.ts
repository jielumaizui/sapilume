import { z } from 'zod';
import {
  AgentConnectionPreferenceSchema,
  SupportedAgentTypeSchema,
} from '../../modules/user-control/user-control-contract.js';

/**
 * AgentConnectionState vocabulary (v2.2). The LocalAgentGateway observes
 * these; they are never persisted as UserControl truth. F0-03 produces only
 * WAITING_FOR_AGENT / CONNECTING / INCOMPATIBLE / ERROR; the rest arrive with
 * their binding/session slices.
 */
export const AgentConnectionStateSchema = z.enum([
  'WAITING_FOR_AGENT',
  'CONNECTING',
  'CONNECTED',
  'DETACHED',
  'REBIND_REQUIRED',
  'INCOMPATIBLE',
  'ERROR',
]);
export type AgentConnectionState = z.infer<typeof AgentConnectionStateSchema>;

/** Reason codes the gateway can report in F0-03. New codes join with their owning slice. */
export const AgentConnectionReasonCodeSchema = z.enum([
  'CODEX_NOT_FOUND',
  'CODEX_PROBE_FAILED',
  'CODEX_VERSION_UNSUPPORTED',
  'CODEX_SURFACE_UNSUPPORTED',
  'CODEX_PLUGIN_NOT_INSTALLED',
]);
export type AgentConnectionReasonCode = z.infer<typeof AgentConnectionReasonCodeSchema>;

export const AgentObservedStateSchema = z
  .object({
    state: AgentConnectionStateSchema,
    reasonCode: AgentConnectionReasonCodeSchema,
    cliVersion: z.string().min(1).nullable(),
    desktopVersion: z.string().min(1).nullable(),
    ideExtensionDetected: z.boolean(),
  })
  .strict();
export type AgentObservedState = z.infer<typeof AgentObservedStateSchema>;

export const AgentListEntrySchema = z
  .object({
    agentRegistrationId: z.string().min(1),
    agentType: SupportedAgentTypeSchema,
    displayName: z.string().min(1),
    preference: AgentConnectionPreferenceSchema,
    observed: AgentObservedStateSchema,
  })
  .strict();
export type AgentListEntry = z.infer<typeof AgentListEntrySchema>;

export interface AgentConnectionStateText {
  readonly zh: string;
  readonly en: string;
}

export const AGENT_CONNECTION_STATE_TEXT: Record<AgentConnectionState, AgentConnectionStateText> =
  {
    WAITING_FOR_AGENT: { zh: '未检测到', en: 'Not detected' },
    CONNECTING: { zh: '连接中', en: 'Connecting' },
    CONNECTED: { zh: '已连接', en: 'Connected' },
    DETACHED: { zh: '已断开', en: 'Detached' },
    REBIND_REQUIRED: { zh: '需要重新绑定', en: 'Rebind required' },
    INCOMPATIBLE: { zh: '不兼容', en: 'Incompatible' },
    ERROR: { zh: '错误', en: 'Error' },
  };

export interface AgentConnectionReasonText {
  readonly title: string;
  readonly impact: string;
  readonly action: string;
}

export interface AgentConnectionReasonEntry {
  readonly zh: AgentConnectionReasonText;
  readonly en: AgentConnectionReasonText;
}

/**
 * Single reason/action registry: bilingual title, user impact and one
 * preferred next action per reason code. The UI renders from this registry
 * and never translates business states on its own.
 */
export const AGENT_CONNECTION_REASON_REGISTRY: Record<
  AgentConnectionReasonCode,
  AgentConnectionReasonEntry
> = {
  CODEX_NOT_FOUND: {
    zh: {
      title: '未检测到 Codex CLI 或桌面端',
      impact: 'Sapilume 不会采集对话或提供 Context。',
      action: '安装或启动 Codex CLI/桌面端后重启 Sapilume 即可重新检测。',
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
      impact: '当前 Codex 版本缺少 Sapilume 所需的稳定 Hook/Plugin 能力，无法接入。',
      action: '升级 Codex 后重启 Sapilume 重新检测。',
    },
    en: {
      title: 'Unsupported Codex version',
      impact: 'This Codex version lacks the stable Hook/Plugin surface Sapilume needs.',
      action: 'Upgrade Codex, then restart Sapilume to detect again.',
    },
  },
  CODEX_SURFACE_UNSUPPORTED: {
    zh: {
      title: '仅检测到不受支持的 Codex IDE 扩展',
      impact: 'IDE 扩展没有可用的 Hook 接入面，Sapilume 不会通过它采集或提供 Context。',
      action: '请使用 Codex CLI 或桌面端；IDE 支持将在后续版本评估。',
    },
    en: {
      title: 'Only an unsupported Codex IDE extension was found',
      impact: 'The IDE extension has no Hook surface; Sapilume will not capture or deliver through it.',
      action: 'Use the Codex CLI or desktop app; IDE support will be evaluated in a later release.',
    },
  },
  CODEX_PLUGIN_NOT_INSTALLED: {
    zh: {
      title: '等待安装 Sapilume Codex 插件',
      impact: '尚未建立连接，不会采集对话、读取历史或提供 Context。',
      action: '插件安装与 Hook 信任确认随 Connector 设置提供。',
    },
    en: {
      title: 'Waiting for the Sapilume Codex plugin',
      impact: 'Not connected yet; no conversation capture, history read or context delivery.',
      action: 'Plugin installation and the Hook trust prompt arrive with connector setup.',
    },
  },
};
