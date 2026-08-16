import type { ControlCenterSession } from '@sapilume/core/control-center/system-contract';
import type { StringKey } from '../i18n';

export type SystemHealth =
  | 'failed'
  | 'needs-attention'
  | 'limited'
  | 'in-progress'
  | 'healthy';

export type SystemHealthTone = 'failed' | 'attention' | 'limited' | 'progress' | 'healthy';

export const SYSTEM_HEALTH_LABELS: Readonly<Record<SystemHealth, StringKey>> = {
  failed: 'statusFailed',
  'needs-attention': 'statusNeedsAttention',
  limited: 'statusLimited',
  'in-progress': 'statusInProgress',
  healthy: 'statusHealthy',
};

export const SYSTEM_HEALTH_TONES: Readonly<Record<SystemHealth, SystemHealthTone>> = {
  failed: 'failed',
  'needs-attention': 'attention',
  limited: 'limited',
  'in-progress': 'progress',
  healthy: 'healthy',
};

const LIMITED_AGENT_STATES = new Set([
  'WAITING_FOR_AGENT',
  'DETACHED',
  'REBIND_REQUIRED',
  'INCOMPATIBLE',
  'ERROR',
]);

/** Summarizes owner state without becoming another business-state owner. */
export function deriveSystemHealth(
  session: Pick<ControlCenterSession, 'agents' | 'diagnostics' | 'needsAttention'>,
): SystemHealth {
  if (session.diagnostics.failedJobs > 0) return 'failed';
  if (session.needsAttention.totalCount > 0) return 'needs-attention';
  if (
    session.agents.some(
      (agent) =>
        agent.provider !== null
        && agent.provider.preference === 'enabled'
        && LIMITED_AGENT_STATES.has(agent.provider.observed.state),
    )
  ) {
    return 'limited';
  }
  if (session.diagnostics.pendingJobs > 0) return 'in-progress';
  return 'healthy';
}
