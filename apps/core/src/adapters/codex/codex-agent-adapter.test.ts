import { describe, expect, it, vi } from 'vitest';
import type { ContextDeliveryRequest } from '@sapilume/contracts/connector-contract';
import { CodexAgentAdapter } from './codex-agent-adapter.js';

describe('Codex Agent adapter boundary', () => {
  it('preserves the caller cancellation identity at the v13 Context seam', async () => {
    const signal = new AbortController().signal;
    const request: ContextDeliveryRequest = {
      agentType: 'codex',
      codexInstallationId: 'installation-1',
      nativeSessionId: 'session-1',
      nativeTurnId: 'turn-1',
      taskText: 'Use the current cancellation identity',
      cwdHint: null,
    };
    const deliver = vi.fn().mockResolvedValue({ outcome: 'TIMEOUT' });
    const adapter = Object.assign(Object.create(CodexAgentAdapter.prototype), {
      contextExchange: { deliver },
    }) as CodexAgentAdapter;

    await adapter.handleContextDelivery(request, 'binding-secret', signal);

    expect(deliver).toHaveBeenCalledWith(request, 'binding-secret', signal);
  });
});
