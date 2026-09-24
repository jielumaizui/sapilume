import type { AgentRunDetailResponse } from '@sapilume/core/control-center/agent-runtime-contract';
import type { Locale } from '@sapilume/core/user-control-contract';

type Exposure = AgentRunDetailResponse['exposures'][number];
type RunFactKind = AgentRunDetailResponse['facts'][number]['kind'];
type ContextState = Pick<Exposure, 'status' | 'outcome'>;

function text(locale: Locale, zh: string, en: string): string {
  return locale === 'zh' ? zh : en;
}

export function runRequestKindText(kind: Exposure['requestKind'], locale: Locale): string {
  return kind === 'INITIAL' ? text(locale, '初始 Context', 'Initial Context') : text(locale, '显式 Context 刷新', 'Explicit Context refresh');
}

export function runContextStateText(exposure: ContextState | null, locale: Locale): string {
  if (exposure === null) return text(locale, '未交付 Context', 'No Context delivery');
  if (exposure.status === 'PREPARING') return text(locale, 'Context 准备中', 'Context in progress');
  switch (exposure.outcome) {
    case 'PREPARED':
      return text(locale, 'Context 已准备', 'Context prepared');
    case 'EMPTY':
      return text(locale, 'Context 为空', 'Context empty');
    case 'TIMEOUT':
      return text(locale, 'Context 已超时', 'Context timed out');
    case 'INDEX_STALE':
      return text(locale, 'Context 索引当前不可用', 'Context index unavailable');
    case 'UNAVAILABLE':
      return text(locale, 'Context 当前不可用', 'Context unavailable');
    case 'REJECTED':
      return text(locale, 'Context 未获授权', 'Context not authorized');
    default:
      return text(locale, 'Context 结果不可用', 'Context outcome unavailable');
  }
}

export function runHandoffText(handoff: Exposure['handoff'], locale: Locale): string {
  switch (handoff) {
    case 'REPORTED':
      return text(locale, 'Connector 已报告交接；未观察 Agent 是否实际使用', 'Handoff reported; Agent use was not observed');
    case 'FAILED':
      return text(locale, 'Context 交接失败', 'Context handoff failed');
    case 'UNCONFIRMED':
      return text(locale, 'Context 交接未确认', 'Context handoff unconfirmed');
    case 'NOT_ATTEMPTED':
      return text(locale, '未尝试 Context 交接', 'Context handoff not attempted');
  }
}

export function runFeedbackCountText(count: number, locale: Locale): string {
  if (locale === 'zh') return `${count} 条反馈`;
  return `${count} feedback ${count === 1 ? 'note' : 'notes'}`;
}

export function runFactKindText(kind: RunFactKind, locale: Locale): string {
  switch (kind) {
    case 'SOURCE_TURN':
      return text(locale, '来源轮次', 'Source turn');
    case 'SOURCE_RESULT':
      return text(locale, '来源结果', 'Source result');
    case 'CONTEXT_COGNITION':
      return text(locale, 'Context 引用', 'Context reference');
    case 'USER_FEEDBACK':
      return text(locale, '用户反馈', 'User feedback');
  }
}
