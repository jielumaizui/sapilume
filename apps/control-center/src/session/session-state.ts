import type { AgentsCommandResponse, ControlCenterSession } from '@sapilume/core/control-center/system-contract';
import type { DataUseOverview } from '@sapilume/core/control-center/data-lifecycle-contract';
import type { UserControlState } from '@sapilume/core/user-control-contract';

/** Identity of transient browser work; ordinary snapshot refreshes do not change it. */
export function sessionIdentity(session: ControlCenterSession | null): string {
  return session === null ? 'no-session' : JSON.stringify([session.installationId, session.userControl.userId, session.sessionId]);
}

export function sessionCacheRevision(session: ControlCenterSession | null, space: keyof ControlCenterSession['readModels']): string {
  if (session === null) return 'no-session';
  const descriptor = session.readModels[space];
  return [
    sessionIdentity(session),
    descriptor.displayCacheGeneration,
    descriptor.permissionGeneration,
    descriptor.deletionGeneration,
    descriptor.schemaVersion,
    descriptor.ownerWatermark,
  ].join(':');
}

/** Forms survive content refreshes, but never a different session or read-access boundary. */
export function sessionInteractionRevision(session: ControlCenterSession | null, space: keyof ControlCenterSession['readModels']): string {
  if (session === null) return 'no-session';
  const descriptor = session.readModels[space];
  return [sessionIdentity(session), descriptor.permissionGeneration, descriptor.deletionGeneration, descriptor.schemaVersion].join(':');
}

export function replaceUserControl(current: ControlCenterSession, userControl: UserControlState): ControlCenterSession {
  return { ...current, userControl };
}

export function replaceAgents(current: ControlCenterSession, result: AgentsCommandResponse): ControlCenterSession {
  return {
    ...current,
    agents: result.agents,
    needsAttention: result.needsAttention,
    diagnostics: result.diagnostics,
  };
}

export function replaceDataUses(current: ControlCenterSession, dataUses: readonly DataUseOverview[]): ControlCenterSession {
  return { ...current, dataUses: [...dataUses] };
}
