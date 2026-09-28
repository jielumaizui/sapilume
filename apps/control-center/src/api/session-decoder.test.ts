import { exactDataUseScope } from '@sapilume/core/data-lifecycle-contract';
import { ControlCenterSessionSchema } from '@sapilume/core/control-center/system-contract';
import { describe, expect, it } from 'vitest';
import { sessionFixture } from '../test-support/session-fixture';
import { decodeSession } from './session-decoder';

function largeSession() {
  const session = sessionFixture();
  session.dataUses[0]!.grants = Array.from({ length: 1_000 }, (_, index) => ({
    permissionId: `permission-${index}`,
    useKind: 'NEW_CONVERSATION_CAPTURE' as const,
    scope: exactDataUseScope({ operation: `operation-${index}` }),
    state: 'granted' as const,
    generation: index + 1,
    retentionPolicy: 'KEEP_UNTIL_USER_DELETES' as const,
    createdAtMs: index,
    updatedAtMs: index,
  }));
  return session;
}

describe('browser session decoding', () => {
  it('retains the canonical result while yielding to pending browser work for a large grant set', async () => {
    const input = largeSession();
    let browserTurn = false;
    const timer = setTimeout(() => {
      browserTurn = true;
    }, 0);
    try {
      const result = await decodeSession(input, false);
      expect(browserTurn).toBe(true);
      expect(result).toEqual(ControlCenterSessionSchema.parse(input));
      expect(result.dataUses[0]!.grants).toHaveLength(1_000);
    } finally {
      clearTimeout(timer);
    }
  });

  it('rejects an invalid grant at the end of the complete set and unknown envelope fields', async () => {
    const input = largeSession();
    input.dataUses[0]!.grants[999]!.generation = -1;
    await expect(decodeSession(input, false)).rejects.toThrow();
    await expect(decodeSession({ ...largeSession(), unexpected: true }, false)).rejects.toThrow();
  });

  it('validates bootstrap credentials and preserves the small-session contract', async () => {
    const session = sessionFixture();
    await expect(decodeSession(session, false)).resolves.toEqual(session);
    const bootstrap = { ...largeSession(), sessionToken: 'a'.repeat(32) };
    await expect(decodeSession(bootstrap, true)).resolves.toEqual(bootstrap);
    await expect(decodeSession({ ...bootstrap, sessionToken: 'short' }, true)).rejects.toThrow();
  });
});
