import { describe, expect, it } from 'vitest';
import { AgentRuntimeClient } from './agent-runtime-client';
import { type ApiPath, BrowserSessionTransport } from './transport';

class AgentRuntimeTransport extends BrowserSessionTransport {
  readonly calls: Array<{ path: ApiPath; body: unknown; method: string }> = [];

  override enqueueCommand<T>(_resourceKey: string, operation: () => Promise<T>): Promise<T> {
    return operation();
  }

  override command(path: ApiPath, body?: unknown, method: 'POST' | 'PUT' | 'PATCH' | 'DELETE' = 'POST'): Promise<unknown> {
    this.calls.push({ path, body, method });
    if (path.endsWith('/end-coordination')) {
      return Promise.resolve({
        runId: 'run/1',
        runRevision: 3,
        outcome: 'ENDED',
        changed: true,
        closeReason: 'USER_END_COORDINATION',
      });
    }
    return Promise.resolve({
      runId: 'run/1',
      runRevision: 4,
      changed: true,
      dismissedReasons: ['EVIDENCE_GAP_OR_CONFLICT'],
    });
  }
}

describe('AgentRuntimeClient commands', () => {
  it('uses the canonical end and bodyless dismissal routes', async () => {
    const transport = new AgentRuntimeTransport();
    const client = new AgentRuntimeClient(transport);

    await client.endCoordination('run/1', {
      commandId: '11111111-1111-4111-8111-111111111111',
      expectedRevision: 2,
    });
    await client.dismissSuggestion('run/1', 'EVIDENCE_GAP_OR_CONFLICT');

    expect(transport.calls).toEqual([
      {
        path: '/api/v1/agent-runs/run%2F1/end-coordination',
        body: { commandId: '11111111-1111-4111-8111-111111111111', expectedRevision: 2 },
        method: 'POST',
      },
      {
        path: '/api/v1/agent-runs/run%2F1/suggestion-dismissals/EVIDENCE_GAP_OR_CONFLICT',
        body: undefined,
        method: 'PUT',
      },
    ]);
  });
});
