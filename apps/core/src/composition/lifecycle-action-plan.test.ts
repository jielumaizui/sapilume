import { describe, expect, it } from 'vitest';
import { buildLifecycleActionPlan, credentialPresenceState, lifecycleStateBytes } from './lifecycle-action-plan.js';

describe('lifecycle action plan owner', () => {
  it('binds consecutive ordinals to the one deterministic before/after path mapping', () => {
    const result = buildLifecycleActionPlan('actions.scj1', [
      {
        ownerKind: 'CREDENTIAL',
        actionKind: 'CREATE',
        objectRef: 'service\u0000account',
        after: credentialPresenceState('service', 'account', 'PRESENT'),
      },
      {
        ownerKind: 'SERVICE',
        actionKind: 'REPLACE',
        objectRef: 'service-id',
        before: lifecycleStateBytes(Buffer.from('before')),
        after: lifecycleStateBytes(Buffer.from('after')),
      },
    ]);
    expect(result.states.map(({ path }) => path)).toEqual(['action-states/000/after.bin', 'action-states/001/before.bin', 'action-states/001/after.bin']);
    expect(Buffer.from(result.plan.content).toString('utf8')).toContain('"ordinal":0');
  });

  it('rejects missing, extra, or owner-incompatible state bytes', () => {
    expect(() =>
      buildLifecycleActionPlan('actions.scj1', [
        {
          ownerKind: 'SERVICE',
          actionKind: 'DELETE',
          objectRef: 'service',
        },
      ]),
    ).toThrow(/before state presence/u);
    expect(() =>
      buildLifecycleActionPlan('actions.scj1', [
        {
          ownerKind: 'CREDENTIAL',
          actionKind: 'CREATE',
          objectRef: 'credential',
          after: lifecycleStateBytes(Buffer.from('secret-like-bytes')),
        },
      ]),
    ).toThrow(/state schema differs/u);
  });
});
