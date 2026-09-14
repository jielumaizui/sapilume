import { type ConfigurationHistoryPageRequest, type ConfigurationStore, ConfigurationValueInvalid } from '../../application/configuration-store.js';

export const AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_KEY = 'agentRuntime.contextRefreshLimit';
export const AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_DEFAULT = 2;
export const AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_MIN = 0;
export const AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_MAX = 2;

/** Typed owner for the one AgentRuntime NEXT_RUN setting. */
export class AgentRuntimeConfiguration {
  constructor(private readonly store: ConfigurationStore) {}

  view() {
    const saved = this.store.readValue(AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_KEY);
    if (saved === null || saved.valueJson === null) {
      return {
        savedValue: null,
        effectiveValue: AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_DEFAULT,
        revision: saved?.revision ?? 0,
        updatedAtMs: saved?.updatedAtMs ?? null,
      };
    }
    const value: unknown = JSON.parse(saved.valueJson);
    if (!Number.isInteger(value)) throw new ConfigurationValueInvalid(AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_KEY, 'stored value is not an integer');
    return { savedValue: value as number, effectiveValue: value as number, revision: saved.revision, updatedAtMs: saved.updatedAtMs };
  }

  configure(value: number, expectedRevision: number): number {
    if (!Number.isInteger(value) || value < AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_MIN || value > AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_MAX) {
      throw new ConfigurationValueInvalid(
        AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_KEY,
        `integer ${AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_MIN}-${AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_MAX} required`,
      );
    }
    return this.store.saveValue({
      key: AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_KEY,
      valueJson: JSON.stringify(value),
      expectedRevision,
      applyMode: 'NEXT_RUN',
    });
  }

  reset(expectedRevision: number): number {
    return this.store.resetValue({ key: AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_KEY, expectedRevision, applyMode: 'NEXT_RUN' });
  }

  recordRejected(expectedRevision: number, reasonCode: 'VALUE_INVALID' | 'REVISION_CONFLICT'): void {
    this.store.recordRejectedRevision({ key: AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_KEY, expectedRevision, applyMode: 'NEXT_RUN', reasonCode });
  }

  history(input: ConfigurationHistoryPageRequest) {
    return this.store.listRevisions(AGENT_RUNTIME_CONTEXT_REFRESH_LIMIT_KEY, input);
  }
}
