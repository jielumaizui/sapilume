import { describe, expect, it, vi } from 'vitest';
import { requestWorkBuddyContext, workBuddyMcpIdentity, WorkBuddyRunContextInput, type WorkBuddyMcpPort } from './mcp.js';
const args = { runId: 'synthetic-run', baseExposureId: 'exposure', requestId: '9a85e60d-5941-49c3-9c18-cb227e282361', queryText: 'synthetic query' };
const meta = { 'workbuddy.ai/conversationId': 'native-session', 'workbuddy.ai/requestId': 'native-turn', future: true };
describe('native WorkBuddy MCP Context binding', () => {
  it('takes identity only from native metadata and rejects model identity substitution', () => {
    expect(workBuddyMcpIdentity(meta)).toEqual({ nativeSessionId: 'native-session', nativeTurnId: 'native-turn' });
    expect(() => workBuddyMcpIdentity({})).toThrow('WORKBUDDY_IDENTITY_INVALID');
    expect(() => WorkBuddyRunContextInput.parse({ ...args, nativeBinding: meta })).toThrow();
  });
  it('does not bootstrap when native metadata is absent, and passes the exact native tuple to Core', async () => {
    const client = {
      bootstrap: vi.fn(async () => ({ outcome: 'CONNECTED', bindingKeychainAccount: 'synthetic-binding' })),
      requestRunContext: vi.fn(async () => ({ outcome: 'EMPTY', exposureId: 'next' })),
      status: vi.fn(),
    };
    const port = { client, installationId: 'synthetic-installation', bindingSecret: vi.fn(async () => 'synthetic-secret') } as unknown as WorkBuddyMcpPort;
    await expect(requestWorkBuddyContext(args, {}, port)).rejects.toThrow();
    expect(client.bootstrap).not.toHaveBeenCalled();
    await expect(requestWorkBuddyContext(args, meta, port)).resolves.toMatchObject({ outcome: 'EMPTY' });
    expect(client.requestRunContext).toHaveBeenCalledWith(
      expect.objectContaining({ ...args, nativeBinding: { nativeSessionId: 'native-session', nativeTurnId: 'native-turn' } }),
      'synthetic-secret',
    );
  });
});
