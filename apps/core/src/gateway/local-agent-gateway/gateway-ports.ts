import type { DataEligibilityRequest } from '../../modules/data-lifecycle/data-lifecycle.js';
import { type DataEligibility } from '../../modules/data-lifecycle/data-lifecycle-contract.js';
import type { AgentSessionRecord } from './agent-session-store.js';

/** Narrow DataLifecycle reads consumed by the local gateway composition. */
export interface GatewayDataLifecyclePort {
  /** Scoped default-deny check; the gateway never caches or derives eligibility. */
  checkEligibility(request: DataEligibilityRequest): DataEligibility;
  deletionBarrierFor(targetType: 'source', targetKey: string): { generation: number; sourceGeneration: number } | null;
}

/** Process-memory observation of the current Core epoch's Agent sessions. */
export interface AgentSessionStore {
  closeAllOpen(): void;
  closeOpen(agentRegistrationId: string): void;
  findOpen(agentRegistrationId: string): AgentSessionRecord | null;
  observeNativeSession(agentRegistrationId: string, nativeSessionId: string): AgentSessionRecord;
  endNativeSession(agentRegistrationId: string, nativeSessionId: string): boolean;
  openNext(agentRegistrationId: string, connectorInstallationId: string, agentSessionId: string, nativeSessionId: string): AgentSessionRecord;
}
