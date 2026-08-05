import { z } from 'zod';
import {
  AgentConnectionReasonCodeSchema,
  AgentConnectionStateSchema,
  AgentObservedStateSchema,
  type AgentConnectionReasonCode,
  type AgentConnectionState,
} from '@sapilume/contracts/connector-contract';
import {
  AgentConnectionPreferenceSchema,
  AgentProjectMappingSchema,
  SupportedAgentTypeSchema,
} from '../../modules/user-control/user-control-contract.js';

// The state/reason/observed wire vocabulary is owned by @sapilume/contracts
// (shared with the Codex bridges); this module re-exports it so browser and
// core consumers keep one definition.
export {
  AgentConnectionReasonCodeSchema,
  AgentConnectionStateSchema,
  AgentObservedStateSchema,
} from '@sapilume/contracts/connector-contract';
export type {
  AgentConnectionReasonCode,
  AgentConnectionState,
  AgentObservedState,
} from '@sapilume/contracts/connector-contract';

export const AgentListEntrySchema = z
  .object({
    agentRegistrationId: z.string().min(1),
    agentType: SupportedAgentTypeSchema,
    displayName: z.string().min(1),
    preference: AgentConnectionPreferenceSchema,
    defaultProjectId: z.string().min(1).nullable(),
    projectMappings: z.array(AgentProjectMappingSchema),
    observed: AgentObservedStateSchema,
  })
  .strict();
export type AgentListEntry = z.infer<typeof AgentListEntrySchema>;

export interface AgentConnectionStateText {
  readonly zh: string;
  readonly en: string;
}

export const AGENT_CONNECTION_STATE_TEXT: Record<
  AgentConnectionState,
  AgentConnectionStateText
> = {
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
  CODEX_PLUGIN_DISABLED: {
    zh: {
      title: 'Sapilume Codex 插件已被禁用',
      impact: '插件在 Codex 中被关闭，Hook 不会运行，不会采集对话或提供 Context。',
      action: '在 Codex 的 /plugins 中重新启用 Sapilume 插件。',
    },
    en: {
      title: 'Sapilume Codex plugin is disabled',
      impact: 'The plugin is turned off in Codex; hooks do not run and nothing is captured.',
      action: 'Re-enable the Sapilume plugin under /plugins in Codex.',
    },
  },
  CODEX_PLUGIN_VERSION_MISMATCH: {
    zh: {
      title: 'Sapilume Codex 插件版本不匹配',
      impact: '已安装的插件版本与当前 Sapilume 期望的版本不一致，无法保证接入行为正确。',
      action: '通过 Connector 设置修复插件后重启 Sapilume。',
    },
    en: {
      title: 'Sapilume Codex plugin version mismatch',
      impact: 'The installed plugin version differs from what this Sapilume build expects.',
      action: 'Repair the plugin from connector setup, then restart Sapilume.',
    },
  },
  CODEX_HOOK_TRUST_REQUIRED: {
    zh: {
      title: '需要在 Codex 中确认 Hook 信任',
      impact: '信任确认前 Codex 会跳过 Sapilume 的 Hook，不会采集对话或提供 Context。',
      action: '在 Codex 中打开 /hooks，审查并信任 Sapilume 插件的 Hook；插件更新后需重新确认一次。',
    },
    en: {
      title: 'Hook trust confirmation required in Codex',
      impact: 'Until trusted, Codex skips the Sapilume hooks; nothing is captured or delivered.',
      action: 'Open /hooks in Codex, review and trust the Sapilume plugin hooks. Plugin updates ask once again.',
    },
  },
  BINDING_AUTO_REPAIRED: {
    zh: {
      title: '本机绑定已自动修复',
      impact: '丢失的绑定凭据已为同一台已知 Codex 安装重新签发，无需任何操作。',
      action: '无需操作。',
    },
    en: {
      title: 'Local binding repaired automatically',
      impact: 'A lost binding credential was re-issued for the same known Codex installation.',
      action: 'No action needed.',
    },
  },
  BINDING_CONFLICT: {
    zh: {
      title: 'Codex 安装身份冲突',
      impact: '当前 Codex 安装与已保存的绑定不一致，Sapilume 已停止自动重连，不会采集或提供 Context。',
      action: '确认这是你的 Codex 安装后，在下方执行"重新绑定"。',
    },
    en: {
      title: 'Codex installation identity conflict',
      impact: 'This Codex installation does not match the saved binding; automatic reconnect is stopped.',
      action: 'Confirm this is your Codex installation, then choose "Rebind" below.',
    },
  },
};

/** Every Needs Attention issue code the backend can produce. */
export const NEEDS_ATTENTION_CODES = ['CONNECTOR_GAP', 'AGENT_REPROBE_FAILED'] as const;
export type NeedsAttentionCode = (typeof NEEDS_ATTENTION_CODES)[number];

/** Bilingual text + preferred action for Needs Attention issue codes. */
export const NEEDS_ATTENTION_REGISTRY: Record<NeedsAttentionCode, AgentConnectionReasonEntry> = {
  CONNECTOR_GAP: {
    zh: {
      title: '部分对话事件未能处理',
      impact: 'core 不可用期间到达的 Hook 事件未被接收；已记录的对话不受影响。',
      action: '确认 core 正在运行；若反复出现，运行 sapilume doctor 查看本机诊断。',
    },
    en: {
      title: 'Some conversation events could not be processed',
      impact: 'Hook events that arrived while core was down were not accepted; recorded conversations are unaffected.',
      action: 'Make sure core is running; if this repeats, run sapilume doctor for local diagnostics.',
    },
  },
  AGENT_REPROBE_FAILED: {
    zh: {
      title: '恢复后重新检测 Agent 失败',
      impact: '备份恢复已完成，但恢复后的 Agent 状态可能不是最新的。',
      action: '在 Agents 区点“重新检测”；若仍失败，运行 sapilume doctor 查看本机诊断。',
    },
    en: {
      title: 'Agent re-detection failed after a restore',
      impact: 'The restore completed, but agent state may be stale afterwards.',
      action: 'Use "Re-detect" in the Agents section; if it keeps failing, run sapilume doctor for local diagnostics.',
    },
  },
};
