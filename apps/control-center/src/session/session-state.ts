import type {
  AgentsCommandResponse,
  ControlCenterSession,
} from '@sapilume/core/control-center/system-contract';
import type { DataUseOverview } from '@sapilume/core/control-center/data-lifecycle-contract';
import type { UserControlState } from '@sapilume/core/user-control-contract';

export function replaceUserControl(
  current: ControlCenterSession,
  userControl: UserControlState,
): ControlCenterSession {
  return { ...current, userControl };
}

export function replaceAgents(
  current: ControlCenterSession,
  result: AgentsCommandResponse,
): ControlCenterSession {
  return {
    ...current,
    agents: result.agents,
    needsAttention: result.needsAttention,
    diagnostics: result.diagnostics,
  };
}

export function replaceDataUses(
  current: ControlCenterSession,
  dataUses: readonly DataUseOverview[],
): ControlCenterSession {
  return { ...current, dataUses: [...dataUses] };
}
