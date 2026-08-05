import type { AgentListEntry } from '@sapilume/core/agent-connection-contract';
import type { StatusTone } from '../../components/StatusBadge';

export function agentObservedTone(
  state: AgentListEntry['observed']['state'],
): StatusTone {
  if (state === 'CONNECTED') return 'healthy';
  if (state === 'CONNECTING') return 'progress';
  if (state === 'INCOMPATIBLE' || state === 'ERROR' || state === 'REBIND_REQUIRED') {
    return 'attention';
  }
  return 'limited';
}
